// 录音（design.md 组件 11）：Web Audio 采集麦克风，按住开始、松开结束，
// 在前端降采样到 16kHz 单声道，用 shared/wav.ts 编码成 16 位 PCM WAV 上传。最长 30 秒。
// - 采集优先用 AudioWorklet，不支持时退回 ScriptProcessor。
// - 麦克风只能在安全上下文（https 或 localhost）里使用；部署时用 https 8443 端口打开页面。
import { ASR_SAMPLE_RATE, downsample, encodeWav } from '../../../shared/wav';

/** 录音最长秒数（需求 9.1：语音留言最长 30 秒；问答和求助也按这个上限） */
export const MAX_RECORD_SEC = 30;
/** 部署时 HTTPS 服务的端口 */
export const DEFAULT_HTTPS_PORT = 8443;

/**
 * insecure：不是 https 页面；unsupported：浏览器不支持录音；denied：没有麦克风权限；
 * no-device：没有麦克风；busy：麦克风被占用；failed：其他错误
 */
export type RecorderErrorCode = 'insecure' | 'unsupported' | 'denied' | 'no-device' | 'busy' | 'failed';

export class RecorderError extends Error {
  override readonly name = 'RecorderError';
  readonly code: RecorderErrorCode;
  /** insecure 时建议打开的 https 地址 */
  readonly httpsUrl?: string;

  constructor(code: RecorderErrorCode, message: string, httpsUrl?: string) {
    super(message);
    this.code = code;
    if (httpsUrl) this.httpsUrl = httpsUrl;
  }
}

/** 同一页面的 https 地址，如 http://10.0.0.1:8080/elder → https://10.0.0.1:8443/elder */
export function httpsUrlFor(
  loc: { hostname: string; pathname: string; search?: string; hash?: string },
  port: number = DEFAULT_HTTPS_PORT,
): string {
  const host = loc.hostname.includes(':') ? `[${loc.hostname}]` : loc.hostname;
  return `https://${host}${port === 443 ? '' : `:${port}`}${loc.pathname}${loc.search ?? ''}${loc.hash ?? ''}`;
}

export interface RecordingEnv {
  isSecureContext: boolean;
  hasGetUserMedia: boolean;
  hasAudioContext: boolean;
  location?: { hostname: string; pathname: string; search?: string; hash?: string };
  httpsPort?: number;
}

/** 检查能不能录音；能录时返回 undefined */
export function checkRecordingEnv(env: RecordingEnv): RecorderError | undefined {
  if (!env.isSecureContext) {
    const url = env.location ? httpsUrlFor(env.location, env.httpsPort) : undefined;
    return new RecorderError(
      'insecure',
      url ? `录音需要用 https 打开页面：${url}` : '录音需要用 https 打开页面',
      url,
    );
  }
  if (!env.hasGetUserMedia || !env.hasAudioContext) {
    return new RecorderError('unsupported', '这个浏览器不支持录音，请换用 Chrome、Edge 或 Safari');
  }
  return undefined;
}

/** 浏览器的 AudioContext 构造函数（旧版 Safari 为 webkitAudioContext）；不支持时为 undefined */
function audioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  return w.AudioContext ?? w.webkitAudioContext;
}

/** 当前浏览器的录音环境 */
export function currentRecordingEnv(): RecordingEnv {
  const w = typeof window !== 'undefined' ? window : undefined;
  return {
    isSecureContext: w?.isSecureContext ?? false,
    hasGetUserMedia: typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function',
    hasAudioContext: audioContextCtor() !== undefined,
    ...(w ? { location: w.location } : {}),
  };
}

/** 把 getUserMedia 等抛出的异常换成 RecorderError */
export function recorderErrorFrom(err: unknown): RecorderError {
  if (err instanceof RecorderError) return err;
  const name = (err as { name?: string } | undefined)?.name ?? '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return new RecorderError('denied', '没有麦克风权限：请在浏览器地址栏允许使用麦克风后再试');
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return new RecorderError('no-device', '没有找到麦克风');
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return new RecorderError('busy', '麦克风正被其他程序占用，请关闭后再试');
    default: {
      const msg = err instanceof Error && err.message ? err.message : String(err);
      return new RecorderError('failed', `录音失败：${msg}`);
    }
  }
}

/** 一段采样的音量，0～1：按均方根换算成分贝，-60dB 及以下为 0，-10dB 及以上为 1 */
export function rmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i]! * samples[i]!;
  const rms = Math.sqrt(sum / samples.length);
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db + 60) / 50));
}

/** 16 位单声道 WAV 的时长（秒），按字节数计算 */
export function wavDurationSec(byteLength: number, sampleRate: number = ASR_SAMPLE_RATE): number {
  return Math.max(0, byteLength - 44) / 2 / sampleRate;
}

/** 收集录音采样，超过最长时长的部分丢弃 */
export class ChunkCollector {
  readonly sampleRate: number;
  readonly maxSamples: number;
  private readonly chunks: Float32Array[] = [];
  private total = 0;
  private lastLevel = 0;

  constructor(sampleRate: number, maxSec: number = MAX_RECORD_SEC) {
    if (!(sampleRate > 0)) throw new Error(`采样率必须大于 0：${sampleRate}`);
    this.sampleRate = sampleRate;
    this.maxSamples = Math.floor(sampleRate * maxSec);
  }

  /** 加入一段采样（会复制），返回是否已达到最长时长 */
  push(chunk: Float32Array): boolean {
    if (this.full) return true;
    const room = this.maxSamples - this.total;
    const part = chunk.length > room ? chunk.slice(0, room) : chunk.slice();
    if (part.length > 0) {
      this.chunks.push(part);
      this.total += part.length;
      this.lastLevel = rmsLevel(part);
    }
    return this.full;
  }

  get full(): boolean {
    return this.total >= this.maxSamples;
  }

  get samples(): number {
    return this.total;
  }

  get durationSec(): number {
    return this.total / this.sampleRate;
  }

  /** 最近一段采样的音量 0～1 */
  get level(): number {
    return this.lastLevel;
  }

  /** 合并所有采样 */
  merged(): Float32Array {
    const out = new Float32Array(this.total);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  /** 降采样到 targetRate（默认 16kHz）并编码成 16 位单声道 WAV */
  toWav(targetRate: number = ASR_SAMPLE_RATE): Uint8Array {
    const merged = this.merged();
    const samples = this.sampleRate > targetRate ? downsample(merged, this.sampleRate, targetRate) : merged;
    return encodeWav(samples, this.sampleRate > targetRate ? targetRate : this.sampleRate);
  }
}

/** WAV 字节转成可上传的 Blob */
export function wavBlob(wav: Uint8Array): Blob {
  // encodeWav 返回的数组独占一个 ArrayBuffer，可以直接作为 BlobPart
  return new Blob([wav as Uint8Array<ArrayBuffer>], { type: 'audio/wav' });
}

// ---------------------------------------------------------------------------
// 浏览器录音
// ---------------------------------------------------------------------------

const WORKLET_NAME = 'xiaoxing-capture';
/** AudioWorklet 里每攒够这么多帧向主线程发送一次 */
const WORKLET_BATCH = 2048;
const WORKLET_SOURCE = `
class XiaoxingCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(${WORKLET_BATCH});
    this.n = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') {
        if (this.n > 0) this.port.postMessage(this.buf.slice(0, this.n));
        this.n = 0;
        this.port.postMessage('flushed');
      }
    };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf.slice(0));
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_NAME}', XiaoxingCapture);
`;

let workletUrl: string | undefined;
function getWorkletUrl(): string {
  if (!workletUrl) workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
  return workletUrl;
}

export interface RecorderOptions {
  /** 最长秒数，默认 30 */
  maxSec?: number;
  /** 每收到一段采样时回调当前音量 0～1 和已录秒数 */
  onLevel?: (level: number, durationSec: number) => void;
  /** 达到最长时长、自动停止收音时回调 */
  onLimit?: () => void;
}

interface Capture {
  ctx: AudioContext;
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  node: AudioNode;
  mute: GainNode;
  /** AudioWorklet 的端口（ScriptProcessor 时没有） */
  port?: MessagePort;
}

/**
 * 一次录音：start() 开始（在按下的事件里调用），stop() 结束并返回 16kHz WAV。
 * 每个实例只能录一次。
 */
export class Recorder {
  private readonly options: RecorderOptions;
  private starting: Promise<void> | undefined;
  private capture: Capture | undefined;
  private collector: ChunkCollector | undefined;
  private stopped = false;
  private result: Promise<Blob> | undefined;

  constructor(options: RecorderOptions = {}) {
    this.options = options;
  }

  get recording(): boolean {
    return !!this.capture && !this.stopped && !this.collector?.full;
  }

  get durationSec(): number {
    return this.collector?.durationSec ?? 0;
  }

  /** 开始录音；没有权限、不是 https 页面等情况抛出 RecorderError */
  start(): Promise<void> {
    if (!this.starting) this.starting = this.doStart();
    return this.starting;
  }

  /** 结束录音，返回 WAV Blob（16kHz 单声道 16 位）。start 失败时抛出同样的错误 */
  stop(): Promise<Blob> {
    if (!this.result) this.result = this.doStop();
    return this.result;
  }

  /** 放弃录音，释放麦克风 */
  cancel(): void {
    this.stopped = true;
    if (this.capture) this.teardown(this.capture);
    this.capture = undefined;
    // start 还没完成时，完成后在 doStart 里释放
  }

  private async doStart(): Promise<void> {
    const envError = checkRecordingEnv(currentRecordingEnv());
    if (envError) throw envError;
    const Ctx = audioContextCtor();
    if (!Ctx) throw new RecorderError('unsupported', '这个浏览器不支持录音，请换用 Chrome、Edge 或 Safari');
    // 先在按下的事件里创建 AudioContext，避免等待授权后失去用户手势导致被挂起
    const ctx = new Ctx();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      void ctx.close().catch(() => undefined);
      throw recorderErrorFrom(err);
    }
    try {
      if (ctx.state === 'suspended') await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      const collector = new ChunkCollector(ctx.sampleRate, this.options.maxSec ?? MAX_RECORD_SEC);
      this.collector = collector;
      const onChunk = (chunk: Float32Array) => {
        if (this.stopped || collector.full) return;
        const full = collector.push(chunk);
        this.options.onLevel?.(collector.level, collector.durationSec);
        if (full) this.options.onLimit?.();
      };

      let node: AudioNode;
      let port: MessagePort | undefined;
      if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        await ctx.audioWorklet.addModule(getWorkletUrl());
        const worklet = new AudioWorkletNode(ctx, WORKLET_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: 'explicit',
        });
        port = worklet.port;
        port.onmessage = (e: MessageEvent) => {
          if (e.data instanceof Float32Array) onChunk(e.data);
        };
        node = worklet;
      } else {
        const processor = ctx.createScriptProcessor(4096, 1, 1);
        processor.onaudioprocess = (e) => onChunk(new Float32Array(e.inputBuffer.getChannelData(0)));
        node = processor;
      }
      // 接到静音的输出上，保证节点持续处理（ScriptProcessor 不接输出时不触发回调）
      source.connect(node);
      node.connect(mute);
      mute.connect(ctx.destination);
      const capture: Capture = { ctx, stream, source, node, mute, ...(port ? { port } : {}) };
      if (this.stopped) {
        // 授权期间已经取消
        this.teardown(capture);
        return;
      }
      this.capture = capture;
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => undefined);
      throw recorderErrorFrom(err);
    }
  }

  private async doStop(): Promise<Blob> {
    if (!this.starting) throw new RecorderError('failed', '还没有开始录音');
    await this.starting;
    const capture = this.capture;
    if (capture?.port) await flushWorklet(capture.port);
    this.stopped = true;
    if (capture) this.teardown(capture);
    this.capture = undefined;
    const collector = this.collector;
    if (!collector) throw new RecorderError('failed', '录音已取消');
    return wavBlob(collector.toWav());
  }

  private teardown(c: Capture): void {
    try {
      if (c.port) c.port.onmessage = null;
      if (c.node instanceof ScriptProcessorNode) c.node.onaudioprocess = null;
      c.source.disconnect();
      c.node.disconnect();
      c.mute.disconnect();
    } catch {
      // 已断开
    }
    c.stream.getTracks().forEach((t) => t.stop());
    void c.ctx.close().catch(() => undefined);
  }
}

/** 让 AudioWorklet 把攒着的采样发过来，最多等 300 毫秒 */
function flushWorklet(port: MessagePort): Promise<void> {
  return new Promise((resolve) => {
    const prev = port.onmessage;
    const timer = setTimeout(done, 300);
    function done() {
      clearTimeout(timer);
      port.onmessage = prev;
      resolve();
    }
    port.onmessage = (e: MessageEvent) => {
      if (e.data === 'flushed') done();
      else prev?.call(port, e);
    };
    port.postMessage('flush');
  });
}
