// 本地语音识别：sherpa-onnx-node 加载 SenseVoice-Small int8 模型，在 CPU 上识别粤语、普通话和英语。
// 原生模块和模型都在第一次识别时才加载，之后缓存识别器；服务启动不受影响。
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ASR_SAMPLE_RATE, resample } from '../../shared/wav';

export const SENSEVOICE_MODEL_DIR_NAME = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8';
export const SENSEVOICE_MODEL_FILE = 'model.int8.onnx';
export const SENSEVOICE_TOKENS_FILE = 'tokens.txt';

export interface SenseVoiceOptions {
  /** 模型目录，里面有 model.int8.onnx 和 tokens.txt */
  modelDir: string;
  /** 默认 4 个线程 */
  numThreads?: number;
  /** 空字符串表示自动识别语言（默认）；也可以是 zh、yue、en、ja、ko */
  language?: string;
  /** 逆文本规范化：把“九点”这类读法转成“9点”，默认开启 */
  useInverseTextNormalization?: boolean;
}

export interface SenseVoiceResult {
  text: string;
  /** 识别出的语言，如 yue、zh、en；无法判断时为空字符串 */
  lang: string;
  emotion?: string;
  event?: string;
}

/** sherpa-onnx-node 里用到的那一小部分接口（包本身没有 TypeScript 类型） */
interface SherpaOfflineStream {
  acceptWaveform(obj: { sampleRate: number; samples: Float32Array }): void;
}
interface SherpaOfflineRecognizer {
  createStream(): SherpaOfflineStream;
  decode(stream: SherpaOfflineStream): void;
  decodeAsync?(stream: SherpaOfflineStream): Promise<SherpaRawResult>;
  getResult(stream: SherpaOfflineStream): SherpaRawResult;
}
interface SherpaRawResult {
  text?: string;
  lang?: string;
  emotion?: string;
  event?: string;
}
interface SherpaModule {
  OfflineRecognizer: {
    new (config: unknown): SherpaOfflineRecognizer;
    createAsync?(config: unknown): Promise<SherpaOfflineRecognizer>;
  };
  version?: string;
}

/** 结果里的语言和情绪带着标记，如 <|yue|>、<|NEUTRAL|>；去掉尖括号和竖线 */
export function stripSenseVoiceTag(raw: string | undefined): string {
  if (!raw) return '';
  return raw.replace(/^<\|/, '').replace(/\|>$/, '').trim();
}

/** 规范化识别出的语言代码：nospeech 等无效值返回空字符串 */
export function parseSenseVoiceLang(raw: string | undefined): string {
  const tag = stripSenseVoiceTag(raw).toLowerCase();
  return /^(zh|yue|en|ja|ko)$/.test(tag) ? tag : '';
}

/** 去掉文字里残留的 <|...|> 标记和多余空白 */
export function cleanSenseVoiceText(text: string | undefined): string {
  return (text ?? '').replace(/<\|[^|]*\|>/g, '').replace(/\s+/g, ' ').trim();
}

export class SpeechModelMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpeechModelMissingError';
  }
}

let sherpaModule: SherpaModule | undefined;

/** 用 createRequire 加载 CommonJS 原生模块；失败时给出排查提示 */
function loadSherpa(): SherpaModule {
  if (sherpaModule) return sherpaModule;
  const nodeRequire = createRequire(import.meta.url);
  try {
    sherpaModule = nodeRequire('sherpa-onnx-node') as SherpaModule;
    return sherpaModule;
  } catch (err) {
    const platform = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
    throw new Error(
      `无法加载 sherpa-onnx-node 原生模块（当前平台 ${platform}，需要 node_modules/sherpa-onnx-${platform}）：` +
        `${(err as Error).message}。请确认已执行 npm install；Linux 上如提示找不到 .so，` +
        `把 node_modules/sherpa-onnx-${platform} 加入 LD_LIBRARY_PATH。`,
    );
  }
}

export class SenseVoiceRecognizer {
  private readonly modelDir: string;
  private readonly numThreads: number;
  private readonly language: string;
  private readonly useItn: boolean;
  private recognizer?: Promise<SherpaOfflineRecognizer>;
  /** 同一个识别器上的解码按顺序执行 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: SenseVoiceOptions) {
    this.modelDir = options.modelDir;
    this.numThreads = options.numThreads ?? 4;
    this.language = options.language ?? '';
    this.useItn = options.useInverseTextNormalization ?? true;
  }

  get modelPath(): string {
    return join(this.modelDir, SENSEVOICE_MODEL_FILE);
  }

  get tokensPath(): string {
    return join(this.modelDir, SENSEVOICE_TOKENS_FILE);
  }

  /** 模型文件是否就位（不加载原生模块） */
  modelReady(): boolean {
    return [this.modelPath, this.tokensPath].every((f) => existsSync(f) && statSync(f).size > 0);
  }

  /** 加载原生模块和模型；可以在启动后提前调用做预热 */
  load(): Promise<SherpaOfflineRecognizer> {
    if (!this.recognizer) {
      this.recognizer = this.create().catch((err) => {
        // 加载失败不缓存，下次调用重新尝试（例如中途补下载了模型）
        this.recognizer = undefined;
        throw err;
      });
    }
    return this.recognizer;
  }

  private async create(): Promise<SherpaOfflineRecognizer> {
    if (!this.modelReady()) {
      throw new SpeechModelMissingError(
        `找不到 SenseVoice 模型：需要 ${this.modelPath} 和 ${this.tokensPath}。请先运行 npm run models 下载模型。`,
      );
    }
    const sherpa = loadSherpa();
    const config = {
      featConfig: { sampleRate: ASR_SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        senseVoice: {
          model: this.modelPath,
          language: this.language,
          useInverseTextNormalization: this.useItn ? 1 : 0,
        },
        tokens: this.tokensPath,
        numThreads: this.numThreads,
        provider: 'cpu',
        debug: 0,
      },
    };
    try {
      return sherpa.OfflineRecognizer.createAsync
        ? await sherpa.OfflineRecognizer.createAsync(config)
        : new sherpa.OfflineRecognizer(config);
    } catch (err) {
      throw new Error(`SenseVoice 模型加载失败：${(err as Error).message}`);
    }
  }

  /** 识别一段单声道浮点采样；采样率不是 16k 时先重采样 */
  transcribe(samples: Float32Array, sampleRate: number): Promise<SenseVoiceResult> {
    const run = async (): Promise<SenseVoiceResult> => {
      const recognizer = await this.load();
      const input = sampleRate === ASR_SAMPLE_RATE ? samples : resample(samples, sampleRate, ASR_SAMPLE_RATE);
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: ASR_SAMPLE_RATE, samples: input });
      let raw: SherpaRawResult;
      if (recognizer.decodeAsync) {
        // 异步解码在工作线程中进行，不阻塞 HTTP 和 WebSocket
        raw = await recognizer.decodeAsync(stream);
      } else {
        recognizer.decode(stream);
        raw = recognizer.getResult(stream);
      }
      return {
        text: cleanSenseVoiceText(raw.text),
        lang: parseSenseVoiceLang(raw.lang),
        emotion: stripSenseVoiceTag(raw.emotion) || undefined,
        event: stripSenseVoiceTag(raw.event) || undefined,
      };
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

/** 默认模型目录：{项目根目录}/models/{模型名} */
export function defaultSenseVoiceModelDir(rootDir: string, modelName: string = SENSEVOICE_MODEL_DIR_NAME): string {
  return join(rootDir, 'models', modelName);
}
