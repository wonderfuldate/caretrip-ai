// 拍照问路（任务 13.1；需求 22）的长辈端纯逻辑：文案、照片缩放尺寸、播报内容，
// 以及演示控制条触发的回答要不要整屏弹出（看过的回答编号记在 localStorage，本机正在拍照问路时不弹）。
import type { DemoState, PhotoAnswer } from '../../../../shared/types';
import { ApiError, type SpeechItem, type SpeechLang } from '../../common';

export const PHOTO_TEXT = {
  button: '拍照问路',
  waiting: '正在看，请稍等',
  failed: '没有成功，请再拍一次',
  noTrip: '还没有收到行程卡',
  help: '去求助',
  home: '回到首页',
  photoAlt: '拍的指示牌',
} as const;

/** 拍照问路语音的 key 前缀（离开时只停自己的语音） */
export const PHOTO_SPEECH_PREFIX = 'elder-photo:';
/** 上传前把照片缩到长边不超过这么多像素（够看清指示牌，上传和识别更快） */
export const MAX_PHOTO_EDGE = 1280;
/** 缩放后的 JPEG 质量 */
export const PHOTO_JPEG_QUALITY = 0.85;

/** 长边缩到 max 以内，保持比例；本来就小的不放大 */
export function fitWithin(width: number, height: number, max = MAX_PHOTO_EDGE): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 };
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** 回答的播报：服务端合成的方言语音，没有时由浏览器朗读方言文字 */
export function photoSpeechOf(answer: Pick<PhotoAnswer, 'id' | 'dialect' | 'audioUrl'>, lang: SpeechLang): SpeechItem {
  return { key: `${PHOTO_SPEECH_PREFIX}${answer.id}`, text: answer.dialect, lang, ...(answer.audioUrl ? { url: answer.audioUrl } : {}) };
}

/** 普通话小字只在和方言不同时显示 */
export function showMandarin(answer: Pick<PhotoAnswer, 'dialect' | 'mandarin'>): boolean {
  return answer.mandarin.trim() !== '' && answer.mandarin.trim() !== answer.dialect.trim();
}

/** 接口出错时给长辈看的一句话：没有行程卡（409）或没有成功 */
export function photoErrorText(err: unknown): string {
  return err instanceof ApiError && err.status === 409 ? PHOTO_TEXT.noTrip : PHOTO_TEXT.failed;
}

// ---------------------------------------------------------------------------
// 演示控制条触发的回答
// ---------------------------------------------------------------------------

export const PHOTO_SEEN_KEY = 'xiaoxing.elder.photoSeen';
/** 最多记住最近这么多个看过的回答编号 */
export const MAX_SEEN_IDS = 30;

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): KeyValueStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** 看过的回答编号；读不了 localStorage 时为空 */
export function readSeenPhotoAnswers(storage: KeyValueStorage | undefined = defaultStorage()): string[] {
  try {
    const v: unknown = JSON.parse(storage?.getItem(PHOTO_SEEN_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** 记下看过的回答编号（只留最近 MAX_SEEN_IDS 个）；写不了时忽略 */
export function markPhotoAnswerSeen(id: string, storage: KeyValueStorage | undefined = defaultStorage()): void {
  const ids = readSeenPhotoAnswers(storage).filter((x) => x !== id);
  ids.push(id);
  try {
    storage?.setItem(PHOTO_SEEN_KEY, JSON.stringify(ids.slice(-MAX_SEEN_IDS)));
  } catch {
    // 隐私模式等写不了时，本次页面内仍由调用方的状态控制
  }
}

let localPending = 0;

/** 本机开始拍照问路：期间状态里出现的新回答是本机这次的，不整屏弹出 */
export function beginLocalPhoto(): void {
  localPending += 1;
}

/** 本机拍照问路结束：记下这次回答的编号（之后也不弹出） */
export function endLocalPhoto(answerId?: string): void {
  if (answerId) markPhotoAnswerSeen(answerId);
  localPending = Math.max(0, localPending - 1);
}

export function isLocalPhotoPending(): boolean {
  return localPending > 0;
}

/**
 * 要整屏弹出的回答：状态里最近一次拍照问路的回答属于当前行程卡、没看过、本机也没有正在拍照问路。
 * 其他情况返回 undefined。
 */
export function pushedPhotoAnswer(
  state: Pick<DemoState, 'tripCard' | 'lastPhotoAnswer'> | undefined,
  seen: ReadonlySet<string>,
  localBusy: boolean,
): PhotoAnswer | undefined {
  const a = state?.lastPhotoAnswer;
  if (!a || localBusy || seen.has(a.id)) return undefined;
  if (!state?.tripCard || a.orderId !== state.tripCard.orderId) return undefined;
  return a;
}
