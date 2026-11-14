// 测试用的假方言网关和假合成引擎：不依赖中转站和微软语音。
// 假网关解析 rewriteToDialect 发出的 {"count","items"}，默认把每条改成“粤：原文”（数字和编号都保留）；
// 可以按批次和第几次请求返回错误、条数不对的结果，或者挂起到测试放行。和真实网关一样，取消信号触发时立即失败。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResponsesCallOptions, ResponsesRequest, ResponsesResult } from '../ai';
import { SpeechService, type TtsEngine } from '../speech';

/** 假网关的默认改写 */
export const yue = (text: string) => `粤：${text}`;

export interface FakeDialectCall {
  feature: string;
  request: ResponsesRequest;
  opts: ResponsesCallOptions;
  items: string[];
  /** 同一批（items 完全相同）第几次请求，从 1 开始 */
  attempt: number;
}

/** 返回 { items } 对象、原始输出文字，或抛出错误 */
export type FakeDialectHandler = (items: string[], attempt: number, call: FakeDialectCall) => unknown;

export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export class FakeDialectGateway {
  readonly calls: FakeDialectCall[] = [];
  inFlight = 0;
  maxInFlight = 0;
  /** 设置后每次请求都等它完成再返回 */
  gate?: Promise<void>;
  private readonly attempts = new Map<string, number>();

  constructor(
    private readonly handler: FakeDialectHandler = (items) => ({ items: items.map(yue) }),
    private readonly delayMs = 0,
  ) {}

  async responses(feature: string, request: ResponsesRequest, opts: ResponsesCallOptions = {}): Promise<ResponsesResult> {
    const { items } = JSON.parse(String(request.input)) as { items: string[] };
    const key = JSON.stringify(items);
    const attempt = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, attempt);
    const call: FakeDialectCall = { feature, request, opts, items, attempt };
    this.calls.push(call);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      const work = (async () => {
        if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
        if (this.gate) await this.gate;
        return this.handler(items, attempt, call);
      })();
      const out = await abortable(work, opts.signal);
      const outputText = typeof out === 'string' ? out : JSON.stringify(out);
      return {
        feature: 'dialect',
        model: 'fake-model',
        api: 'responses',
        status: 'completed',
        outputText,
        functionCalls: [],
        outputItems: [],
        ms: 1,
        streamed: false,
        raw: {},
      };
    } finally {
      this.inFlight -= 1;
    }
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  promise.catch(() => {});
  if (signal.aborted) return Promise.reject(new Error('调用已取消'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('调用已取消'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export const EDGE_TTS = { provider: 'edge' as const, voices: { yue: 'zh-HK-HiuGaaiNeural', cmn: 'zh-CN-XiaoxiaoNeural' }, rate: '-20%' };

export interface FakeSpeech {
  speech: SpeechService;
  /** 合成引擎收到的每次请求（命中缓存的不会到引擎） */
  calls: { text: string; voice: string }[];
  dataDir: string;
}

/**
 * 真实的 SpeechService（缓存写到临时目录）加假的合成引擎。
 * engine 不传时返回 4 个字节的假 MP3；可以传入抛错或挂起的引擎。
 */
export function fakeSpeech(engine?: TtsEngine, dataDir = mkdtempSync(join(tmpdir(), 'xiaoxing-tts-'))): FakeSpeech {
  const calls: { text: string; voice: string }[] = [];
  const speech = new SpeechService({
    rootDir: dataDir,
    dataDir,
    tts: EDGE_TTS,
    logger: { warn: () => {} },
    ttsEngine: async (text, voice, rate) => {
      calls.push({ text, voice });
      return engine ? engine(text, voice, rate) : new Uint8Array([0xff, 0xf3, 1, 2]);
    },
  });
  return { speech, calls, dataDir };
}
