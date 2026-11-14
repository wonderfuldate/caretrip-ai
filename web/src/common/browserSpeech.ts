// 浏览器语音兜底（design.md 组件 11 的 browser 提供方；需求 26.9）。
// - 朗读：speechSynthesis，粤语 zh-HK、普通话 zh-CN，语速 0.8（服务端 Edge 合成已是 -20%，播放 mp3 时不再减速）。
// - 识别：webkitSpeechRecognition，粤语 yue-Hant-HK、普通话 zh-CN。服务端识别不可用或配置为 browser 时使用，
//   识别出的文字放在 ?text= 里随录音一起发给 /api/elder/ask、/api/help/card、/api/help/reply。
// 是否可用取决于浏览器和系统语音包；不可用时朗读返回失败（界面上仍有大字），识别返回 undefined。
import { api } from './api';
import type { MediaResult, SpeechEngine } from './audio';
import { RecorderError } from './recorder';

/** yue 粤语，cmn 普通话 */
export type SpeechLang = 'yue' | 'cmn';

export const BROWSER_SYNTH_LANG: Readonly<Record<SpeechLang, string>> = { yue: 'zh-HK', cmn: 'zh-CN' };
export const BROWSER_RECOGNITION_LANG: Readonly<Record<SpeechLang, string>> = { yue: 'yue-Hant-HK', cmn: 'zh-CN' };
/** 浏览器朗读的语速（约为正常语速的 0.8 倍，需求 26.9） */
export const BROWSER_SPEECH_RATE = 0.8;

/** 找不到完全匹配的声音时，按顺序尝试这些语言代码前缀 */
const VOICE_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  'zh-hk': ['zh-hk', 'yue', 'zh-yue'],
  'zh-cn': ['zh-cn', 'cmn', 'zh-hans', 'zh-sg', 'zh-tw'],
};

function normLang(lang: string): string {
  return lang.replace(/_/g, '-').toLowerCase();
}

/** 选一个合适的系统声音：先完全匹配语言代码，再按备选前缀；本地声音优先。找不到时返回 undefined（由浏览器按 lang 自选） */
export function pickVoice<V extends { lang: string; localService?: boolean }>(voices: readonly V[], lang: string): V | undefined {
  const target = normLang(lang);
  const candidates = VOICE_FALLBACKS[target] ?? [target];
  for (const prefix of candidates) {
    const matched = voices.filter((v) => {
      const l = normLang(v.lang);
      return l === prefix || l.startsWith(`${prefix}-`);
    });
    if (matched.length > 0) return matched.find((v) => v.localService) ?? matched[0];
  }
  return undefined;
}

/** 估算朗读时长（毫秒），用作 onend 不触发时的兜底：中文约每字 0.3 秒，按语速换算，再加 3 秒余量 */
export function estimateSpeechMs(text: string, rate: number = BROWSER_SPEECH_RATE): number {
  const chars = [...text.replace(/\s+/g, '')].length;
  const r = rate > 0 ? rate : 1;
  return Math.round((chars * 300) / r) + 3000;
}

export function isSpeechSynthesisAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

/** 必须等到真实 onstart；静默丢弃的 speak() 不能当作已经播完。 */
export const SPEECH_START_TIMEOUT_MS = 4_000;

/** speechSynthesis 朗读引擎，供音频播放队列使用 */
export class BrowserSpeechEngine implements SpeechEngine {
  private current: {
    started: boolean;
    utterance: SpeechSynthesisUtterance;
    settle: (r: MediaResult) => void;
    pause: () => void;
    resume: () => void;
  } | undefined;
  private unlocked = false;

  get started(): boolean { return this.current?.started ?? false; }

  get available(): boolean {
    return isSpeechSynthesisAvailable();
  }

  speak(text: string, lang: SpeechLang, options: { rate: number; volume: number }): Promise<MediaResult> {
    if (!this.available) return Promise.resolve('error');
    this.cancel();
    const synth = window.speechSynthesis;
    return new Promise<MediaResult>((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = BROWSER_SYNTH_LANG[lang];
      utterance.rate = options.rate;
      utterance.volume = options.volume;
      const voice = pickVoice(synth.getVoices(), utterance.lang);
      if (voice) utterance.voice = voice;
      let done = false;
      let started = false;
      let paused = false;
      let remaining = SPEECH_START_TIMEOUT_MS;
      let deadline = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const freeze = () => {
        if (timer !== undefined) remaining = Math.max(0, deadline - Date.now());
        clearTimeout(timer);
        timer = undefined;
      };
      const arm = () => {
        clearTimeout(timer);
        if (done || paused) return;
        deadline = Date.now() + remaining;
        timer = setTimeout(() => settle(!started && !this.unlocked ? 'blocked' : 'error'), remaining);
      };
      const settle = (r: MediaResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        utterance.onstart = null;
        utterance.onend = null;
        utterance.onerror = null;
        if (this.current?.utterance === utterance) this.current = undefined;
        if (r !== 'ended') {
          // Timeout is a failure, not successful completion; stop any late native output.
          try { synth.cancel(); if (synth.paused) synth.resume(); } catch { /* Already unavailable. */ }
        }
        resolve(r);
      };
      utterance.onstart = () => {
        if (done || started) return;
        started = true;
        if (this.current?.utterance === utterance) this.current.started = true;
        this.unlocked = true;
        remaining = estimateSpeechMs(text, options.rate);
        if (paused) {
          try { synth.pause(); } catch { settle('error'); }
        } else arm();
      };
      utterance.onend = () => settle(started ? 'ended' : 'error');
      utterance.onerror = (e) => {
        const code = (e as SpeechSynthesisErrorEvent).error;
        settle(code === 'not-allowed' ? 'blocked' : code === 'interrupted' || code === 'canceled' ? 'stopped' : 'error');
      };
      // Keep the same utterance and Promise through a real native pause/resume.
      this.current = {
        started: false,
        utterance,
        settle,
        pause: () => {
          if (done || paused) return;
          paused = true;
          freeze();
          try { synth.pause(); } catch { settle('error'); }
        },
        resume: () => {
          if (done || !paused) return;
          paused = false;
          try { synth.resume(); arm(); } catch { settle('error'); }
        },
      };
      arm();
      try { synth.speak(utterance); } catch { settle('error'); }
    });
  }

  pause(): void { this.current?.pause(); }
  resume(): void { this.current?.resume(); }

  cancel(): void {
    const c = this.current;
    this.current = undefined;
    c?.settle('stopped');
    if (this.available) {
      const synth = window.speechSynthesis;
      try { synth.cancel(); if (synth.paused) synth.resume(); } catch { /* Already unavailable. */ }
    }
  }

  /** 在用户手势里先朗读一段静音，iOS Safari 之后才允许自动朗读 */
  unlock(): void {
    if (!this.available) return;
    this.unlocked = true;
    if (this.current) return;
    try {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      window.speechSynthesis.speak(u);
    } catch { /* The next real utterance reports the failure. */ }
  }
}

// ---------------------------------------------------------------------------
// 浏览器语音识别
// ---------------------------------------------------------------------------

interface RecognitionAlternative {
  transcript: string;
}
interface RecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: RecognitionAlternative;
}
interface RecognitionResultEvent {
  readonly resultIndex: number;
  readonly results: { readonly length: number; [index: number]: RecognitionResult };
}

/** webkitSpeechRecognition 中用到的部分（TypeScript 的 DOM 类型里没有） */
export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: RecognitionResultEvent) => void) | null;
  onerror: ((ev: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export function getRecognitionCtor(): SpeechRecognitionCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export function isBrowserRecognitionAvailable(): boolean {
  return getRecognitionCtor() !== undefined;
}

export interface RecognitionSession {
  /** 识别结果；没听到声音时为空字符串。没有权限或识别出错时抛出 RecorderError */
  readonly result: Promise<string>;
  /** 结束收音，等待最终结果（按住说话松开时调用） */
  stop(): void;
  /** 放弃本次识别，result 为空字符串 */
  abort(): void;
}

export interface RecognitionOptions {
  /** true：一直听到 stop()（按住说话）；false：说完一句自动结束。默认 true */
  continuous?: boolean;
  /** 最长收音时间，默认 30 秒 */
  maxMs?: number;
  /** 替换识别实现（测试用） */
  ctor?: SpeechRecognitionCtor;
}

function recognitionError(code: string): RecorderError {
  if (code === 'not-allowed' || code === 'service-not-allowed') {
    return new RecorderError('denied', '没有麦克风权限：请在浏览器地址栏允许使用麦克风后再试');
  }
  if (code === 'audio-capture') return new RecorderError('no-device', '没有找到麦克风');
  if (code === 'network') return new RecorderError('failed', '浏览器语音识别需要联网，当前网络不可用');
  if (code === 'language-not-supported') return new RecorderError('unsupported', '浏览器不支持这种语言的识别');
  return new RecorderError('failed', `浏览器语音识别出错（${code}）`);
}

/** 开始一次浏览器识别；浏览器不支持时返回 undefined */
export function startBrowserRecognition(lang: SpeechLang, options: RecognitionOptions = {}): RecognitionSession | undefined {
  const Ctor = options.ctor ?? getRecognitionCtor();
  if (!Ctor) return undefined;
  const rec = new Ctor();
  rec.lang = BROWSER_RECOGNITION_LANG[lang];
  rec.continuous = options.continuous ?? true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  const finals: string[] = [];
  let interim = '';
  let failure: RecorderError | undefined;
  let aborted = false;
  let settled = false;
  let resolveResult!: (text: string) => void;
  let rejectResult!: (err: RecorderError) => void;
  const result = new Promise<string>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const timer = setTimeout(() => safe(() => rec.stop()), options.maxMs ?? 30_000);

  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    if (failure) rejectResult(failure);
    else resolveResult(aborted ? '' : (finals.join('') + interim).trim());
  };

  rec.onresult = (ev) => {
    interim = '';
    for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
      const r = ev.results[i];
      const text = r?.[0]?.transcript ?? '';
      if (r?.isFinal) finals[i] = text;
      else interim += text;
    }
  };
  rec.onerror = (ev) => {
    // no-speech、aborted 不算出错：结果为空，由界面请长辈再说一次
    if (ev.error !== 'no-speech' && ev.error !== 'aborted') failure = recognitionError(ev.error);
  };
  rec.onend = finish;

  try {
    rec.start();
  } catch (err) {
    failure = new RecorderError('failed', `浏览器语音识别启动失败：${err instanceof Error ? err.message : String(err)}`);
    finish();
  }

  return {
    result,
    stop: () => safe(() => rec.stop()),
    abort: () => {
      aborted = true;
      safe(() => rec.abort());
    },
  };
}

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // 已经结束
  }
}

/**
 * 说完一句自动结束的浏览器识别，返回文字；浏览器不支持时返回 undefined。
 * signal 取消时结果为空字符串。
 */
export async function browserRecognize(
  lang: SpeechLang,
  options: Omit<RecognitionOptions, 'continuous'> & { signal?: AbortSignal } = {},
): Promise<string | undefined> {
  const session = startBrowserRecognition(lang, { ...options, continuous: false });
  if (!session) return undefined;
  if (options.signal) {
    if (options.signal.aborted) session.abort();
    else options.signal.addEventListener('abort', () => session.abort(), { once: true });
  }
  return session.result;
}

// ---------------------------------------------------------------------------
// 服务端当前的语音提供方
// ---------------------------------------------------------------------------

export interface SpeechProviders {
  /** sensevoice、browser、custom-http */
  asr: string;
  /** edge、browser、custom-http */
  tts: string;
}

let providersCache: Promise<SpeechProviders | undefined> | undefined;

/** 读取 GET /api/models 的 speech 部分（结果缓存；force 为 true 时重新读取）。读取失败时返回 undefined */
export function getSpeechProviders(force = false): Promise<SpeechProviders | undefined> {
  if (!providersCache || force) {
    providersCache = api
      .get<{ speech?: { asr?: { provider?: string }; tts?: { provider?: string } } }>('/api/models')
      .then((r) => {
        const asr = r.speech?.asr?.provider;
        const tts = r.speech?.tts?.provider;
        return asr && tts ? { asr, tts } : undefined;
      })
      .catch(() => {
        providersCache = undefined;
        return undefined;
      });
  }
  return providersCache;
}
