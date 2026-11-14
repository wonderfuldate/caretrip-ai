// 长辈端的视图规则（任务 10.1；需求 10.1～10.7）：纯函数，不依赖 DOM 和 React，便于单测。
// 页面只有这几种：
// - loading：还没拿到第一份状态快照（显示“请稍等”）；
// - waiting：还没有行程卡，或行程卡还没送出（需求 10.1）；
// - received：已送达、还没打开，整屏提示“女儿给您送来一趟北京之旅”（需求 10.2）；
// - opening：打开流程，依次 message 播子女留言 → overview 播行程概要 → consent 问是否共享位置（需求 10.3～10.6）；
// - home：已打开、已选择是否共享位置，显示首页（任务 10.2）。
// 打开流程的前两步只记在本机（ElderLocal，刷新即丢失）；状态里只有 opened 和 locationConsent。所以刷新页面时：
// 已打开但还没选共享位置 → 直接回到“问共享位置”；已选择 → 首页。
import { sentences } from '../../../shared/text';
import type { Plan, TripCard, TripRequest } from '../../../shared/types';
import type { PlayOutcome, SpeechItem } from '../common/audio';
import type { SpeechLang } from '../common/browserSpeech';

/** 视图规则用到的那部分演示状态（DemoState 满足这个结构） */
export interface ElderSource {
  tripCard?: TripCard;
  request?: Partial<Pick<TripRequest, 'childTitle' | 'packageType' | 'elders' | 'destination'>>;
  plan?: Pick<Plan, 'destination'>;
}

export const OPENING_STAGES = ['message', 'overview', 'consent'] as const;
/** 打开流程的步骤：message 子女留言，overview 行程概要，consent 问是否共享位置 */
export type OpeningStage = (typeof OPENING_STAGES)[number];

/** 本机的界面状态（不在演示状态里） */
export interface ElderLocal {
  /** 本机正在进行的打开流程：属于哪张行程卡（cardKeyOf）、进行到哪一步 */
  opening?: { cardKey: string; stage: OpeningStage };
}

export type ElderView =
  | { kind: 'loading' }
  | { kind: 'waiting' }
  | { kind: 'received' }
  | { kind: 'opening'; stage: OpeningStage }
  | { kind: 'home' };

/** 区分不同的行程卡（一键重置后重新送出的是另一张），本机的打开流程只对同一张卡有效 */
export function cardKeyOf(card: Pick<TripCard, 'orderId' | 'deliveredAt'>): string {
  return `${card.orderId}@${card.deliveredAt ?? ''}`;
}

/** 有可以播放的留言：语音留言要有录音，文字留言要有文字 */
export function hasMessage(card: Pick<TripCard, 'message'>): boolean {
  const m = card.message;
  if (!m) return false;
  return m.kind === 'voice' ? Boolean(m.audioUrl) : Boolean(m.text?.trim());
}

/**
 * 长辈端此刻显示哪个页面。
 * @param state 演示状态；还没拿到快照时为 undefined
 * @param local 本机的打开流程
 */
export function elderViewOf(state: ElderSource | undefined, local: ElderLocal = {}): ElderView {
  if (!state) return { kind: 'loading' };
  const card = state.tripCard;
  if (!card || !card.delivered) return { kind: 'waiting' };
  const mine = local.opening && local.opening.cardKey === cardKeyOf(card) ? local.opening.stage : undefined;
  // 留言为空（不应出现）时直接播概要
  const stage = mine === 'message' && !hasMessage(card) ? 'overview' : mine;
  if (stage === 'message' || stage === 'overview') return { kind: 'opening', stage };
  // 已打开（包括刷新页面、在别处打开），或本机已播完概要：还没选共享位置就问，选过了进首页
  if (card.opened || stage === 'consent') {
    return card.locationConsent === undefined ? { kind: 'opening', stage: 'consent' } : { kind: 'home' };
  }
  return { kind: 'received' };
}

/** 点“打开”后的第一步：有留言先播留言，没有直接播概要 */
export function firstOpeningStage(card: Pick<TripCard, 'message'>): OpeningStage {
  return hasMessage(card) ? 'message' : 'overview';
}

/** 下一步；问共享位置之后没有下一步（选择后由状态进入首页） */
export function nextOpeningStage(stage: OpeningStage): OpeningStage | undefined {
  const i = OPENING_STAGES.indexOf(stage);
  return OPENING_STAGES[i + 1];
}

/** 子女的称呼，如 女儿；没有时为 孩子 */
export function childTitleOf(state: ElderSource): string {
  return state.request?.childTitle?.trim() || '孩子';
}

/** 目的地城市：方案的目的地，没有时用出行信息里填的 */
export function destinationOf(state: ElderSource): string | undefined {
  return state.plan?.destination?.trim() || state.request?.destination?.trim() || undefined;
}

/** 主联系人（接收行程卡的长辈） */
function primaryElder(state: ElderSource) {
  const elders = state.request?.elders ?? [];
  const id = state.tripCard?.primaryElderId;
  return elders.find((e) => e.id === id) ?? elders.find((e) => e.isPrimary) ?? elders[0];
}

/** 播报用的语言：长辈讲普通话时用普通话，其余（粤语等）用粤语 */
export function speechLangOf(state: ElderSource): SpeechLang {
  const d = primaryElder(state)?.dialect?.trim().toLowerCase() ?? '';
  return d === 'cmn' || d.includes('普通话') || d.includes('mandarin') ? 'cmn' : 'yue';
}

/** 收到行程卡时的整屏大字，如 女儿给您送来一趟北京之旅 */
export function receivedTitle(state: ElderSource): string {
  const child = childTitleOf(state);
  const city = destinationOf(state);
  if (!city) return `${child}给您送来一份行程`;
  return state.request?.packageType === 'visit' ? `${child}给您安排好了去${city}的行程` : `${child}给您送来一趟${city}之旅`;
}

/** 打开流程中的一段：大字（与语音对应）和要播的语音 */
export interface OpeningSegment {
  stage: OpeningStage;
  /** 大字上方的小标题，如 女儿对您说 */
  heading?: string;
  /** 大字，与语音对应 */
  lines: string[];
  /** 要播的语音：url 为服务端合成或上传的音频，没有或播放失败时浏览器朗读 text */
  speech: SpeechItem;
}

/** 语音队列里的标识，界面据此判断“正在播的是不是这一段” */
export const openingSpeechKey = (stage: OpeningStage): string => `elder-opening:${stage}`;

/** 问是否共享位置：大字（普通话）和朗读（长辈的方言） */
export function consentTexts(child: string, lang: SpeechLang): { lines: string[]; speak: string } {
  return {
    lines: [`要不要和${child}共享位置？`, `同意后，${child}能知道您走到哪一步了`],
    speak:
      lang === 'yue'
        ? `要唔要同${child}共享位置？同意嘅话，${child}就知道你行到边一步。`
        : `要不要和${child}共享位置？同意后，${child}就能知道您走到哪一步了。`,
  };
}

/**
 * 打开流程某一步要显示和播放的内容；没有可播的（如没有留言）时为 undefined。
 * - 文字留言：播服务端合成的方言朗读（message.audioUrl），没有时浏览器朗读方言文字（dialectText），再没有时朗读原文；
 * - 语音留言：播上传的录音；
 * - 行程概要：播 overview.audioUrl，没有时浏览器朗读方言文字（方言改写完成前与普通话相同）；
 * - 共享位置：没有预合成的语音，浏览器用长辈的方言朗读。
 */
export function openingSegment(state: ElderSource, stage: OpeningStage): OpeningSegment | undefined {
  const card = state.tripCard;
  if (!card) return undefined;
  const child = childTitleOf(state);
  const lang = speechLangOf(state);
  const key = openingSpeechKey(stage);
  switch (stage) {
    case 'message': {
      const m = card.message;
      if (!m || !hasMessage(card)) return undefined;
      if (m.kind === 'voice') {
        return { stage, heading: `${child}的语音留言`, lines: [`请听${child}对您说的话`], speech: { url: m.audioUrl!, key } };
      }
      const text = m.dialectText?.trim() || m.text!.trim();
      return {
        stage,
        heading: `${child}对您说`,
        lines: [text],
        speech: { ...(m.audioUrl ? { url: m.audioUrl } : {}), text, lang, key },
      };
    }
    case 'overview': {
      const o = card.overview;
      const text = o.dialect?.trim() || o.mandarin.trim();
      return {
        stage,
        heading: '这趟行程',
        lines: sentences(text),
        speech: { ...(o.audioUrl ? { url: o.audioUrl } : {}), text, lang, key },
      };
    }
    case 'consent': {
      const t = consentTexts(child, lang);
      return { stage, lines: t.lines, speech: { text: t.speak, lang, key } };
    }
  }
}

/** 留言、概要播完后停一会儿再进入下一步（毫秒） */
export const ADVANCE_PAUSE_MS = 800;
/** 播不出来（没有声音可用）时按字数留出阅读时间：每字 250 毫秒，2.5～12 秒 */
export const READ_MS_PER_CHAR = 250;
export const READ_MIN_MS = 2500;
export const READ_MAX_MS = 12_000;

/**
 * 一段播完后多久进入下一步：播完停 0.8 秒；播不出来时按字数留出阅读时间；
 * 被打断（stopped，如点了“再听一遍”）时不自动进入下一步，返回 undefined。
 */
export function advanceDelayMs(outcome: PlayOutcome, text = ''): number | undefined {
  if (outcome === 'stopped') return undefined;
  if (outcome === 'done') return ADVANCE_PAUSE_MS;
  const chars = [...text.replace(/\s+/g, '')].length;
  return Math.min(READ_MAX_MS, Math.max(READ_MIN_MS, chars * READ_MS_PER_CHAR));
}

/** 打开流程中一步的“进入下一步”调度：自动前进（播完 / 阅读时间到）和点“跳过”共用，一步最多前进一次 */
export interface StageAdvance {
  /** 一次播放结束：按结果（advanceDelayMs）安排进入下一步；stopped 不安排 */
  played(outcome: PlayOutcome, text: string): void;
  /** 重新开始播这一段（再听一遍）：取消已安排的前进 */
  restart(): void;
  /** 点了“跳过”：不等阅读时间，立即进入下一步 */
  skip(): void;
  /** 离开这一步：之后什么都不做 */
  dispose(): void;
}

export interface AdvanceTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: AdvanceTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * 跳过时调用方先停掉语音（stopAudio），那次播放随后以 stopped 结束，不会再安排前进；
 * 即使结束结果和跳过同时到达，onAdvance 也只调用一次，不会连跳两步。
 */
export function stageAdvance(onAdvance: () => void, timers: AdvanceTimers = realTimers): StageAdvance {
  let advanced = false;
  let disposed = false;
  let handle: unknown;
  const cancel = () => {
    if (handle !== undefined) timers.clear(handle);
    handle = undefined;
  };
  const fire = () => {
    if (advanced || disposed) return;
    advanced = true;
    cancel();
    onAdvance();
  };
  return {
    played(outcome, text) {
      if (advanced || disposed) return;
      const delay = advanceDelayMs(outcome, text);
      if (delay === undefined) return;
      cancel();
      handle = timers.set(fire, delay);
    },
    restart: cancel,
    skip: fire,
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
