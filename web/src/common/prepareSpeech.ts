import { api } from './api';
import type { SpeechItem } from './audio';

/** 动态提示没有预合成文件时，使用与行程卡相同的语音服务；服务端按原文和语言缓存。 */
export async function prepareSpeech<T extends SpeechItem>(item: T, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new DOMException('播放已取消', 'AbortError');
  if (item.url || !item.text?.trim()) return item;
  try {
    const result = await api.post<{ ok: true; audioUrl?: string }>('/api/speech', {
      text: item.text.trim(), lang: item.lang ?? 'yue',
    }, { signal, timeoutMs: 15_000 });
    if (signal.aborted) throw new DOMException('播放已取消', 'AbortError');
    return result.audioUrl ? { ...item, url: result.audioUrl } : item;
  } catch (error) {
    if (signal.aborted) throw error;
    // 服务端语音暂时不可用时仍可使用本机朗读；其真实启动状态由播放队列处理。
    return item;
  }
}
