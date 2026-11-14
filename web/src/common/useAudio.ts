// 页面共用的音频播放队列（单例）和 React Hook。
import { useSyncExternalStore } from 'react';
import { AudioQueue, HtmlAudioPlayer, type AudioQueueView, type NowPlaying, type PlayInput, type PlayOptions, type PlayOutcome } from './audio';
import { BrowserSpeechEngine } from './browserSpeech';

let queue: AudioQueue | undefined;

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** 页面共用的播放队列 */
export function getAudioQueue(): AudioQueue {
  if (!queue) {
    queue = new AudioQueue({ player: new HtmlAudioPlayer(), speech: new BrowserSpeechEngine(), storage: safeStorage() });
  }
  return queue;
}

/** 播放一段：字符串为音频地址；{ url?, text, lang } 没有 url 或播放失败时用浏览器朗读 text */
export function playAudio(input: PlayInput, options?: PlayOptions): Promise<PlayOutcome> {
  return getAudioQueue().play(input, options);
}

export function stopAudio(): void {
  getAudioQueue().stop();
}

/** 取消指定页面/段落的播报，保留其他 key 的当前与排队内容。 */
export function cancelAudio(key: string): void {
  getAudioQueue().cancel(key);
}

export function pauseAudio(): void {
  getAudioQueue().pause();
}

export function resumeAudio(): void {
  getAudioQueue().resume();
}

/** 再听一遍：重播最近一段 */
export function replayAudio(): Promise<PlayOutcome> {
  return getAudioQueue().replay();
}

/** 音量 0～1，记在 localStorage */
export function setVolume(volume: number): void {
  getAudioQueue().setVolume(volume);
}

/** 在用户手势里调用，解除浏览器的自动播放限制 */
export function unlockAudio(): void {
  getAudioQueue().unlock();
}

/**
 * 在页面上监听点击和按键：还没解锁或播放被拦截时，下一次 pointerdown / keydown 自动调用 unlockAudio()。
 * 返回取消监听的函数。页面入口调用一次即可。
 */
export function installAudioUnlock(target: Pick<Document, 'addEventListener' | 'removeEventListener'> = document): () => void {
  const handler = () => {
    const v = getAudioQueue().getView();
    if (!v.unlocked || v.needsUnlock) unlockAudio();
  };
  const opts = { capture: true, passive: true } as const;
  target.addEventListener('pointerdown', handler, opts);
  target.addEventListener('keydown', handler, opts);
  return () => {
    target.removeEventListener('pointerdown', handler, opts);
    target.removeEventListener('keydown', handler, opts);
  };
}

export interface AudioQueueHook extends AudioQueueView {
  play: typeof playAudio;
  stop: typeof stopAudio;
  cancel: typeof cancelAudio;
  pause: typeof pauseAudio;
  resume: typeof resumeAudio;
  replay: typeof replayAudio;
  setVolume: typeof setVolume;
  unlock: typeof unlockAudio;
}

const actions = { play: playAudio, stop: stopAudio, cancel: cancelAudio, pause: pauseAudio, resume: resumeAudio, replay: replayAudio, setVolume, unlock: unlockAudio };

/** 播放队列的状态：正在播哪段、音量、是否需要点一下开启声音 */
export function useAudioQueue(): AudioQueueHook {
  const q = getAudioQueue();
  const view = useSyncExternalStore(q.subscribe, q.getView, q.getView);
  return { ...view, ...actions };
}

/** 正在播报的一段（没有时为 undefined），界面据此高亮对应的大字 */
export function useNowPlaying(): NowPlaying | undefined {
  const q = getAudioQueue();
  return useSyncExternalStore(
    q.subscribe,
    () => q.getView().current,
    () => q.getView().current,
  );
}
