// 长辈端首页的显示规则（任务 10.2；需求 11.1～11.5、14.1、14.4、17.1、17.4、18.4、26.4、26.10）：纯函数，便于单测。
// - homeCardOf：现在卡片（shared/now-card.ts 的 selectNowCard），游玩日已到达当前景点时改为到达后的说明（需求 17.4）。
// - keyInfoOf：卡片上显示哪几项关键信息（按卡片类型挑最要紧的几项，与大字重复的不再显示），保证一屏放得下。
// - confirmActionOf：卡片下方要不要一个确认按钮，以及按钮文字：
//     乘车日、未共享位置 → “我到了”（推进陪行步骤）；
//     本段完成后（去程）→ 没会合时“我见到{接站人}了”，会合后没入住时“到酒店了”；
//     游玩日 → 未共享位置且还没到当前景点时“我到了”；午休、回酒店或当天安排都结束、人不在酒店时“回到酒店了”。
// - cardSpeechOf、cardSpeechKey：自动播报的内容和标识。标识由“哪张行程卡、哪一步或哪一项、要说的普通话”组成，
//   内容变化时标识才变；方言改写稍后完成不算变化，不会重复播报。
import { selectNowCard, type NowCard, type NowCardInfo, type NowCardKind } from '../../../../shared/now-card';
import { joinSentences, sentences, stripPeriod, zh } from '../../../../shared/text';
import { compareIso } from '../../../../shared/time';
import type { DayCard, DayProgress, Plan, Slot, TripCard, TripRequest } from '../../../../shared/types';
import type { SpeechItem } from '../../common/audio';
import type { SpeechLang } from '../../common/browserSpeech';
import { cardKeyOf } from '../view';

/** 首页规则用到的那部分演示状态（DemoState 满足这个结构） */
export interface HomeSource {
  tripCard?: TripCard;
  plan?: Plan;
  request?: TripRequest;
}

/** 首页现在卡片的语音标识前缀（播放队列里据此认出“这是首页卡片的播报”） */
export const HOME_SPEECH_PREFIX = 'elder-home:';
/** 全部行程里每天的语音标识前缀 */
export const DAY_SPEECH_PREFIX = 'elder-home-day:';

export interface HomeCard extends NowCard {
  /** 游玩日：已到达当前这个景点（位置事件或长辈点“我到了”），卡片显示到达后的说明 */
  arrived?: boolean;
}

/** 某一天的进度 */
export function dayProgressOf(card: Pick<TripCard, 'dayProgress'>, date: string | undefined): DayProgress | undefined {
  return date ? card.dayProgress?.find((p) => p.date === date) : undefined;
}

/** 卡片对应的游玩日安排（游玩日且有当前或下一项时） */
export function slotOf(card: Pick<TripCard, 'days'> | undefined, now: Pick<NowCard, 'kind' | 'date' | 'slotIndex'>): Slot | undefined {
  if (!card || now.kind !== 'tour' || now.slotIndex === undefined) return undefined;
  return card.days.find((d) => d.date === now.date)?.slots[now.slotIndex];
}

/** 这个景点当天是否已经到达（与 server/elder/progress.ts 的 attractionArrived 相同的判断） */
export function attractionArrived(progress: DayProgress | undefined, slot: Slot): boolean {
  const name = slot.attractionName ?? slot.text;
  return progress?.attractions.some((a) => (slot.attractionId ? a.attractionId === slot.attractionId : a.name === name)) ?? false;
}

/** 已经回到酒店：报过“回到酒店了”，且之后没有再到过景点 */
export function atHotel(progress: DayProgress | undefined): boolean {
  if (!progress?.backHotelAt) return false;
  const back = progress.backHotelAt;
  return progress.attractions.every((a) => compareIso(a.at, back) <= 0);
}

const nonEmpty = (s: string | undefined): s is string => typeof s === 'string' && s.trim() !== '';

/** 到达景点后要说的话：入园方式、入口、代步设施和建议的游览时间（需求 17.4） */
export function arrivalSpeech(slot: Slot): string {
  const name = slot.attractionName ?? slot.text;
  const aids = slot.aids && slot.aids.length > 0 ? slot.aids.join('、') : undefined;
  return joinSentences([
    zh`到${name}了`,
    slot.entryMethod,
    slot.entrance,
    aids && zh`可以坐${aids}`,
    slot.end && zh`建议玩到${slot.end}`,
    '累了就找地方坐下歇一歇',
  ]);
}

/**
 * 首页的现在卡片：selectNowCard 的结果；游玩日已到达当前景点时，标题改为“到{景点}了”，
 * 大字为入园方式和入口，播报到达后的说明（需求 17.4）。
 */
export function homeCardOf(state: HomeSource, nowIso: string): HomeCard {
  const card = selectNowCard(state, nowIso);
  const tripCard = state.tripCard;
  const slot = slotOf(tripCard, card);
  if (!tripCard || !slot || slot.kind !== 'attraction') return card;
  if (!attractionArrived(dayProgressOf(tripCard, card.date), slot)) return card;
  const name = slot.attractionName ?? slot.text;
  const lines = [slot.entryMethod, slot.entrance].filter(nonEmpty);
  const keyInfo: NowCardInfo[] = [{ label: '时间', value: slot.end ? `${slot.start}～${slot.end}` : slot.start }];
  if (slot.aids && slot.aids.length > 0) keyInfo.push({ label: '代步', value: slot.aids.join('、') });
  const { speakDialect: _dialect, ...rest } = card;
  return {
    ...rest,
    arrived: true,
    title: zh`到${name}了`,
    lines: lines.length > 0 ? lines.slice(0, 2) : ['慢慢逛，累了就歇一歇'],
    keyInfo,
    speakMandarin: arrivalSpeech(slot),
  };
}

// ---------------------------------------------------------------------------
// 关键信息
// ---------------------------------------------------------------------------

/** 各类卡片按先后挑选的关键信息（“检票口：看大屏”“地址”等不显示；地点已在标题里） */
const KEY_INFO_ORDER: Readonly<Record<NowCardKind, readonly string[]>> = {
  travel: ['出门时间', '预计到达', '车次', '航班', '出发时间', '座位', '接站人'],
  countdown: ['出发日期', '出门时间', '车次', '航班', '出发时间'],
  afterTravel: ['接站人', '电话', '车牌', '酒店'],
  tour: ['时间', '入园方式', '怎么去', '代步', '入口'],
  free: [],
  ended: [],
  waiting: [],
};

/** 各类卡片最多显示几项（一屏放得下：乘车日按需求 11.2 显示 4 项） */
const KEY_INFO_MAX: Readonly<Record<NowCardKind, number>> = {
  travel: 4,
  countdown: 4,
  afterTravel: 3,
  tour: 3,
  free: 0,
  ended: 0,
  waiting: 0,
};

/** 这几项的内容已经写在大字里时不再重复显示 */
const DEDUPE_LABELS = new Set(['时间', '入园方式', '怎么去', '入口', '车牌', '酒店']);

/**
 * 卡片上显示的关键信息：按卡片类型挑最要紧的几项；有晚点提示时少显示一项（一屏放得下）。
 */
export function keyInfoOf(card: Pick<NowCard, 'kind' | 'keyInfo' | 'lines' | 'notice'>): NowCardInfo[] {
  const order = KEY_INFO_ORDER[card.kind];
  const max = Math.max(0, KEY_INFO_MAX[card.kind] - (card.notice ? 1 : 0));
  const shown = card.keyInfo.filter(
    (i) => i.value.trim() !== '' && !(DEDUPE_LABELS.has(i.label) && card.lines.some((l) => l.includes(i.value))),
  );
  return (
    shown
      .filter((i) => order.includes(i.label))
      .sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label))
      .slice(0, max)
      // “09:00～11:30”用窄的连接号，32px 大字一行放得下
      .map((i) => (i.label === '时间' ? { ...i, value: i.value.replace(/\s*～\s*/g, '–') } : i))
  );
}

// ---------------------------------------------------------------------------
// 一屏放下（需求 26.5）：按 home.css 的字号、间距估算卡片高度，按重要程度逐项放入，放不下的跳过：
// 第 1 行大字 → 前 3 项关键信息 → 第 2 行大字（多为小贴士，语音里仍会讲）→ 其余关键信息。
// ---------------------------------------------------------------------------

/** 设计基准：电脑上的手机画框 375×812（global.css 的 --frame-w、--frame-h） */
export const BASE_SCREEN = { width: 375, height: 812 } as const;

/** 与 home.css 对应的尺寸（像素） */
const CSS = {
  /** 页面留白 32 + 卡片留白 36；卡片无边框。 */
  cardInset: 68,
  lineFont: 26,
  lineHeight: 26 * 1.4,
  titleFont: 32,
  titleHeight: 32 * 1.3,
  /** “全部行程”小入口的宽度 + 间距 */
  daysButton: 72 + 12,
  headMin: 72,
  infoFont: 32,
  infoHeight: 32 * 1.3,
  infoGap: 6,
  /** 关键信息名称每个字的宽度（名称列宽 = 本卡最长的名称）和名称与内容的间距 */
  infoLabelChar: 24,
  infoLabelGap: 12,
  noticeFont: 24,
  noticeHeight: 24 * 1.4,
  /** 晚点提示的边框、留白和图标 */
  noticeInsetX: 24 + 32,
  noticeInsetY: 20,
  blockGap: 16,
  /** 页面留白、品牌页眉及间隔、卡片留白、播报按钮及间隔。矮屏实际尺寸更小，保守估算。 */
  fixed: 32 + 40 + 12 + 40 + 64 + 4 + 16,
  pageGap: 12,
  confirm: 76,
  talkHigh: 80,
  talkLow: 64,
  row: 72,
  /** 估算误差的余量 */
  safety: 12,
} as const;

/** 一段文字的大致宽度（以字号为单位）：汉字和全角标点 1，数字字母约 0.6，空格 0.3 */
export function textEm(text: string): number {
  let em = 0;
  for (const ch of text) {
    if (ch === ' ') em += 0.3;
    else if (/[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f“”‘’]/.test(ch)) em += 1;
    else em += 0.6;
  }
  return em;
}

/** 在每行能放 perLine 个字宽时，文字要占几行 */
export function wrappedLines(text: string, perLine: number): number {
  if (text.trim() === '') return 0;
  return Math.max(1, Math.ceil(textEm(text) / Math.max(1, perLine)));
}

export interface FitInput {
  title: string;
  lines: string[];
  keyInfo: NowCardInfo[];
  notice?: string;
}

/** 估算卡片中间部分（大字、晚点提示、关键信息）的高度和可用高度 */
function cardSpace(screen: { width: number; height: number }, withConfirm: boolean, title: string, labels: readonly string[]) {
  const inner = screen.width - CSS.cardInset;
  const labelWidth = Math.max(0, ...labels.map((l) => [...l].length)) * CSS.infoLabelChar + CSS.infoLabelGap;
  const titleLines = wrappedLines(title, (inner - CSS.daysButton) / CSS.titleFont);
  const head = Math.max(CSS.headMin, 6 + titleLines * CSS.titleHeight);
  const short = screen.height <= 700;
  const hideExtras = screen.height <= 620;
  const row = short ? 64 : CSS.row;
  const talkHigh = short ? 64 : CSS.talkHigh;
  const confirm = short ? 64 : CSS.confirm;
  const buttons = withConfirm
    ? confirm + CSS.talkLow + row + CSS.pageGap * 3
    : talkHigh + row + CSS.pageGap * 2;
  const reassurance = withConfirm || hideExtras ? 0 : 56 + CSS.pageGap;
  const fixed = CSS.fixed - (hideExtras ? 40 + CSS.pageGap : 0) - (short ? 20 : 0);
  const budget = screen.height - buttons - fixed - head - reassurance - CSS.safety;
  const height = (x: Omit<FitInput, 'title'>): number => {
    let h = 0;
    const [focus, ...details] = x.keyInfo;
    for (const l of x.lines) {
      const shown = focus && /时间|时刻/.test(focus.label) ? l.replace(focus.value, '').trim() : l;
      h += CSS.blockGap + wrappedLines(shown, inner / CSS.lineFont) * CSS.lineHeight;
    }
    if (x.notice) {
      h += CSS.blockGap + CSS.noticeInsetY + wrappedLines(x.notice, (inner - CSS.noticeInsetX) / CSS.noticeFont) * CSS.noticeHeight;
    }
    if (focus) {
      // 首项独立以 64px 显示，长日期以 36px 显示；预留标签换行的空间。
      const focusFont = focus.value.length > 7 ? 36 : 64;
      const valueWidth = textEm(focus.value) * focusFont;
      const label = textEm(focus.label) * CSS.infoLabelChar;
      h += CSS.blockGap + wrappedLines(focus.value, inner / focusFont) * focusFont * 1.3;
      if (valueWidth + label + 12 > inner) h += 24 * 1.3 + 4;
    }
    if (details.length > 0) {
      h += CSS.blockGap + CSS.infoGap * (details.length - 1);
      for (const i of details) h += wrappedLines(i.value, (inner - labelWidth) / CSS.infoFont) * CSS.infoHeight;
    }
    return h;
  };
  return { budget, height };
}

/**
 * 让现在卡片在一屏内放下：放不下时依次去掉第 4 项及以后的关键信息、第 2 行大字、更多关键信息（至少留 1 项）。
 * @param screen 屏幕（画框）的宽高
 * @param withConfirm 卡片下方有确认按钮（这时“按住说话”矮一些）
 */
export function fitCard(input: FitInput, screen: { width: number; height: number } = BASE_SCREEN, withConfirm = false): FitInput {
  const { budget, height } = cardSpace(
    screen,
    withConfirm,
    input.title,
    input.keyInfo.map((i) => i.label),
  );
  const notice = input.notice ? { notice: input.notice } : {};
  // 按重要程度逐项放入，放不下的跳过：第 1 行、前 3 项关键信息、第 2 行、其余关键信息；第 1 行和第 1 项总会显示
  const [first, ...restLines] = input.lines;
  const infoIdx = input.keyInfo.map((_, i) => i);
  const order: { line?: number; info?: number }[] = [
    ...infoIdx.slice(0, 3).map((i) => ({ info: i })),
    ...restLines.map((_, i) => ({ line: i + 1 })),
    ...infoIdx.slice(3).map((i) => ({ info: i })),
  ];
  const lineSet = new Set<number>(first !== undefined ? [0] : []);
  const infoSet = new Set<number>();
  const pick = () => ({
    lines: input.lines.filter((_, i) => lineSet.has(i)),
    keyInfo: input.keyInfo.filter((_, i) => infoSet.has(i)),
  });
  for (const item of order) {
    const set = item.line !== undefined ? lineSet : infoSet;
    const i = (item.line ?? item.info)!;
    set.add(i);
    const required = item.info === 0;
    if (!required && height({ ...pick(), ...notice }) > budget) set.delete(i);
  }
  return { ...input, ...pick() };
}

/** 卡片里的晚点提示只显示一句（完整的话由整屏提醒播报）：安抚显示晚点和预计到达，推后接站显示接站人几点在哪等 */
export function noticeLineOf(card: Pick<NowCard, 'notice'>): string | undefined {
  const n = card.notice;
  if (!n) return undefined;
  const list = sentences(n.text);
  const line = n.kind === 'pickup' ? (list[1] ?? list[0]) : list[0];
  return line ? stripPeriod(line) : undefined;
}

// ---------------------------------------------------------------------------
// 确认按钮
// ---------------------------------------------------------------------------

/** POST /api/elder/action 的操作：arrived 统一的“我到了”，met 见到接站人，hotel 到酒店或回到酒店 */
export type HomeActionName = 'arrived' | 'met' | 'hotel';

export interface HomeAction {
  action: HomeActionName;
  /** 按钮上的字，如 我到了、我见到张师傅了、到酒店了、回到酒店了 */
  label: string;
}

const ARRIVED: HomeAction = { action: 'arrived', label: '我到了' };
const BACK_HOTEL: HomeAction = { action: 'hotel', label: '回到酒店了' };

/** 现在卡片下方的确认按钮；没有要确认的时为 undefined（见文件头的规则） */
export function confirmActionOf(state: HomeSource, card: HomeCard): HomeAction | undefined {
  const tripCard = state.tripCard;
  if (!tripCard || tripCard.tripEnded) return undefined;
  const manual = tripCard.locationConsent !== true;
  switch (card.kind) {
    case 'travel':
      return manual ? ARRIVED : undefined;
    case 'afterTravel': {
      const leg = card.legIndex !== undefined ? tripCard.legs[card.legIndex] : undefined;
      if (!leg || leg.direction !== 'outbound' || leg.endedAt) return undefined;
      const pickup = state.plan?.pickup;
      if (pickup && !leg.metAt) return { action: 'met', label: `我见到${pickup.name}了` };
      if (state.plan?.hotel && !leg.checkinAt) return { action: 'hotel', label: '到酒店了' };
      return undefined;
    }
    case 'tour': {
      const progress = dayProgressOf(tripCard, card.date);
      const slot = slotOf(tripCard, card);
      if (slot?.kind === 'attraction') return manual && !attractionArrived(progress, slot) ? ARRIVED : undefined;
      // 午休、回酒店，或当天的安排都结束了（没有当前项）
      if (!slot || slot.kind === 'rest' || slot.kind === 'hotel') return atHotel(progress) ? undefined : BACK_HOTEL;
      return undefined;
    }
    default:
      return undefined;
  }
}

/** 点了确认按钮之后的大字提示；undefined 表示不用提示（卡片自己会变，并自动播报） */
export function actionDoneText(action: HomeActionName, changed: boolean, childTitle: string): string | undefined {
  if (!changed) return ALREADY_TEXT;
  return action === 'arrived' ? undefined : `好的，已经告诉${childTitle}了`;
}

/** 重复确认或现在没有可确认的（接口 409、changed 为 false） */
export const ALREADY_TEXT = '已经记下了';
/** 其他失败（连不上、超时等），不显示技术信息 */
export const RETRY_TEXT = '没有成功，请再点一次';

// ---------------------------------------------------------------------------
// 播报
// ---------------------------------------------------------------------------

/** 自动播报的标识：哪张行程卡、卡片类型、哪一段哪一步或哪天哪一项、是否已到达景点、要说的普通话 */
export function cardSpeechKey(state: HomeSource, card: HomeCard): string {
  const owner = state.tripCard ? cardKeyOf(state.tripCard) : '';
  const where = [card.kind, card.legIndex ?? '', card.stepIndex ?? '', card.date ?? '', card.slotIndex ?? '', card.arrived ? 'arrived' : ''];
  return `${HOME_SPEECH_PREFIX}${owner}|${where.join('|')}|${card.speakMandarin}`;
}

/**
 * 现在卡片要播的话：乘车日的陪行步骤有预合成的方言语音（audioUrl）时播它；
 * 其余用浏览器朗读方言文字（行程卡方言改写完成前或没有方言文字时朗读普通话）。
 */
export function cardSpeechOf(state: HomeSource, card: HomeCard, lang: SpeechLang): SpeechItem & { key: string } {
  const step =
    card.kind === 'travel' && card.legIndex !== undefined && card.stepIndex !== undefined
      ? state.tripCard?.legs[card.legIndex]?.steps[card.stepIndex]
      : undefined;
  const text = card.speakDialect?.trim() || card.speakMandarin;
  return { ...(step?.audioUrl ? { url: step.audioUrl } : {}), text, lang, key: cardSpeechKey(state, card) };
}

// ---------------------------------------------------------------------------
// 全部行程
// ---------------------------------------------------------------------------

/** 每天卡片的大字：方言文字（与语音对应），没有时用普通话，按句分段 */
export function dayCardLines(day: DayCard): string[] {
  const text = day.dialect?.trim() || day.mandarin.trim();
  return sentences(text);
}

/** “听这一天”要播的话 */
export function dayCardSpeech(day: DayCard, lang: SpeechLang): SpeechItem & { key: string } {
  const text = day.dialect?.trim() || day.mandarin.trim();
  return { ...(day.audioUrl ? { url: day.audioUrl } : {}), text, lang, key: `${DAY_SPEECH_PREFIX}${day.date}` };
}

/** 打开全部行程时先显示哪一天：今天；行程开始前显示第一天，结束后显示最后一天 */
export function initialDayIndex(days: readonly Pick<DayCard, 'date'>[], today: string): number {
  if (days.length === 0) return 0;
  const i = days.findIndex((d) => d.date === today);
  if (i >= 0) return i;
  return today < days[0]!.date ? 0 : days.length - 1;
}
