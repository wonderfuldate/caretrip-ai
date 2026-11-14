// 现在卡片的自动播报（需求 11.3）：卡片内容变化（标识变化）时自动播一次，同一内容不重复播。
// - 播过的标识记在模块里：切到全部行程、求助再回来不重播；刷新页面后首次进入首页播一次。
// - 正在播的是首页卡片的旧内容时打断它；正在播别的（整屏提醒、问答回答）时排在后面，不抢话。
// - 浏览器拦住自动播放时，播放队列显示“点一下开启声音”，点一下后从被拦住的这段继续播。
import { useCallback, useEffect, useRef, useState } from 'react';
import { cancelAudio, getAudioQueue, playAudio, useNowPlaying, type SpeechItem } from '../../common';
import { prepareSpeech } from '../../common/prepareSpeech';

let lastAnnounced: string | undefined;

/** 停止正在播的、标识以 prefix 开头的语音（如离开首页时停掉卡片播报） */
export function stopSpeechWithPrefix(prefix: string): void {
  const key = getAudioQueue().getView().current?.item.key;
  if (key?.startsWith(prefix)) cancelAudio(key);
}

/**
 * 内容变化时自动播报 speech（enabled 为 false 时先不播，等回到首页再播）；返回“再听一遍”。
 * @param prefix 首页卡片语音标识的前缀，用来判断正在播的是不是旧的卡片内容
 */
export function useCardSpeech(speech: SpeechItem & { key: string }, enabled: boolean, prefix: string): { replay: () => void; preparing: boolean } {
  const ref = useRef(speech);
  ref.current = speech;
  const request = useRef<AbortController>();
  const [preparing, setPreparing] = useState(false);

  const start = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const item = ref.current;
    setPreparing(!item.url);
    void prepareSpeech(item, controller.signal).then(async (ready) => {
      if (controller.signal.aborted) return;
      setPreparing(false);
      lastAnnounced = item.key;
      // 合成期间可能已经有提醒开始播报；以此刻的队列决定是否替换首页旧内容。
      const playing = getAudioQueue().getView().current?.item.key;
      const result = await playAudio(ready, { interrupt: playing?.startsWith(prefix) ?? false });
      if (result === 'failed' && lastAnnounced === item.key) lastAnnounced = undefined;
    }).catch(() => {
      if (!controller.signal.aborted) setPreparing(false);
    });
  }, [prefix]);

  useEffect(() => {
    if (!enabled || lastAnnounced === speech.key) return;
    start();
  }, [speech.key, enabled, prefix, start]);

  // 离开页面或卡片变化时，取消尚未完成的合成，避免旧提示迟到后突然开始播放。
  useEffect(() => () => {
    request.current?.abort();
    cancelAudio(speech.key);
  }, [speech.key, enabled]);

  return { replay: start, preparing };
}

/** 正在播的是不是这段 */
export function useSpeaking(key: string): boolean {
  return useNowPlaying()?.item.key === key;
}
