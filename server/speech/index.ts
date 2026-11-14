// 语音服务 SpeechService：业务模块只依赖 transcribe 和 synthesize 两个方法。
// 提供方由 config/models.json 的 asr、tts 决定：
//   asr：sensevoice（本地 SenseVoice，默认）、browser（前端用 webkitSpeechRecognition）、custom-http
//   tts：edge（微软在线神经语音，默认）、browser（前端用 speechSynthesis）、custom-http
// 合成结果按“声音 + 语速 + 文字”的 SHA-1 缓存到 {dataDir}/tts-cache/{hash}.mp3，地址为 /media/tts/{hash}.mp3。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeWav } from '../../shared/wav';
import { DEFAULT_FEATURES, type AppConfig, type AsrFeatureConfig, type ModelsConfig, type TtsFeatureConfig } from '../config';
import { CustomHttpAsr, CustomHttpTts } from './custom-http';
import { EdgeTts } from './edge-tts';
import { defaultSenseVoiceModelDir, SENSEVOICE_MODEL_DIR_NAME, SenseVoiceRecognizer } from './sensevoice';

/** 合成用的方言：yue 粤语，cmn 普通话 */
export type Dialect = 'yue' | 'cmn';
export type AsrProvider = AsrFeatureConfig['provider'];
export type TtsProvider = TtsFeatureConfig['provider'];

export const TTS_URL_PREFIX = '/media/tts/';
export const TTS_CACHE_DIR_NAME = 'tts-cache';
/** 少于这么多采样（16k 下约 0.1 秒）直接当作没说话 */
const MIN_ASR_SAMPLES_SECONDS = 0.1;

/** 浏览器语音用的语言代码 */
export const BROWSER_SYNTH_LANG: Record<Dialect, string> = { yue: 'zh-HK', cmn: 'zh-CN' };
export const BROWSER_RECOGNITION_LANG: Record<Dialect, string> = { yue: 'yue-Hant-HK', cmn: 'zh-CN' };

export type TranscribeResult =
  | { provider: 'sensevoice' | 'custom-http'; handledByBrowser: false; text: string; lang: string; ms: number }
  /** 浏览器识别：服务端不处理，前端用 webkitSpeechRecognition（recognitionLang）自己识别后把文字发上来 */
  | { provider: 'browser'; handledByBrowser: true; text: ''; lang: string; ms: 0; recognitionLang: string };

export type SynthesizeResult =
  | {
      provider: 'edge' | 'custom-http';
      handledByBrowser: false;
      url: string;
      file: string;
      hash: string;
      cached: boolean;
      ms: number;
    }
  /** 浏览器朗读：前端用 speechSynthesis，lang 如 zh-HK，rate 如 0.8 */
  | { provider: 'browser'; handledByBrowser: true; text: string; lang: string; rate: number; cached: false; ms: 0 };

export type SynthesizeManyResult =
  | { ok: true; text: string; dialect: Dialect; result: SynthesizeResult }
  | { ok: false; text: string; dialect: Dialect; error: string };

/** 每次识别或合成的记录，供演示控制条的“最近的模型调用”使用 */
export interface SpeechCallRecord {
  feature: 'asr' | 'tts';
  provider: string;
  /** asr 为模型名，tts 为声音 */
  model: string;
  ms: number;
  ok: boolean;
  error?: string;
  at: string;
}

/** 合成引擎：给定文字、声音和语速，返回音频字节（MP3） */
export type TtsEngine = (text: string, voice: string, rate: string) => Promise<Uint8Array>;
/** 识别引擎：给定 WAV 字节和语言提示，返回文字和语言 */
export type AsrEngine = (wav: Uint8Array, hint?: string) => Promise<{ text: string; lang: string }>;

export interface SpeechServiceOptions {
  rootDir: string;
  dataDir: string;
  asr?: AsrFeatureConfig;
  tts?: TtsFeatureConfig;
  onCall?: (record: SpeechCallRecord) => void;
  /** 替换合成或识别实现（测试、或接入别的提供方时用） */
  ttsEngine?: TtsEngine;
  asrEngine?: AsrEngine;
  logger?: Pick<Console, 'warn'>;
}

/** 缓存键：SHA-1(声音 \n 语速 \n 文字) 的十六进制 */
export function ttsCacheKey(voice: string, rate: string, text: string): string {
  return createHash('sha1').update(`${voice}\n${rate}\n${text}`, 'utf8').digest('hex');
}

/** -20% → 0.8；格式不对时返回 1 */
export function rateToMultiplier(rate: string | undefined): number {
  const m = /^([+-]\d{1,3})%$/.exec(rate ?? '');
  if (!m) return 1;
  return Math.max(0.1, Math.round((1 + Number(m[1]) / 100) * 100) / 100);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SpeechService {
  readonly asrConfig: AsrFeatureConfig;
  readonly ttsConfig: TtsFeatureConfig;
  readonly cacheDir: string;
  private readonly rootDir: string;
  private readonly onCall?: (record: SpeechCallRecord) => void;
  private readonly logger: Pick<Console, 'warn'>;
  private readonly ttsEngine?: TtsEngine;
  private readonly asrEngine?: AsrEngine;
  private readonly inflight = new Map<string, Promise<SynthesizeResult>>();
  private senseVoice?: SenseVoiceRecognizer;

  constructor(options: SpeechServiceOptions) {
    this.rootDir = options.rootDir;
    this.asrConfig = options.asr ?? DEFAULT_FEATURES.asr;
    this.ttsConfig = options.tts ?? DEFAULT_FEATURES.tts;
    this.cacheDir = join(options.dataDir, TTS_CACHE_DIR_NAME);
    this.onCall = options.onCall;
    this.logger = options.logger ?? console;
    this.ttsEngine = options.ttsEngine ?? this.createTtsEngine();
    this.asrEngine = options.asrEngine ?? this.createAsrEngine();
  }

  get asrProvider(): AsrProvider {
    return this.asrConfig.provider;
  }

  get ttsProvider(): TtsProvider {
    return this.ttsConfig.provider;
  }

  /** 合成用的语速，如 -20% */
  get rate(): string {
    return this.ttsConfig.rate ?? DEFAULT_FEATURES.tts.rate ?? '-20%';
  }

  /** 方言对应的声音：配置文件优先，没写时用内置默认值 */
  voiceFor(dialect: Dialect): string {
    const voice = this.ttsConfig.voices?.[dialect] ?? DEFAULT_FEATURES.tts.voices?.[dialect];
    if (!voice) throw new Error(`没有为方言 ${dialect} 配置合成声音（config/models.json 的 tts.voices）`);
    return voice;
  }

  /** 识别一段录音（WAV 字节）。provider 为 browser 时返回标记，由前端自己识别。 */
  async transcribe(wav: Uint8Array, options: { hint?: Dialect | string } = {}): Promise<TranscribeResult> {
    const provider = this.asrConfig.provider;
    if (provider === 'browser') {
      const dialect: Dialect = options.hint === 'cmn' || options.hint === 'zh' ? 'cmn' : 'yue';
      return { provider, handledByBrowser: true, text: '', lang: dialect, ms: 0, recognitionLang: BROWSER_RECOGNITION_LANG[dialect] };
    }
    if (!this.asrEngine) throw new Error(`语音识别提供方 ${provider} 不可用`);
    const startedAt = Date.now();
    const model = provider === 'sensevoice' ? (this.asrConfig.model ?? SENSEVOICE_MODEL_DIR_NAME) : provider;
    try {
      const { text, lang } = await this.asrEngine(wav, options.hint);
      const ms = Date.now() - startedAt;
      this.record({ feature: 'asr', provider, model, ms, ok: true });
      return { provider, handledByBrowser: false, text, lang, ms };
    } catch (err) {
      this.record({ feature: 'asr', provider, model, ms: Date.now() - startedAt, ok: false, error: errorMessage(err) });
      throw err;
    }
  }

  /** 合成一段文字。已缓存直接返回；同一段文字并发请求只合成一次。 */
  async synthesize(text: string, dialect: Dialect): Promise<SynthesizeResult> {
    const clean = text.trim();
    if (clean === '') throw new Error('合成的文字为空');
    const provider = this.ttsConfig.provider;
    if (provider === 'browser') {
      return { provider, handledByBrowser: true, text: clean, lang: BROWSER_SYNTH_LANG[dialect], rate: rateToMultiplier(this.rate), cached: false, ms: 0 };
    }
    const voice = this.voiceFor(dialect);
    const rate = this.rate;
    const hash = ttsCacheKey(voice, rate, clean);
    const file = join(this.cacheDir, `${hash}.mp3`);
    const url = `${TTS_URL_PREFIX}${hash}.mp3`;

    if (existsSync(file) && statSync(file).size > 0) {
      return { provider, handledByBrowser: false, url, file, hash, cached: true, ms: 0 };
    }
    const pending = this.inflight.get(hash);
    if (pending) return pending;

    const job = this.synthesizeToFile(provider, clean, voice, rate, file).then(
      (ms): SynthesizeResult => ({ provider, handledByBrowser: false, url, file, hash, cached: false, ms }),
    );
    const tracked = job.finally(() => {
      if (this.inflight.get(hash) === tracked) this.inflight.delete(hash);
    });
    this.inflight.set(hash, tracked);
    return tracked;
  }

  /** 预合成：按顺序逐条合成，单条失败只记录，不影响其他条 */
  async synthesizeMany(
    items: ReadonlyArray<{ text: string; dialect: Dialect }>,
    onItem?: (index: number, result: SynthesizeManyResult) => void,
  ): Promise<SynthesizeManyResult[]> {
    const results: SynthesizeManyResult[] = [];
    for (const [index, item] of items.entries()) {
      let r: SynthesizeManyResult;
      try {
        r = { ok: true, text: item.text, dialect: item.dialect, result: await this.synthesize(item.text, item.dialect) };
      } catch (err) {
        const error = errorMessage(err);
        this.logger.warn(`[speech] 预合成第 ${index + 1} 条失败：${error}`);
        r = { ok: false, text: item.text, dialect: item.dialect, error };
      }
      results.push(r);
      onItem?.(index, r);
    }
    return results;
  }

  /** 把 /media/tts/{hash}.mp3 映射到缓存文件；地址不合法时返回 undefined（静态路由用，防止越界访问） */
  ttsFileForUrl(pathname: string): string | undefined {
    const m = /^\/media\/tts\/([0-9a-f]{40})\.mp3$/.exec(pathname);
    return m ? join(this.cacheDir, `${m[1]}.mp3`) : undefined;
  }

  /** 提前加载本地识别模型（服务启动后在后台调用，第一次识别就不用等加载） */
  async warmup(): Promise<void> {
    if (this.asrConfig.provider === 'sensevoice') await this.getSenseVoice().load();
  }

  /** 演示控制条展示用 */
  describe(): { asr: { provider: AsrProvider; model?: string; modelReady?: boolean }; tts: { provider: TtsProvider; voices: Record<string, string>; rate: string } } {
    const asr: { provider: AsrProvider; model?: string; modelReady?: boolean } = { provider: this.asrConfig.provider };
    if (this.asrConfig.provider === 'sensevoice') {
      asr.model = this.asrConfig.model ?? SENSEVOICE_MODEL_DIR_NAME;
      asr.modelReady = this.getSenseVoice().modelReady();
    }
    return {
      asr,
      tts: { provider: this.ttsConfig.provider, voices: { ...DEFAULT_FEATURES.tts.voices, ...this.ttsConfig.voices }, rate: this.rate },
    };
  }

  private async synthesizeToFile(provider: TtsProvider, text: string, voice: string, rate: string, file: string): Promise<number> {
    if (!this.ttsEngine) throw new Error(`语音合成提供方 ${provider} 不可用`);
    const startedAt = Date.now();
    try {
      const audio = await this.ttsEngine(text, voice, rate);
      if (audio.byteLength === 0) throw new Error('语音合成没有返回音频');
      mkdirSync(this.cacheDir, { recursive: true });
      // 先写临时文件再改名，避免读到写了一半的文件
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(tmp, audio);
        renameSync(tmp, file);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      const ms = Date.now() - startedAt;
      this.record({ feature: 'tts', provider, model: voice, ms, ok: true });
      return ms;
    } catch (err) {
      this.record({ feature: 'tts', provider, model: voice, ms: Date.now() - startedAt, ok: false, error: errorMessage(err) });
      throw err;
    }
  }

  private record(r: Omit<SpeechCallRecord, 'at'>): void {
    try {
      this.onCall?.({ ...r, at: new Date().toISOString() });
    } catch {
      // 记录失败不影响业务
    }
  }

  private getSenseVoice(): SenseVoiceRecognizer {
    if (!this.senseVoice) {
      const o = this.asrConfig.options ?? {};
      this.senseVoice = new SenseVoiceRecognizer({
        modelDir: str(o.modelDir) ?? defaultSenseVoiceModelDir(this.rootDir, this.asrConfig.model ?? SENSEVOICE_MODEL_DIR_NAME),
        numThreads: num(o.numThreads) ?? 4,
        language: str(o.language) ?? '',
      });
    }
    return this.senseVoice;
  }

  private createAsrEngine(): AsrEngine | undefined {
    switch (this.asrConfig.provider) {
      case 'sensevoice':
        return async (wav) => {
          const { sampleRate, samples } = decodeWav(wav);
          if (samples.length < sampleRate * MIN_ASR_SAMPLES_SECONDS) return { text: '', lang: '' };
          const r = await this.getSenseVoice().transcribe(samples, sampleRate);
          return { text: r.text, lang: r.lang };
        };
      case 'custom-http': {
        const asr = new CustomHttpAsr(this.asrConfig.options);
        return (wav, hint) => asr.transcribe(wav, hint);
      }
      case 'browser':
        return undefined;
    }
  }

  private createTtsEngine(): TtsEngine | undefined {
    const o = this.ttsConfig.options ?? {};
    switch (this.ttsConfig.provider) {
      case 'edge': {
        const edge = new EdgeTts({
          chromiumVersion: str(o.chromiumVersion),
          gecVersion: o.gecVersion === 1 || o.gecVersion === 2 ? o.gecVersion : undefined,
          timeoutMs: num(o.timeoutMs),
        });
        return (text, voice, rate) => edge.synthesize(text, { voice, rate });
      }
      case 'custom-http': {
        const tts = new CustomHttpTts(o);
        return (text, voice, rate) => tts.synthesize(text, voice, rate);
      }
      case 'browser':
        return undefined;
    }
  }
}

/** 按配置创建语音服务 */
export function createSpeechService(
  config: { app: Pick<AppConfig, 'rootDir' | 'dataDir'>; models: ModelsConfig },
  extra: Pick<SpeechServiceOptions, 'onCall' | 'logger'> = {},
): SpeechService {
  return new SpeechService({
    rootDir: config.app.rootDir,
    dataDir: config.app.dataDir,
    asr: config.models.features.asr,
    tts: config.models.features.tts,
    ...extra,
  });
}
