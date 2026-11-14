// 音频播放队列（需求 26.9、26.10）：同一时间只播一段，按加入顺序依次播放。
// - 有 url 时播放服务端合成的 mp3（Edge 合成时已是 -20% 语速，playbackRate 保持 1.0）。
// - 没有 url，或 mp3 加载、播放失败时，用浏览器 speechSynthesis 朗读文字（语速 0.8）。
// - 浏览器的自动播放限制：播放被拦截时 needsUnlock 为 true，界面提示“点一下开启声音”；
//   用户点击后调用 unlock()，从被拦截的那一段继续播放。
// - 音量 0～1，记在 localStorage；replay() 重播最近一段（“再听一遍”）。
// 播放器和朗读引擎由调用方注入（浏览器中是 HtmlAudioPlayer 和 BrowserSpeechEngine），便于测试调度逻辑。
import { encodeWav } from '../../../shared/wav';
import { BROWSER_SPEECH_RATE, type SpeechLang } from './browserSpeech';

/** ended 播完；blocked 被浏览器的自动播放限制拦截；error 加载或播放失败；stopped 被停止 */
export type MediaResult = 'ended' | 'blocked' | 'error' | 'stopped';

export interface MediaPlayer {
  readonly started?: boolean;
  /** 播放一段音频，播完、出错、被拦截或被停止时返回 */
  play(url: string, volume: number): Promise<MediaResult>;
  pause(): void;
  resume(): void;
  stop(): void;
  setVolume(volume: number): void;
  /** 在用户手势里调用，解除自动播放限制 */
  unlock?(): void;
}

export interface SpeechEngine {
  readonly available: boolean;
  readonly started?: boolean;
  speak(text: string, lang: SpeechLang, options: { rate: number; volume: number }): Promise<MediaResult>;
  pause(): void;
  resume(): void;
  cancel(): void;
  unlock?(): void;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 一段要播的话：url 为服务端合成的语音，text 为对应的文字（大字显示，也用于浏览器朗读） */
export interface SpeechItem {
  url?: string;
  text?: string;
  /** 朗读用的语言，默认粤语 */
  lang?: SpeechLang;
  /** 调用方自定的标识，如提醒编号，便于界面判断“正在播报的是哪一段” */
  key?: string;
}

export type PlayInput = string | SpeechItem;

export interface PlayOptions {
  /** 打断正在播放的和排队中的，立即播这一段 */
  interrupt?: boolean;
}

/** done 播完（mp3 或浏览器朗读）；stopped 被停止或被打断；failed 没有可播的内容或都失败了 */
export type PlayOutcome = 'done' | 'stopped' | 'failed';

export interface NowPlaying {
  id: number;
  item: SpeechItem;
  /** audio：播放 mp3；speech：浏览器朗读 */
  via: 'audio' | 'speech';
  /** 暂停保留当前项及其播放位置，不推进队列 */
  paused: boolean;
}

export interface AudioQueueView {
  current?: NowPlaying;
  /** 排队中的段数（不含正在播的） */
  pending: number;
  /** 最近开始播放的一段，replay() 重播它 */
  last?: SpeechItem;
  lastOutcome?: PlayOutcome;
  volume: number;
  /** 播放被浏览器拦截，等待用户点一下 */
  needsUnlock: boolean;
  /** 已在用户手势里解锁过 */
  unlocked: boolean;
}

export const VOLUME_STORAGE_KEY = 'xiaoxing.volume';
export const DEFAULT_VOLUME = 1;

export function clampVolume(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return DEFAULT_VOLUME;
  return Math.min(1, Math.max(0, n));
}

/** 字符串当作音频地址 */
export function normalizeItem(input: PlayInput): SpeechItem {
  return typeof input === 'string' ? { url: input } : { ...input };
}

interface Job {
  id: number;
  item: SpeechItem;
  resolve: (outcome: PlayOutcome) => void;
  paused: boolean;
  wake?: () => void;
}

export interface AudioQueueDeps {
  player: MediaPlayer;
  speech: SpeechEngine;
  storage?: KeyValueStorage;
  /** 浏览器朗读的语速，默认 0.8 */
  speechRate?: number;
}

export class AudioQueue {
  private readonly player: MediaPlayer;
  private readonly speech: SpeechEngine;
  private readonly storage?: KeyValueStorage;
  private readonly speechRate: number;
  private readonly listeners = new Set<() => void>();
  private queue: Job[] = [];
  private currentJob: Job | undefined;
  private blockedJob: Job | undefined;
  private seq = 0;
  private view: AudioQueueView;

  constructor(deps: AudioQueueDeps) {
    this.player = deps.player;
    this.speech = deps.speech;
    this.storage = deps.storage;
    this.speechRate = deps.speechRate ?? BROWSER_SPEECH_RATE;
    let volume = DEFAULT_VOLUME;
    try {
      const saved = this.storage?.getItem(VOLUME_STORAGE_KEY);
      if (saved !== null && saved !== undefined && saved !== '') volume = clampVolume(Number(saved));
    } catch {
      // 读不了 localStorage 时用默认音量
    }
    this.view = { pending: 0, volume, needsUnlock: false, unlocked: false };
  }

  getView = (): AudioQueueView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** 加入一段（字符串当作音频地址）；返回这一段的结果 */
  play(input: PlayInput, options: PlayOptions = {}): Promise<PlayOutcome> {
    const item = normalizeItem(input);
    if (!item.url && !item.text?.trim()) return Promise.resolve('failed');
    return new Promise<PlayOutcome>((resolve) => {
      if (options.interrupt) this.clear();
      this.view = { ...this.view, lastOutcome: undefined };
      this.seq += 1;
      this.queue.push({ id: this.seq, item, resolve, paused: false });
      this.pump();
      this.emit();
    });
  }

  /** 停止播放并清空队列 */
  stop(): void {
    this.clear();
    this.emit();
  }

  /** 精确取消某个 key 的当前、待播及待解锁项，保留其他页面和告警的播报。 */
  cancel(key: string): void {
    const cancelled = this.queue.filter((job) => job.item.key === key);
    this.queue = this.queue.filter((job) => job.item.key !== key);
    const current = this.currentJob;
    if (current?.item.key === key) {
      const via = this.view.current?.via;
      // 先移除任务身份，底层迟到的 ended/error/stop 才不会影响随后启动的任务。
      this.currentJob = undefined;
      this.view = { ...this.view, current: undefined };
      cancelled.push(current);
      if (via === 'audio') this.player.stop();
      else if (via === 'speech') this.speech.cancel();
    }
    if (this.blockedJob?.item.key === key) {
      cancelled.push(this.blockedJob);
      this.blockedJob = undefined;
      this.view = { ...this.view, needsUnlock: false };
    }
    if (cancelled.length === 0) return;
    if (this.view.last?.key === key) this.view = { ...this.view, lastOutcome: 'stopped' };
    for (const job of cancelled) {
      job.paused = false;
      job.wake?.();
      job.wake = undefined;
      job.resolve('stopped');
    }
    this.pump();
    this.emit();
  }

  /** 暂停原段落；不完成它的 Promise，也不开始排队中的下一段。 */
  pause(): void {
    const job = this.currentJob;
    const current = this.view.current;
    if (!job || !current || job.paused) return;
    job.paused = true;
    this.view = { ...this.view, current: { ...current, paused: true } };
    if (current.via === 'audio') this.player.pause();
    else this.speech.pause();
    this.emit();
  }

  resume(): void {
    const job = this.currentJob;
    const current = this.view.current;
    if (!job || !current || !job.paused) return;
    job.paused = false;
    this.view = { ...this.view, current: { ...current, paused: false } };
    if (current.via === 'audio') this.player.resume();
    else this.speech.resume();
    job.wake?.();
    job.wake = undefined;
    this.emit();
  }

  /** 重播最近一段（打断当前播放） */
  replay(): Promise<PlayOutcome> {
    const last = this.view.last;
    return last ? this.play(last, { interrupt: true }) : Promise.resolve('failed');
  }

  setVolume(volume: number): void {
    const v = clampVolume(volume);
    if (v === this.view.volume) return;
    this.player.setVolume(v);
    try {
      this.storage?.setItem(VOLUME_STORAGE_KEY, String(v));
    } catch {
      // 存不了时只在本页生效
    }
    this.set({ volume: v });
  }

  /** 在用户手势（pointerdown、keydown）里调用：解除自动播放限制，并继续播放被拦截的那一段 */
  unlock(): void {
    const current = this.view.current;
    const job = this.currentJob;
    const backend = current?.via === 'audio' ? this.player : this.speech;
    if (job && current && !job.paused && backend.started === false) {
      // A silent pending request may have been dropped before the first gesture.
      // Keep its public Promise, but replace the job identity so old completion callbacks are ignored.
      this.currentJob = undefined;
      this.view = { ...this.view, current: undefined };
      this.player.stop();
      this.speech.cancel();
      this.queue.unshift({ ...job, paused: false, wake: undefined });
    }
    if (!this.currentJob) {
      this.player.unlock?.();
      this.speech.unlock?.();
    }
    const blocked = this.blockedJob;
    this.blockedJob = undefined;
    if (blocked) this.queue.unshift(blocked);
    this.view = { ...this.view, unlocked: true, needsUnlock: false };
    this.pump();
    this.emit();
  }

  private set(patch: Partial<AudioQueueView>): void {
    this.view = { ...this.view, ...patch };
    this.emit();
  }

  private emit(): void {
    const pending = this.queue.length + (this.blockedJob ? 1 : 0);
    if (pending !== this.view.pending) this.view = { ...this.view, pending };
    for (const listener of [...this.listeners]) listener();
  }

  /** 停止当前播放，排队中的和被拦截的都以 stopped 结束 */
  private clear(): void {
    const jobs = [...(this.currentJob ? [this.currentJob] : []), ...(this.blockedJob ? [this.blockedJob] : []), ...this.queue];
    const wasPlaying = this.currentJob;
    this.currentJob = undefined;
    this.blockedJob = undefined;
    this.queue = [];
    if (wasPlaying) {
      this.player.stop();
      this.speech.cancel();
    }
    this.view = { ...this.view, current: undefined, needsUnlock: false, lastOutcome: undefined };
    for (const job of jobs) {
      job.paused = false;
      job.wake?.();
      job.resolve('stopped');
    }
  }

  private pump(): void {
    if (this.currentJob || this.blockedJob) return;
    const job = this.queue.shift();
    if (!job) return;
    this.currentJob = job;
    this.view = { ...this.view, last: job.item, lastOutcome: undefined };
    void this.run(job);
  }

  private async run(job: Job): Promise<void> {
    const { item } = job;
    if (item.url) {
      this.markCurrent(job, 'audio');
      if (job.paused) await this.waitForResume(job);
      if (this.currentJob !== job) return;
      const r = await this.attempt(() => this.player.play(item.url!, this.view.volume));
      if (job.paused) await this.waitForResume(job);
      if (this.currentJob !== job) return;
      if (r === 'ended') return this.finish(job, 'done');
      if (r === 'blocked') return this.block(job);
      if (r === 'stopped') return this.finish(job, 'stopped');
      // error：退回浏览器朗读
    }
    const text = item.text?.trim();
    if (text && this.speech.available) {
      this.markCurrent(job, 'speech');
      if (job.paused) await this.waitForResume(job);
      if (this.currentJob !== job) return;
      const r = await this.attempt(() => this.speech.speak(text, item.lang ?? 'yue', { rate: this.speechRate, volume: this.view.volume }));
      if (job.paused) await this.waitForResume(job);
      if (this.currentJob !== job) return;
      if (r === 'ended') return this.finish(job, 'done');
      if (r === 'blocked') return this.block(job);
      return this.finish(job, r === 'stopped' ? 'stopped' : 'failed');
    }
    this.finish(job, 'failed');
  }

  private markCurrent(job: Job, via: NowPlaying['via']): void {
    this.set({ current: { id: job.id, item: job.item, via, paused: job.paused } });
  }

  private async waitForResume(job: Job): Promise<void> {
    while (this.currentJob === job && job.paused) {
      await new Promise<void>((resolve) => { job.wake = resolve; });
    }
  }

  private async attempt(play: () => Promise<MediaResult>): Promise<MediaResult> {
    try { return await play(); } catch { return 'error'; }
  }

  private finish(job: Job, outcome: PlayOutcome): void {
    if (this.currentJob !== job) return;
    this.currentJob = undefined;
    this.view = { ...this.view, current: undefined, lastOutcome: outcome };
    job.resolve(outcome);
    this.pump();
    this.emit();
  }

  private block(job: Job): void {
    if (this.currentJob !== job) return;
    this.currentJob = undefined;
    this.blockedJob = job;
    this.view = { ...this.view, current: undefined, needsUnlock: true };
    this.emit();
  }
}

// ---------------------------------------------------------------------------
// 浏览器播放器
// ---------------------------------------------------------------------------

/** 开始播放前最多等这么久（加载卡住时退回浏览器朗读） */
export const AUDIO_START_TIMEOUT_MS = 10_000;

function isNotAllowed(err: unknown): boolean {
  return (err as { name?: string } | undefined)?.name === 'NotAllowedError';
}

let silentWavUrl: string | undefined;
/** 0.05 秒的静音 WAV（data URI），解锁自动播放用 */
function silentWav(): string {
  if (!silentWavUrl) {
    const bytes = encodeWav(new Int16Array(800), 16000);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
    silentWavUrl = `data:audio/wav;base64,${btoa(bin)}`;
  }
  return silentWavUrl;
}

/** 用同一个 HTMLAudioElement 播放所有语音（iOS 上解锁过的元素之后才能自动播放） */
export class HtmlAudioPlayer implements MediaPlayer {
  private el: HTMLAudioElement | undefined;
  private current: { started: boolean; settle: (r: MediaResult) => void; pause: () => void; resume: () => void } | undefined;

  get started(): boolean { return this.current?.started ?? false; }

  private element(): HTMLAudioElement {
    if (!this.el) {
      this.el = new Audio();
      this.el.preload = 'auto';
    }
    return this.el;
  }

  play(url: string, volume: number): Promise<MediaResult> {
    this.stop();
    const el = this.element();
    return new Promise<MediaResult>((resolve) => {
      let done = false;
      let paused = false;
      let waiting = true;
      let attempt = 0;
      let remaining = AUDIO_START_TIMEOUT_MS;
      let deadline = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const freeze = () => {
        if (timer !== undefined) remaining = Math.max(0, deadline - Date.now());
        clearTimeout(timer);
        timer = undefined;
      };
      const arm = () => {
        clearTimeout(timer);
        if (done || paused || !waiting) return;
        deadline = Date.now() + remaining;
        timer = setTimeout(() => settle('error'), remaining);
      };
      const settle = (r: MediaResult) => {
        if (done) return;
        done = true;
        attempt += 1;
        clearTimeout(timer);
        el.onended = null;
        el.onerror = null;
        el.onplaying = null;
        if (this.current?.settle === settle) this.current = undefined;
        if (r !== 'ended') el.pause();
        resolve(r);
      };
      const start = () => {
        if (done || paused) return;
        const token = ++attempt;
        arm();
        try {
          const result = el.play();
          result?.then(() => {
            // A play() started before pause may resolve late; it must not restart sound.
            if (!done && paused) el.pause();
          }).catch((err: unknown) => {
            // pause() aborts pending play(); that rejection belongs to the old attempt.
            if (!done && !paused && token === attempt) settle(isNotAllowed(err) ? 'blocked' : 'error');
          });
        } catch (err) {
          settle(isNotAllowed(err) ? 'blocked' : 'error');
        }
      };
      this.current = {
        started: false,
        settle,
        pause: () => {
          if (done || paused) return;
          paused = true;
          attempt += 1;
          freeze();
          el.pause();
        },
        resume: () => {
          if (done || !paused) return;
          paused = false;
          // A resume must also be confirmed by playing; otherwise it can hang forever.
          if (!waiting) remaining = AUDIO_START_TIMEOUT_MS;
          waiting = true;
          start();
        },
      };
      el.onended = () => settle('ended');
      el.onerror = () => settle('error');
      el.onplaying = () => {
        if (paused) { el.pause(); return; }
        if (this.current?.settle === settle) this.current.started = true;
        waiting = false;
        clearTimeout(timer);
        timer = undefined;
      };
      el.volume = volume;
      el.playbackRate = 1;
      el.src = url;
      start();
    });
  }

  pause(): void { this.current?.pause(); }
  resume(): void { this.current?.resume(); }

  stop(): void {
    this.current?.settle('stopped');
    this.el?.pause();
  }

  setVolume(volume: number): void {
    if (this.el) this.el.volume = volume;
  }

  unlock(): void {
    if (this.current) return;
    const el = this.element();
    el.src = silentWav();
    try { el.play()?.catch(() => undefined); } catch { /* A later real play reports blocking. */ }
  }
}
