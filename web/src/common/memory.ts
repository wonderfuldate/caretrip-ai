// 回忆短片播放器的纯逻辑（任务 13.2；需求 23.1～23.3）：两端共用的 MemoryPlayer.tsx、子女端卡片、长辈端弹窗和下载录制都用这里的函数。
import type { DemoState, MemoryReel, MemoryScene } from '../../../shared/types';
import type { SpeechItem } from './audio';
import type { SpeechLang } from './browserSpeech';

/** 回忆短片语音的 key 前缀：关闭播放器时只停掉这些 */
export const MEMORY_SPEECH_PREFIX = 'memory:';
/** 场景之间淡入淡出的时长 */
export const MEMORY_FADE_MS = 700;
/** 到了 durationMs 语音还没播完时，最多再等这么久 */
export const MEMORY_AUDIO_GRACE_MS = 4000;
/** 长辈端看过的短片 id（不再弹出） */
export const MEMORY_SEEN_KEY = 'xiaoxing.memorySeen';

export type MemorySide = 'child' | 'elder';

/** 字幕：子女端显示普通话，长辈端显示方言 */
export const captionOf = (scene: MemoryScene, side: MemorySide): string => (side === 'child' ? scene.mandarin : scene.dialect);

/** 一个场景的旁白：有 audioUrl 时播放合成语音，没有（或加载失败）时浏览器朗读方言旁白 */
export function memorySpeechOf(reel: Pick<MemoryReel, 'id'>, index: number, scene: MemoryScene, lang: SpeechLang): SpeechItem {
  return {
    ...(scene.audioUrl ? { url: scene.audioUrl } : {}),
    text: scene.dialect,
    lang,
    key: `${MEMORY_SPEECH_PREFIX}${reel.id}:${index}`,
  };
}

/** 切到下一张：停留满 durationMs 并且语音播完；语音迟迟不结束时最多再等 MEMORY_AUDIO_GRACE_MS */
export function shouldAdvance(elapsedMs: number, durationMs: number, audioDone: boolean): boolean {
  if (elapsedMs < durationMs) return false;
  return audioDone || elapsedMs >= durationMs + MEMORY_AUDIO_GRACE_MS;
}

/** Ken Burns 缓慢推拉：奇偶场景交替推近、拉远，平移方向轮换。scale 与 translate（百分比）从 from 变到 to */
export interface KenBurns {
  from: { scale: number; x: number; y: number };
  to: { scale: number; x: number; y: number };
}

const PANS: readonly [number, number][] = [
  [-3, -2],
  [3, -2],
  [-3, 2],
  [3, 2],
];

export function kenBurnsOf(index: number): KenBurns {
  const [x, y] = PANS[index % PANS.length]!;
  const near = { scale: 1.14, x, y };
  const far = { scale: 1.02, x: 0, y: 0 };
  return index % 2 === 0 ? { from: far, to: near } : { from: near, to: far };
}

/** 进度 t（0～1）时的变换 */
export function kenBurnsAt(k: KenBurns, t: number): { scale: number; x: number; y: number } {
  const p = Math.min(1, Math.max(0, t));
  const lerp = (a: number, b: number) => a + (b - a) * p;
  return { scale: lerp(k.from.scale, k.to.scale), x: lerp(k.from.x, k.to.x), y: lerp(k.from.y, k.to.y) };
}

/** 子女端卡片的状态 */
export type MemoryCardView =
  | { kind: 'none'; canGenerate: boolean; hint: string }
  | { kind: 'generating'; text: string }
  | { kind: 'ready'; reel: MemoryReel; seconds: number }
  | { kind: 'failed'; error: string };

export const MEMORY_TEXT = {
  intro: '旅途结束后，用照片和 AI 配音做一段 30～60 秒的短片',
  generate: '生成回忆短片',
  retry: '重试',
  play: '播放',
  download: '下载',
  noCard: '爸妈收到行程卡后才能生成',
  notEnded: '行程还没结束，现在生成会用到目前为止的照片',
  elderPrompt: '女儿给您做了一段回忆短片',
  elderWatch: '看一看',
  elderAgain: '再看一遍',
  elderHome: '回到首页',
} as const;

export function memoryCardViewOf(state: Pick<DemoState, 'tripCard' | 'memory'>): MemoryCardView {
  const m = state.memory;
  if (m?.status === 'generating') {
    const p = m.progress;
    const text = !p || p.stage === 'script' ? '正在写旁白…' : `正在配音 ${p.done}/${p.total}…`;
    return { kind: 'generating', text };
  }
  if (m?.status === 'ready' && m.scenes.length > 0) return { kind: 'ready', reel: m, seconds: Math.round(m.totalMs / 1000) };
  if (m?.status === 'failed') return { kind: 'failed', error: m.error ?? '生成失败' };
  const card = state.tripCard;
  if (!card) return { kind: 'none', canGenerate: false, hint: MEMORY_TEXT.noCard };
  return { kind: 'none', canGenerate: true, hint: card.tripEnded ? MEMORY_TEXT.intro : `${MEMORY_TEXT.intro}。${MEMORY_TEXT.notEnded}` };
}

/** 长辈端首页要弹出的短片：ready、属于当前行程卡、没看过 */
export function pushedMemoryOf(state: Pick<DemoState, 'tripCard' | 'memory'> | undefined, seen: ReadonlySet<string>): MemoryReel | undefined {
  const m = state?.memory;
  if (!m || m.status !== 'ready' || m.scenes.length === 0) return undefined;
  if (m.orderId !== state?.tripCard?.orderId || seen.has(m.id)) return undefined;
  return m;
}

/** 看过的 id，只留最近 20 个 */
export function addSeen(list: readonly string[], id: string): string[] {
  return [...list.filter((x) => x !== id), id].slice(-20);
}

/** 下载的文件名：孝行回忆-爸妈北京之旅.webm（去掉文件名里不能用的字符） */
export const memoryFileNameOf = (reel: Pick<MemoryReel, 'title'>): string => `孝行回忆-${reel.title.replace(/[\\/:*?"<>|\s]/g, '') || '短片'}.webm`;

/** 浏览器能录的 webm 格式，优先带音频的 vp9/vp8；都不支持时为 undefined */
export function pickWebmMime(isTypeSupported: (mime: string) => boolean): string | undefined {
  return ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => {
    try {
      return isTypeSupported(m);
    } catch {
      return false;
    }
  });
}

/** 把文字按宽度折行（canvas 录制用），最多 maxLines 行，超出的截断加省略号 */
export function wrapText(text: string, maxWidth: number, measure: (s: string) => number, maxLines = 2): string[] {
  const lines: string[] = [];
  let line = '';
  for (const ch of [...text]) {
    if (line && measure(line + ch) > maxWidth) {
      lines.push(line);
      line = ch;
    } else line += ch;
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${[...kept[maxLines - 1]!].slice(0, -1).join('')}…`;
  return kept;
}
