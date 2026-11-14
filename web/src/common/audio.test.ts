import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUDIO_START_TIMEOUT_MS, AudioQueue, HtmlAudioPlayer, clampVolume, VOLUME_STORAGE_KEY, type MediaPlayer, type MediaResult, type SpeechEngine } from './audio';
import type { SpeechLang } from './browserSpeech';

/** 假播放器：记录每次播放，由测试决定每段的结果 */
class FakePlayer implements MediaPlayer {
  log: string[] = [];
  volume = -1;
  unlocked = 0;
  paused = false;
  started: boolean | undefined;
  private pending: { url: string; resolve: (r: MediaResult) => void } | undefined;
  play(url: string, volume: number): Promise<MediaResult> {
    this.pending?.resolve('stopped');
    this.log.push(`play ${url}`);
    this.volume = volume;
    return new Promise((resolve) => {
      this.pending = { url, resolve };
    });
  }
  stop(): void {
    this.paused = false;
    this.log.push('stop');
    const p = this.pending;
    this.pending = undefined;
    p?.resolve('stopped');
  }
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  setVolume(v: number): void {
    this.volume = v;
  }
  unlock(): void {
    this.unlocked += 1;
  }
  get playing(): string | undefined {
    return this.pending?.url;
  }
  /** 让正在播的一段以 r 结束 */
  end(r: MediaResult = 'ended'): void {
    const p = this.pending;
    this.pending = undefined;
    p?.resolve(r);
  }
}

class FakeSpeech implements SpeechEngine {
  available = true;
  paused = false;
  started: boolean | undefined;
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  log: string[] = [];
  options: { rate: number; volume: number } | undefined;
  private pending: ((r: MediaResult) => void) | undefined;
  speak(text: string, lang: SpeechLang, options: { rate: number; volume: number }): Promise<MediaResult> {
    this.log.push(`speak ${lang} ${text}`);
    this.options = options;
    return new Promise((resolve) => {
      this.pending = resolve;
    });
  }
  cancel(): void {
    this.paused = false;
    const p = this.pending;
    this.pending = undefined;
    p?.('stopped');
  }
  end(r: MediaResult = 'ended'): void {
    const p = this.pending;
    this.pending = undefined;
    p?.(r);
  }
}

class MemoryStorage {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup(storage = new MemoryStorage()) {
  const player = new FakePlayer();
  const speech = new FakeSpeech();
  const queue = new AudioQueue({ player, speech, storage });
  return { player, speech, queue, storage };
}

describe('AudioQueue', () => {
  it('按加入顺序一段一段播放，并暴露正在播的一段', async () => {
    const { player, queue } = setup();
    const a = queue.play({ url: '/media/tts/a.mp3', text: '听朝九点出门', key: 'r1' });
    const b = queue.play('/media/tts/b.mp3');
    expect(player.playing).toBe('/media/tts/a.mp3');
    expect(queue.getView().current).toMatchObject({ via: 'audio', item: { key: 'r1', text: '听朝九点出门' } });
    expect(queue.getView().pending).toBe(1);

    player.end();
    await expect(a).resolves.toBe('done');
    expect(player.playing).toBe('/media/tts/b.mp3');
    expect(queue.getView().pending).toBe(0);
    player.end();
    await expect(b).resolves.toBe('done');
    expect(queue.getView().current).toBeUndefined();
    expect(player.log).toEqual(['play /media/tts/a.mp3', 'play /media/tts/b.mp3']);
  });

  it('interrupt：停止当前和排队中的，立即播新的一段', async () => {
    const { player, queue } = setup();
    const a = queue.play('/a.mp3');
    const b = queue.play('/b.mp3');
    const c = queue.play('/c.mp3', { interrupt: true });
    await expect(a).resolves.toBe('stopped');
    await expect(b).resolves.toBe('stopped');
    expect(player.playing).toBe('/c.mp3');
    player.end();
    await expect(c).resolves.toBe('done');
  });

  it('没有 url 时用浏览器朗读文字（粤语 0.8 倍语速）', async () => {
    const { player, speech, queue } = setup();
    const p = queue.play({ text: '你好', lang: 'yue' });
    expect(player.log).toEqual([]);
    expect(speech.log).toEqual(['speak yue 你好']);
    expect(speech.options).toEqual({ rate: 0.8, volume: 1 });
    expect(queue.getView().current?.via).toBe('speech');
    speech.end();
    await expect(p).resolves.toBe('done');
  });

  it('mp3 播放失败时退回浏览器朗读；朗读也不可用时结果为 failed', async () => {
    const { player, speech, queue } = setup();
    const p = queue.play({ url: '/bad.mp3', text: '我没听清楚', lang: 'cmn' });
    player.end('error');
    await tick();
    expect(speech.log).toEqual(['speak cmn 我没听清楚']);
    speech.end();
    await expect(p).resolves.toBe('done');

    speech.available = false;
    const q = queue.play({ url: '/bad.mp3', text: '再试一次' });
    player.end('error');
    await expect(q).resolves.toBe('failed');
  });

  it('没有内容时直接返回 failed，不影响队列', async () => {
    const { player, queue } = setup();
    await expect(queue.play({ text: '   ' })).resolves.toBe('failed');
    expect(player.log).toEqual([]);
  });

  it('被自动播放限制拦截时等待解锁，解锁后从这一段继续', async () => {
    const { player, queue } = setup();
    const a = queue.play('/a.mp3');
    const b = queue.play('/b.mp3');
    player.end('blocked');
    await tick();
    expect(queue.getView().needsUnlock).toBe(true);
    expect(queue.getView().current).toBeUndefined();
    expect(queue.getView().pending).toBe(2);
    expect(player.playing).toBeUndefined();

    queue.unlock();
    expect(player.unlocked).toBe(1);
    expect(queue.getView()).toMatchObject({ needsUnlock: false, unlocked: true });
    expect(player.playing).toBe('/a.mp3');
    player.end();
    await expect(a).resolves.toBe('done');
    player.end();
    await expect(b).resolves.toBe('done');
    expect(player.log).toEqual(['play /a.mp3', 'play /a.mp3', 'play /b.mp3']);
  });

  it('stop() 停止播放并清空队列（包括等待解锁的）', async () => {
    const { player, queue } = setup();
    const a = queue.play('/a.mp3');
    player.end('blocked');
    await tick();
    const b = queue.play('/b.mp3');
    queue.stop();
    await expect(a).resolves.toBe('stopped');
    await expect(b).resolves.toBe('stopped');
    expect(queue.getView()).toMatchObject({ needsUnlock: false, pending: 0 });
  });

  it('replay() 重播最近一段', async () => {
    const { player, queue } = setup();
    await expect(queue.replay()).resolves.toBe('failed');
    const a = queue.play({ url: '/a.mp3', text: '在 6 号检票口' });
    player.end();
    await a;
    const r = queue.replay();
    expect(player.playing).toBe('/a.mp3');
    expect(queue.getView().current?.item.text).toBe('在 6 号检票口');
    player.end();
    await expect(r).resolves.toBe('done');
  });

  it('音量限制在 0～1，记在存储里，下次打开时恢复', () => {
    const storage = new MemoryStorage();
    const { player, queue } = setup(storage);
    expect(queue.getView().volume).toBe(1);
    queue.setVolume(0.4);
    expect(player.volume).toBe(0.4);
    expect(storage.getItem(VOLUME_STORAGE_KEY)).toBe('0.4');
    queue.setVolume(3);
    expect(queue.getView().volume).toBe(1);

    storage.setItem(VOLUME_STORAGE_KEY, '0.25');
    const again = setup(storage);
    expect(again.queue.getView().volume).toBe(0.25);
    void again.queue.play('/a.mp3');
    expect(again.player.volume).toBe(0.25);

    expect(clampVolume(-1)).toBe(0);
    expect(clampVolume('abc')).toBe(1);
  });

  it('订阅者在播放状态变化时收到通知', async () => {
    const { player, queue } = setup();
    const seen: (string | undefined)[] = [];
    queue.subscribe(() => seen.push(queue.getView().current?.item.url));
    const a = queue.play('/a.mp3');
    player.end();
    await a;
    expect(seen).toContain('/a.mp3');
    expect(seen[seen.length - 1]).toBeUndefined();
  });
});

describe('AudioQueue pause/resume', () => {
  it('底层同步启动异常也会完成失败或转入语音兜底，不留下挂起的任务', async () => {
    const { player, speech, queue } = setup();
    player.play = () => { throw new Error('native audio unavailable'); };
    const result = queue.play({ url: '/a.mp3', text: '请带好身份证' });
    await tick();
    expect(speech.log).toHaveLength(1);
    speech.end('error');
    await expect(result).resolves.toBe('failed');
    expect(queue.getView().lastOutcome).toBe('failed');
  });

  it('暂停保持原任务和 Promise；迟到的 ended 不推进下一项，继续后才完成', async () => {
    const { player, queue } = setup();
    let completed = false;
    const first = queue.play('/first.mp3').then((r) => { completed = true; return r; });
    const next = queue.play('/next.mp3');
    const id = queue.getView().current!.id;
    queue.pause();
    expect(queue.getView().current).toMatchObject({ id, paused: true });
    expect(player.paused).toBe(true);
    player.end();
    await tick();
    expect(completed).toBe(false);
    expect(player.log).toEqual(['play /first.mp3']);
    queue.resume();
    await expect(first).resolves.toBe('done');
    expect(queue.getView().current).toMatchObject({ paused: false, item: { url: '/next.mp3' } });
    queue.stop();
    await expect(next).resolves.toBe('stopped');
  });

  it('暂停中的媒体失败不偷偷开始语音兜底；继续后才能切换，stop 清理暂停', async () => {
    const { player, speech, queue } = setup();
    const result = queue.play({ url: '/bad.mp3', text: '请带好身份证' });
    queue.pause();
    player.end('error');
    await tick();
    expect(speech.log).toEqual([]);
    queue.resume();
    await tick();
    expect(speech.log).toHaveLength(1);
    queue.pause();
    expect(speech.paused).toBe(true);
    queue.stop();
    await expect(result).resolves.toBe('stopped');
    expect(speech.paused).toBe(false);
    expect(queue.getView().current).toBeUndefined();
  });

  it('打断暂停项不会留下暂停状态，失败结果可以由界面反馈', async () => {
    const { player, queue } = setup();
    const old = queue.play('/old.mp3');
    queue.pause();
    const next = queue.play('/new.mp3', { interrupt: true });
    await expect(old).resolves.toBe('stopped');
    expect(queue.getView().current?.paused).toBe(false);
    player.end('error');
    await expect(next).resolves.toBe('failed');
    expect(queue.getView().lastOutcome).toBe('failed');
    const retry = queue.replay();
    expect(queue.getView().lastOutcome).toBeUndefined();
    player.end();
    await expect(retry).resolves.toBe('done');
    expect(queue.getView().lastOutcome).toBe('done');
  });

  it('用户手势重试尚未启动的同一任务，旧取消回调不能结束新播放；已启动时不重播', async () => {
    const { player, queue } = setup();
    player.started = false;
    const result = queue.play('/waiting.mp3');
    queue.unlock();
    player.started = true;
    await tick();
    expect(queue.getView().current?.item.url).toBe('/waiting.mp3');
    expect(player.log.filter((x) => x.startsWith('play'))).toHaveLength(2);
    queue.unlock();
    expect(player.log.filter((x) => x.startsWith('play'))).toHaveLength(2);
    player.end();
    await expect(result).resolves.toBe('done');
  });
});

class FakeAudioElement {
  static last: FakeAudioElement;
  preload = '';
  volume = 1;
  playbackRate = 1;
  src = '';
  currentTime = 0;
  paused = true;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onplaying: (() => void) | null = null;
  requests: { resolve: () => void; reject: (reason: unknown) => void }[] = [];
  constructor() { FakeAudioElement.last = this; }
  play() {
    this.paused = false;
    return new Promise<void>((resolve, reject) => { this.requests.push({ resolve, reject }); });
  }
  pause() { this.paused = true; }
  start() { this.onplaying?.(); this.requests.at(-1)?.resolve(); }
}

describe('HtmlAudioPlayer pause/resume', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const setupHtml = () => {
    vi.useFakeTimers();
    vi.stubGlobal('Audio', FakeAudioElement);
    return new HtmlAudioPlayer();
  };

  it('加载中暂停冻结启动超时，忽略 pause 引起的旧 AbortError，并从同一位置继续', async () => {
    const player = setupHtml();
    let result: MediaResult | undefined;
    const promise = player.play('/a.mp3', 1).then((r) => { result = r; return r; });
    const el = FakeAudioElement.last;
    await vi.advanceTimersByTimeAsync(1000);
    player.pause();
    el.requests[0]!.reject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(AUDIO_START_TIMEOUT_MS * 3);
    expect(result).toBeUndefined();
    el.currentTime = 12.5;
    player.resume();
    el.start();
    expect(el.currentTime).toBe(12.5);
    expect(el.src).toBe('/a.mp3');
    expect(player.started).toBe(true);
    el.onended?.();
    await expect(promise).resolves.toBe('ended');
  });

  it('暂停时迟到的 playing 与 play 成功不会发出声音', async () => {
    const player = setupHtml();
    const promise = player.play('/a.mp3', 1);
    const el = FakeAudioElement.last;
    player.pause();
    el.paused = false;
    el.start();
    await Promise.resolve();
    expect(el.paused).toBe(true);
    player.stop();
    await expect(promise).resolves.toBe('stopped');
  });

  it('继续被浏览器拦截时返回 blocked；不会把 play Promise 永久挂起', async () => {
    const player = setupHtml();
    const promise = player.play('/a.mp3', 1);
    const el = FakeAudioElement.last;
    el.start();
    player.pause();
    player.resume();
    el.requests.at(-1)!.reject({ name: 'NotAllowedError' });
    await expect(promise).resolves.toBe('blocked');
    expect(el.paused).toBe(true);
  });

  it('恢复没有 playing 确认时超时报错；旧播放的迟到拒绝不能结束下一段', async () => {
    const player = setupHtml();
    const first = player.play('/old.mp3', 1);
    const el = FakeAudioElement.last;
    const oldRequest = el.requests[0]!;
    const next = player.play('/new.mp3', 1);
    oldRequest.reject({ name: 'NotAllowedError' });
    el.start();
    await expect(first).resolves.toBe('stopped');
    player.pause();
    player.resume();
    await vi.advanceTimersByTimeAsync(AUDIO_START_TIMEOUT_MS);
    await expect(next).resolves.toBe('error');
  });
});

describe('AudioQueue.cancel(key)', () => {
  it('只取消相同 key 的全部待播项，保留当前告警及相似前缀的其他项', async () => {
    const { player, queue } = setup();
    const alert = queue.play({ url: '/alert.mp3', key: 'alert:1' });
    const home1 = queue.play({ url: '/home-a.mp3', key: 'home:1' });
    const home2 = queue.play({ url: '/home-b.mp3', key: 'home:1' });
    const other = queue.play({ url: '/other.mp3', key: 'home:10' });
    queue.cancel('home:1');
    await expect(home1).resolves.toBe('stopped');
    await expect(home2).resolves.toBe('stopped');
    expect(queue.getView()).toMatchObject({ current: { item: { key: 'alert:1' } }, pending: 1 });
    expect(player.log).toEqual(['play /alert.mp3']);
    player.end();
    await expect(alert).resolves.toBe('done');
    expect(player.playing).toBe('/other.mp3');
    player.end();
    await expect(other).resolves.toBe('done');
  });

  it('取消暂停中的当前项会唤醒其等待，迟到的失败不启动兜底或终止随后告警', async () => {
    const { player, speech, queue } = setup();
    const home = queue.play({ url: '/home.mp3', text: '首页文字', key: 'home' });
    const alert = queue.play({ url: '/alert.mp3', key: 'alert' });
    queue.pause();
    player.end('error');
    await tick();
    queue.cancel('home');
    await expect(home).resolves.toBe('stopped');
    await tick();
    expect(speech.log).toEqual([]);
    expect(queue.getView().current).toMatchObject({ paused: false, item: { key: 'alert' } });
    player.end();
    await expect(alert).resolves.toBe('done');
  });

  it('取消 blocked 项与同 key 待播项，清理解锁提示并继续其他项，解锁不复活旧项', async () => {
    const { player, queue } = setup();
    const blocked = queue.play({ url: '/home.mp3', key: 'home' });
    player.end('blocked');
    await tick();
    const duplicate = queue.play({ url: '/home-again.mp3', key: 'home' });
    const alert = queue.play({ url: '/alert.mp3', key: 'alert' });
    queue.cancel('home');
    await expect(blocked).resolves.toBe('stopped');
    await expect(duplicate).resolves.toBe('stopped');
    expect(queue.getView()).toMatchObject({ needsUnlock: false, pending: 0, current: { item: { key: 'alert' } } });
    queue.unlock();
    player.end();
    await expect(alert).resolves.toBe('done');
    expect(player.log).toEqual(['play /home.mp3', 'play /alert.mp3']);
  });

  it('不取消别的 blocked 告警；取消当前浏览器语音只停止该引擎', async () => {
    const { player, speech, queue } = setup();
    const blocked = queue.play({ url: '/alert.mp3', key: 'alert' });
    player.end('blocked');
    await tick();
    const home = queue.play({ text: '首页', key: 'home' });
    queue.cancel('home');
    await expect(home).resolves.toBe('stopped');
    expect(queue.getView().needsUnlock).toBe(true);
    queue.unlock();
    player.end();
    await expect(blocked).resolves.toBe('done');
    const talking = queue.play({ text: '首页', key: 'home' });
    const next = queue.play({ url: '/next.mp3', key: 'next' });
    queue.cancel('home');
    await expect(talking).resolves.toBe('stopped');
    expect(speech.paused).toBe(false);
    expect(player.log).not.toContain('stop');
    expect(player.playing).toBe('/next.mp3');
    player.end();
    await expect(next).resolves.toBe('done');
  });
});
