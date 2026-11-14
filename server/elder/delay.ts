// 晚点和延误处理（需求 15.1～15.6；design.md 组件 12 看护面板、Property 11）。
// 事件模拟器或演示控制条产生 delay 事件（/api/demo/event）时，这里注册的事件处理函数在同一个 store.update 中同步执行，不调用模型：
// - 写 leg.delayMin（现在卡片据此显示新的预计到达时间），还没触发的到站提醒随新的到达时间后移；
// - 长辈端：tripCard.delayNotice 写入安抚的话（普通话原文，ready 为 false），由 startDelayNoticeSpeaker 在后台改写成方言并合成语音；
// - 看护面板：一条未处理的晚点通知（kind 'delay'），写明新的预计到达时间、接站是否要推后、当天后续安排是否受影响、建议，
//   以及需要子女确认的操作（actions）：推后接站；晚点不少于 60 分钟时再加改签方案和调整当天安排（模拟）。
//   同一段还没处理的晚点通知随分钟数原地更新，不叠加；已处理后分钟数又变了才追加一条新的（旧的一条去掉操作按钮）。
// 子女在看护面板确认（POST /api/care/delay-action，见 applyDelayAction）：
// - postponePickup：接站时间 = 原接站时间 + 晚点分钟数（Property 11），更新发给接站人的消息和行程卡“谁来接我们”的答案，
//   并在 pickupMessages 追加一条“更新：…”（模拟发送）；长辈端换成“{接站人}会在 HH:mm 在…等你们”（需求 15.5）。
// - rebook、adjustDay：只在晚点不少于 60 分钟时可用（模拟），确认后写时间线；不改动订单和金额。
// 长辈端没有任何改签或订单操作（需求 15.6）。
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import { joinSentences, monthDayText, zh } from '../../shared/text';
import {
  addMinutes,
  compareIso,
  dateOf,
  diffMinutes,
  fromEpochMs,
  isValidIso,
  isValidTime,
  timeOf,
  toEpochMs,
  toIso,
  type IsoStr,
} from '../../shared/time';
import type {
  DelayHandling,
  DelayNotice,
  DemoState,
  Leg,
  LegGuide,
  Mode,
  Notification,
  PickupMessage,
  Plan,
  Slot,
  TimelineEntry,
  TripCard,
} from '../../shared/types';
import type { Dataset } from '../dataset';
import { currentLegIndex, registerEventHandler, type EventHandlerContext } from '../demo/events';
import { appendTimeline } from '../demo/timeline';
import { HttpError } from '../http/router';
import type { StateStore } from '../state/store';
import { ARRIVING_LEAD_MIN } from '../tripcard/compile';
import { speakText, type SpeakDeps } from '../tripcard/dialect';
import { appendNotification, arrivalLegOf, childTitleOf, elderDialectOf, eldersTitleOf } from './progress';

/** 晚点通知的 kind */
export const DELAY_NOTIFICATION_KIND = 'delay';
/** 晚点不少于这么多分钟时，额外提供改签方案和调整当天安排（需求 15.4） */
export const LONG_DELAY_MIN = 60;
/** 晚点通知上需要子女确认的操作 */
export const DELAY_ACTIONS = ['postponePickup', 'rebook', 'adjustDay'] as const;
export type DelayAction = (typeof DELAY_ACTIONS)[number];
export const DELAY_ACTION_LABELS: Readonly<Record<DelayAction, string>> = {
  postponePickup: '推后接站',
  rebook: '改签方案（模拟）',
  adjustDay: '调整当天安排（模拟）',
};
/** 到站后出站所需的分钟数：高铁 15 分钟，飞机取行李出站 30 分钟 */
export const EXIT_MIN: Readonly<Record<Mode, number>> = { train: 15, flight: 30 };
/** 出站后到酒店或住处的车程估计（分钟）；返程到家用出行信息的 homeToStationMin，没有时也用它 */
export const TRANSFER_MIN = 45;
/** 改签：至少还有这么多分钟才出发的车次或航班才赶得上 */
export const REBOOK_MIN_LEAD_MIN = 30;

// ---------------------------------------------------------------------------
// 时间计算（纯函数，Property 11）
// ---------------------------------------------------------------------------

/** 新的预计到达时间 = 原到达时间 + 晚点分钟数 */
export function delayedArrival(arriveAt: IsoStr, delayMin: number): IsoStr {
  return addMinutes(arriveAt, delayMin);
}

/**
 * 推后接站后的接站时间 = 原接站时间 + 晚点分钟数。
 * meetAt 是现在的接站时间，其中已经推后了 shiftedMin 分钟（还没推后过时为 0），所以晚点分钟数再变时按原接站时间重算。
 */
export function postponedMeetAt(meetAt: IsoStr, shiftedMin: number, delayMin: number): IsoStr {
  return addMinutes(meetAt, delayMin - shiftedMin);
}

/** 是否需要额外提供改签和调整当天安排的方案（晚点不少于 60 分钟） */
export function isLongDelay(delayMin: number): boolean {
  return delayMin >= LONG_DELAY_MIN;
}

export interface DelayActionFlags {
  /** 有接站安排，且接站时间还没按这次的晚点分钟数调整 */
  pickupNeedsUpdate: boolean;
  /** 已确认改签方案 */
  rebooked?: boolean;
  /** 已确认调整当天安排 */
  dayAdjusted?: boolean;
}

/** 晚点通知上的操作：接站要调整时有推后接站；晚点不少于 60 分钟时有改签方案和调整当天安排（已确认的不再提供） */
export function delayActionsFor(delayMin: number, flags: DelayActionFlags): DelayAction[] {
  const out: DelayAction[] = [];
  if (flags.pickupNeedsUpdate) out.push('postponePickup');
  if (isLongDelay(delayMin)) {
    if (!flags.rebooked) out.push('rebook');
    if (!flags.dayAdjusted) out.push('adjustDay');
  }
  return out;
}

const FIVE_MIN_MS = 5 * 60_000;

/** 向上取整到 5 分钟（北京时间的偏移是 5 分钟的整数倍，按时间戳取整即可） */
export function roundUpTo5(iso: IsoStr): IsoStr {
  return fromEpochMs(Math.ceil(toEpochMs(iso) / FIVE_MIN_MS) * FIVE_MIN_MS);
}

// ---------------------------------------------------------------------------
// 影响分析
// ---------------------------------------------------------------------------

export interface DelayImpact {
  legId: string;
  delayMin: number;
  /** 原到达时间 */
  scheduledArriveAt: IsoStr;
  /** 新的预计到达时间 */
  arriveAt: IsoStr;
  /** 晚点不少于 60 分钟 */
  long: boolean;
  /** 去程有接站安排时 */
  pickup?: {
    name: string;
    meetPoint: string;
    /** 现在的接站时间 */
    meetAt: IsoStr;
    /** 按这次晚点推后后的接站时间 */
    newMeetAt: IsoStr;
    /** 新的到达时间晚于现在的接站时间：接站需要推后 */
    needsPostpone: boolean;
    /** 接站时间还没按这次的晚点分钟数调整（晚点变短时也需要调整） */
    needsUpdate: boolean;
  };
  /** 到站后的去处：去程到酒店（没有酒店时为住处），返程到家；at 为预计到达时间（出站 + 车程） */
  settle: { kind: 'hotel' | 'stay' | 'home'; name: string; at: IsoStr };
  /** 当天后续受影响的安排：原到达时间之后、预计到酒店或到家之前开始的时间段 */
  affectedSlots: Slot[];
  /** 晚点通知上的操作 */
  actions: DelayAction[];
}

/** 当天在 [from, until) 之间开始的安排 */
function slotsBetween(card: Pick<TripCard, 'days'>, from: IsoStr, until: IsoStr): Slot[] {
  const date = dateOf(from);
  const day = card.days.find((d) => d.date === date);
  return (day?.slots ?? []).filter((s) => {
    if (!isValidTime(s.start)) return false;
    const at = toIso(date, s.start);
    return compareIso(at, from) >= 0 && compareIso(at, until) < 0;
  });
}

/** 这段大交通的晚点影响（不修改状态） */
export function computeDelayImpact(state: Pick<DemoState, 'plan' | 'request' | 'tripCard'>, leg: LegGuide): DelayImpact {
  const delayMin = leg.delayMin;
  const scheduledArriveAt = leg.arriveAt;
  const arriveAt = delayedArrival(scheduledArriveAt, delayMin);
  const handling = leg.delayHandling;
  const card = state.tripCard;

  let pickup: DelayImpact['pickup'];
  const p = state.plan?.pickup;
  if (p && card && arrivalLegOf(card)?.legId === leg.legId && isValidIso(p.meetAt)) {
    const shifted = handling?.pickupShiftMin ?? 0;
    const newMeetAt = postponedMeetAt(p.meetAt, shifted, delayMin);
    pickup = {
      name: p.name,
      meetPoint: p.meetPoint,
      meetAt: p.meetAt,
      newMeetAt,
      needsPostpone: compareIso(arriveAt, p.meetAt) > 0,
      needsUpdate: shifted !== delayMin,
    };
  }

  const exit = EXIT_MIN[leg.mode];
  const hotel = state.plan?.hotel;
  const settle: DelayImpact['settle'] =
    leg.direction === 'return'
      ? { kind: 'home', name: '家', at: addMinutes(arriveAt, exit + (state.request?.homeToStationMin ?? TRANSFER_MIN)) }
      : hotel
        ? { kind: 'hotel', name: hotel.name, at: addMinutes(arriveAt, exit + TRANSFER_MIN) }
        : { kind: 'stay', name: '住处', at: addMinutes(arriveAt, exit + TRANSFER_MIN) };

  const affectedSlots = card ? slotsBetween(card, scheduledArriveAt, settle.at) : [];
  const actions = delayActionsFor(delayMin, {
    pickupNeedsUpdate: pickup?.needsUpdate ?? false,
    rebooked: handling?.rebookedAt !== undefined,
    dayAdjusted: handling?.dayAdjustedAt !== undefined,
  });
  return {
    legId: leg.legId,
    delayMin,
    scheduledArriveAt,
    arriveAt,
    long: isLongDelay(delayMin),
    ...(pickup ? { pickup } : {}),
    settle,
    affectedSlots,
    actions,
  };
}

// ---------------------------------------------------------------------------
// 文字
// ---------------------------------------------------------------------------

const delayWord = (leg: Pick<LegGuide, 'mode'>) => (leg.mode === 'flight' ? '航班延误' : '列车晚点');
const arriveWord = (leg: Pick<LegGuide, 'mode'>) => (leg.mode === 'flight' ? '落地' : '到');
const youOf = (state: Pick<DemoState, 'request'>) => ((state.request?.elders.length ?? 1) > 1 ? '你们' : '您');
/** 接站点去掉括号里的补充说明（给长辈听的话更短） */
const pointOf = (meetPoint: string) => meetPoint.replace(/（[^）]*）/g, '').trim() || meetPoint;

/** HH:mm；和参照时间不是同一天时带上日期，如 10月29日 00:30 */
function when(iso: IsoStr, ref: IsoStr): string {
  return dateOf(iso) === dateOf(ref) ? timeOf(iso) : `${monthDayText(dateOf(iso))} ${timeOf(iso)}`;
}

/** 长辈端的晚点安抚（需求 15.1） */
export function comfortText(state: Pick<DemoState, 'request'>, leg: LegGuide, impact: DelayImpact): string {
  const you = youOf(state);
  return joinSentences([
    zh`${delayWord(leg)}约${impact.delayMin}分钟，预计${when(impact.arriveAt, impact.scheduledArriveAt)}${arriveWord(leg)}${leg.toName}`,
    impact.pickup ? `坐着休息，不用着急，${impact.pickup.name}会等${you}` : `坐着休息，不用着急，已经告诉${childTitleOf(state)}了`,
  ]);
}

/** 推后接站后告诉长辈的话：接站人会在新的时间等候（需求 15.5） */
export function pickupWaitText(state: Pick<DemoState, 'request'>, name: string, meetAt: IsoStr, meetPoint: string, ref: IsoStr): string {
  return joinSentences([
    zh`已经跟${name}说好了`,
    zh`${name}会在${when(meetAt, ref)}，在${pointOf(meetPoint)}等${youOf(state)}`,
    '不用着急',
  ]);
}

function settleText(impact: DelayImpact): string {
  const t = when(impact.settle.at, impact.scheduledArriveAt);
  if (impact.settle.kind === 'home') return zh`预计${t}到家`;
  return zh`预计${t}到${impact.settle.name}`;
}

const slotText = (s: Slot) => zh`${s.start}${s.text}`;

/** 看护面板的晚点通知（需求 15.2、15.4） */
export function delayNotificationText(
  state: Pick<DemoState, 'request'>,
  leg: LegGuide,
  impact: DelayImpact,
  handling: Pick<DelayHandling, 'rebookPlan' | 'adjustDayPlan' | 'rebookedAt' | 'dayAdjustedAt'> = {},
): string {
  const ref = impact.scheduledArriveAt;
  const parts: string[] = [
    zh`${leg.productId}${delayWord(leg)}约${impact.delayMin}分钟，预计${when(impact.arriveAt, ref)}${arriveWord(leg)}${leg.toName}（原定${timeOf(ref)}）`,
    zh`已提醒${eldersTitleOf(state)}坐着休息，不用着急`,
  ];

  const p = impact.pickup;
  if (p) {
    if (p.needsPostpone) parts.push(zh`接站：${p.name}现在约的是${timeOf(p.meetAt)}，需要推后到${when(p.newMeetAt, ref)}`);
    else if (p.needsUpdate) parts.push(zh`接站：${p.name}现在约的是${timeOf(p.meetAt)}，可以改到${when(p.newMeetAt, ref)}`);
    else parts.push(zh`接站：已改到${when(p.meetAt, ref)}，${p.name}已收到更新`);
  } else if (leg.direction === 'outbound') {
    parts.push('接站：这次没有安排接站');
  }

  parts.push(
    impact.affectedSlots.length > 0
      ? zh`当天安排：${settleText(impact)}，${impact.affectedSlots.map(slotText).join('、')}会受影响`
      : zh`当天安排：${settleText(impact)}，后面的安排不受影响`,
  );

  const postpone = impact.actions.includes('postponePickup');
  const more = impact.actions.includes('rebook') || impact.actions.includes('adjustDay');
  if (postpone && more) {
    parts.push(zh`建议：先一键推后接站，新时间会同步给${p?.name}；晚点 1 小时以上，也可以看看下面的改签方案或调整当天安排`);
  } else if (postpone) {
    parts.push(zh`建议：一键推后接站，新时间会同步给${p?.name}`);
  } else if (more) {
    parts.push('建议：晚点 1 小时以上，可以看看下面的改签方案或调整当天安排');
  } else {
    parts.push('建议：不用操作，到站后按新的时间安排');
  }
  if (impact.actions.includes('rebook') && handling.rebookPlan) parts.push(`改签方案（模拟）：${handling.rebookPlan}`);
  if (impact.actions.includes('adjustDay') && handling.adjustDayPlan) parts.push(`调整当天安排（模拟）：${handling.adjustDayPlan}`);
  return joinSentences(parts);
}

/** 发给接站人的更新消息（模拟发送） */
export function pickupUpdateText(leg: LegGuide, impact: DelayImpact, name: string, meetAt: IsoStr, meetPoint: string): string {
  const ref = impact.scheduledArriveAt;
  const exit = leg.mode === 'flight' ? zh`取行李出站大约还要${EXIT_MIN.flight}分钟` : zh`出站大约还要${EXIT_MIN.train}分钟`;
  return joinSentences([
    zh`更新：${name}您好，${leg.productId}${delayWord(leg)}约${impact.delayMin}分钟，预计${when(impact.arriveAt, ref)}${arriveWord(leg)}${leg.toName}，${exit}`,
    zh`接站时间改到${when(meetAt, ref)}，接站点不变：${meetPoint}`,
    '辛苦您多等一会儿',
  ]);
}

/** 接站消息里的“预计 HH:mm”换成新的接站时间；找不到时原样返回 */
export function replaceMeetTime(text: string, oldMeetAt: IsoStr, newMeetAt: IsoStr): string {
  const from = `预计 ${timeOf(oldMeetAt)}`;
  return text.includes(from) ? text.split(from).join(`预计 ${timeOf(newMeetAt)}`) : text;
}

/** 文字里独立的时刻 from（HH:mm，前后不是数字）都换成 to */
export function replaceClockTime(text: string, from: string, to: string): string {
  if (from === to) return text;
  return text.replace(new RegExp(`(?<![\\d:])${from}(?![\\d:])`, 'g'), to);
}

/**
 * 行程卡里“谁来接我们”（answerKey 为 pickup）的预生成答案换成新的接站时间。
 * 普通话和方言都换（方言改写保留了原文的时刻，见 tripcard/dialect.ts 的 keepsKeyInfo）；
 * 预合成的语音作废，长辈点这个问题时现场合成一次（见 qa.ts）。
 */
export function updatePickupFaq(card: Pick<TripCard, 'faq'>, oldMeetAt: IsoStr, newMeetAt: IsoStr): void {
  const from = timeOf(oldMeetAt);
  const to = timeOf(newMeetAt);
  if (from === to) return;
  for (const f of card.faq) {
    if (f.answerKey !== 'pickup') continue;
    const mandarin = replaceClockTime(f.answerMandarin, from, to);
    if (mandarin === f.answerMandarin) continue;
    f.answerMandarin = mandarin;
    f.answerDialect = replaceClockTime(f.answerDialect, from, to);
    delete f.audioUrl;
  }
}

// ---------------------------------------------------------------------------
// 改签和调整当天安排（模拟）
// ---------------------------------------------------------------------------

export interface RebookOption {
  productId: string;
  departAt: IsoStr;
  arriveAt: IsoStr;
}

/**
 * 改签方案：同线路、同一天、至少 30 分钟后才出发、比晚点后的到达时间更早到的车次或航班，取最早到的。
 * 没有数据集、方案里没有这段或没有合适的班次时为 undefined。
 */
export function findRebookOption(
  dataset: Pick<Dataset, 'searchTrains' | 'searchFlights'> | undefined,
  planLeg: Pick<Leg, 'mode' | 'fromId' | 'toId'> | undefined,
  leg: LegGuide,
  newArriveAt: IsoStr,
  now: IsoStr,
): RebookOption | undefined {
  if (!dataset || !planLeg) return undefined;
  const query = { from: planLeg.fromId, to: planLeg.toId, date: dateOf(leg.departAt) };
  let options: { id: string; departAt: string; arriveAt: string }[];
  try {
    options = planLeg.mode === 'flight' ? dataset.searchFlights(query) : dataset.searchTrains(query);
  } catch {
    return undefined;
  }
  const earliest = addMinutes(now, REBOOK_MIN_LEAD_MIN);
  const best = options
    .filter((o) => o.id !== leg.productId && compareIso(o.departAt, earliest) >= 0 && compareIso(o.arriveAt, newArriveAt) < 0)
    .sort((a, b) => compareIso(a.arriveAt, b.arriveAt))[0];
  return best ? { productId: best.id, departAt: best.departAt, arriveAt: best.arriveAt } : undefined;
}

/** 改签方案的文字（模拟） */
export function rebookPlanText(state: Pick<DemoState, 'request'>, leg: LegGuide, newArriveAt: IsoStr, option?: RebookOption): string {
  if (option) {
    const saved = Math.round(diffMinutes(newArriveAt, option.arriveAt));
    return zh`改乘${option.productId}，${timeOf(option.departAt)}从${leg.fromName}出发，预计${timeOf(option.arriveAt)}${arriveWord(leg)}${leg.toName}，比现在早约${saved}分钟；改签手续由客服办理，${eldersTitleOf(state)}不用操作`;
  }
  const what = leg.mode === 'flight' ? '航班' : '车次';
  const then = leg.direction === 'outbound' ? '到站后按新的时间接站' : '到站后按新的时间回家';
  return zh`今天没有能更早${arriveWord(leg)}${leg.toName}的${what}，建议不改签，继续坐${leg.productId}，${then}`;
}

/** 调整后的开始时间：预计到酒店或到家的时间取整到 5 分钟；跨到第二天时为 undefined（当天的安排取消） */
function adjustedStart(impact: DelayImpact): string | undefined {
  const at = roundUpTo5(impact.settle.at);
  return dateOf(at) === dateOf(impact.scheduledArriveAt) ? timeOf(at) : undefined;
}

/** 调整当天安排的方案（模拟）：受影响的安排推后到到酒店之后（跨天时取消），吃药照常 */
export function adjustDayPlanText(state: Pick<DemoState, 'plan'>, leg: LegGuide, impact: DelayImpact): string {
  const parts = [settleText(impact)];
  const start = adjustedStart(impact);
  for (const s of impact.affectedSlots) {
    if (s.kind === 'medicine') parts.push(zh`${slotText(s)}照常吃`);
    else parts.push(start ? zh`${slotText(s)}推后到${start}` : zh`${slotText(s)}取消`);
  }
  if (leg.direction === 'return') parts.push('家里的安排相应推后');
  else parts.push(state.plan?.hotel ? '晚饭改在酒店附近简单吃，早点休息' : '晚饭在住处附近简单吃，早点休息');
  return parts.join('，');
}

/** 执行调整当天安排：受影响的安排（吃药除外）推后到预计到酒店或到家之后，跨天时标注取消 */
function applyDayAdjustment(impact: DelayImpact): void {
  const start = adjustedStart(impact);
  const date = dateOf(impact.scheduledArriveAt);
  for (const s of impact.affectedSlots) {
    if (s.kind === 'medicine') continue;
    if (!start) {
      s.text = `${s.text}（因晚点取消）`;
      continue;
    }
    const shift = diffMinutes(toIso(date, start), toIso(date, s.start));
    s.start = start;
    if (s.end && isValidTime(s.end)) {
      const end = addMinutes(toIso(date, s.end), shift);
      if (dateOf(end) === date) s.end = timeOf(end);
      else delete s.end;
    }
  }
}

// ---------------------------------------------------------------------------
// 晚点事件
// ---------------------------------------------------------------------------

/** 方案中对应的那段大交通（车站编号等） */
function planLegOf(state: Pick<DemoState, 'plan'>, leg: LegGuide): Leg | undefined {
  return state.plan?.legs.find((l) => l.id === leg.legId);
}

/** 还没触发的到站提醒随新的到达时间后移（提醒编号见 tripcard/compile.ts：rem-arriving-{legId}） */
function shiftArrivingReminder(card: TripCard, leg: LegGuide): void {
  const r = card.reminders.find((x) => x.id === `rem-arriving-${leg.legId}`);
  if (!r || r.status !== 'scheduled') return;
  r.triggerAt = addMinutes(leg.arriveAt, leg.delayMin - ARRIVING_LEAD_MIN[leg.mode]);
}

/** 写长辈端的晚点提示（替换之前的一条） */
function writeDelayNotice(
  draft: DemoState,
  leg: LegGuide,
  kind: DelayNotice['kind'],
  mandarin: string,
  at: IsoStr,
  impact: DelayImpact,
  meetAt?: IsoStr,
): DelayNotice {
  const notice: DelayNotice = {
    id: `delay-${kind}-${leg.legId}-${leg.delayMin}-${draft.version + 1}`,
    kind,
    legId: leg.legId,
    at,
    delayMin: leg.delayMin,
    arriveAt: impact.arriveAt,
    ...(meetAt ? { meetAt } : {}),
    mandarin,
    dialect: mandarin,
    ready: false,
  };
  draft.tripCard!.delayNotice = notice;
  return notice;
}

function setActions(n: Notification, actions: readonly string[]): void {
  if (actions.length > 0) n.actions = [...actions];
  else delete n.actions;
}

/** 看护面板的晚点通知：还没处理的原地更新；已处理过且分钟数没变时不再通知；否则追加一条新的 */
function upsertDelayNotification(
  draft: DemoState,
  leg: LegGuide,
  handling: DelayHandling,
  impact: DelayImpact,
  at: IsoStr,
  minutesChanged: boolean,
): Notification {
  const text = delayNotificationText(draft, leg, impact, handling);
  const existing = handling.notificationId ? draft.notifications.find((n) => n.id === handling.notificationId) : undefined;
  if (existing && !existing.handled) {
    existing.text = text;
    existing.at = at;
    setActions(existing, impact.actions);
    return existing;
  }
  if (existing && !minutesChanged) return existing;
  // 旧的一条已经过时，去掉上面的操作按钮
  if (existing) delete existing.actions;
  const n = appendNotification(draft, {
    kind: DELAY_NOTIFICATION_KIND,
    text,
    at,
    ...(impact.actions.length > 0 ? { actions: [...impact.actions] } : {}),
  });
  handling.notificationId = n.id;
  return n;
}

export interface DelayEventResult {
  legIndex: number;
  impact: DelayImpact;
  notification: Notification;
  delayNotice?: DelayNotice;
}

/**
 * 晚点事件的处理（在 store.update 的修改函数中、applyEvent 写完时间线后调用）。
 * 没有行程卡或行程卡没有大交通时不处理，返回 undefined。dataset 用于找改签的班次，没有时只给模拟文字。
 */
export function handleDelayEvent(
  draft: DemoState,
  ctx: Pick<EventHandlerContext<'delay'>, 'event' | 'at'>,
  dataset?: Pick<Dataset, 'searchTrains' | 'searchFlights'>,
): DelayEventResult | undefined {
  const card = draft.tripCard;
  if (!card) return undefined;
  const legIndex = ctx.event.legIndex ?? currentLegIndex(card);
  const leg = card.legs[legIndex];
  if (!leg) return undefined;

  const minutesChanged = leg.delayMin !== ctx.event.minutes;
  leg.delayMin = ctx.event.minutes;
  shiftArrivingReminder(card, leg);
  const handling: DelayHandling = (leg.delayHandling ??= { notificationId: '', pickupShiftMin: 0 });
  const impact = computeDelayImpact(draft, leg);

  // 晚点不少于 60 分钟：改签方案和调整当天安排（已确认的保留原样）
  if (!handling.rebookedAt) {
    if (impact.long) {
      const option = findRebookOption(dataset, planLegOf(draft, leg), leg, impact.arriveAt, ctx.at);
      handling.rebookPlan = rebookPlanText(draft, leg, impact.arriveAt, option);
    } else delete handling.rebookPlan;
  }
  if (!handling.dayAdjustedAt) {
    if (impact.long) handling.adjustDayPlan = adjustDayPlanText(draft, leg, impact);
    else delete handling.adjustDayPlan;
  }

  // 长辈端：分钟数变了或还没有这段的提示时，换成新的安抚
  let delayNotice: DelayNotice | undefined;
  if (minutesChanged || card.delayNotice?.legId !== leg.legId) {
    delayNotice = writeDelayNotice(draft, leg, 'comfort', comfortText(draft, leg, impact), ctx.at, impact);
  }

  const notification = upsertDelayNotification(draft, leg, handling, impact, ctx.at, minutesChanged);
  return { legIndex, impact, notification, ...(delayNotice ? { delayNotice } : {}) };
}

let unregister: (() => void) | undefined;
let datasetRef: Pick<Dataset, 'searchTrains' | 'searchFlights'> | undefined;

/**
 * 注册晚点事件的处理函数。处理函数是进程级的（事件模块只有一份注册表），多次调用只注册一次；
 * 传入的数据集用于找改签班次（以最近一次传入的为准）。返回取消注册的函数。
 */
export function registerDelayEventHandlers(dataset?: Pick<Dataset, 'searchTrains' | 'searchFlights'>): () => void {
  if (dataset) datasetRef = dataset;
  if (unregister) return unregister;
  const off = registerEventHandler('delay', (draft, ctx) => {
    handleDelayEvent(draft, ctx, datasetRef);
  });
  const done = () => {
    off();
    unregister = undefined;
  };
  unregister = done;
  return done;
}

// ---------------------------------------------------------------------------
// 子女确认处理：POST /api/care/delay-action
// ---------------------------------------------------------------------------

export const DelayActionSchema = z.strictObject({
  /** 晚点通知编号；不给时处理最近一次晚点 */
  notificationId: z.string().trim().min(1, 'notificationId 不能为空').optional(),
  action: z.enum(DELAY_ACTIONS, { error: `action 应为 ${DELAY_ACTIONS.join('、')} 之一` }),
});

export type DelayActionBody = z.infer<typeof DelayActionSchema>;

export interface DelayActionResult {
  action: DelayAction;
  /** 状态是否有变化（false 时接口不修改状态） */
  changed: boolean;
  /** 晚点的是第几段 */
  legIndex: number;
  delayMin: number;
  /** 新的预计到达时间 */
  arriveAt: string;
  /** 这次晚点的看护面板通知（处理后的样子） */
  notification?: Notification;
  /** 本次写入的时间线 */
  entry?: TimelineEntry;
  /** postponePickup：更新后的接站安排 */
  pickup?: NonNullable<Plan['pickup']>;
  /** postponePickup：发给接站人的更新消息（模拟发送） */
  pickupMessage?: PickupMessage;
  /** rebook、adjustDay：确认执行的方案（模拟） */
  plan?: string;
  /** postponePickup：长辈端“接站人会在新的时间等候” */
  delayNotice?: DelayNotice;
}

/** 要处理的那段：通知编号对应的那段，不给时取最近一次晚点通知的那段 */
function findDelayedLeg(draft: DemoState, card: TripCard, notificationId: string | undefined): { legIndex: number; leg: LegGuide; handling: DelayHandling } {
  let legIndex = -1;
  if (notificationId !== undefined) {
    const n = draft.notifications.find((x) => x.id === notificationId);
    if (!n) throw new HttpError(404, `没有这条通知：${notificationId}`);
    if (n.kind !== DELAY_NOTIFICATION_KIND) throw new HttpError(409, '这条通知不是晚点通知');
    legIndex = card.legs.findIndex((l) => l.delayHandling?.notificationId === notificationId);
    if (legIndex < 0) throw new HttpError(409, '这条晚点通知已经过时，请处理最新的晚点通知');
  } else {
    let latest = -2;
    card.legs.forEach((l, i) => {
      if (l.delayMin <= 0 || !l.delayHandling) return;
      const order = draft.notifications.findIndex((n) => n.id === l.delayHandling!.notificationId);
      if (order > latest) {
        latest = order;
        legIndex = i;
      }
    });
  }
  const leg = card.legs[legIndex];
  if (!leg || leg.delayMin <= 0 || !leg.delayHandling) throw new HttpError(409, '现在没有晚点');
  return { legIndex, leg, handling: leg.delayHandling };
}

/** 执行过的操作从通知上去掉，通知标记为已处理 */
function markDone(n: Notification | undefined, action: DelayAction): void {
  if (!n) return;
  n.handled = true;
  setActions(n, (n.actions ?? []).filter((a) => a !== action));
}

/**
 * 子女处理晚点（在 store.update 的修改函数中调用；抛错时状态不变）。
 * 没有行程卡、没有晚点、操作不可用（没有接站安排、晚点不到 60 分钟）时 409；通知不存在 404。
 * 已经处理过的返回 changed: false。
 */
export function applyDelayAction(draft: DemoState, body: DelayActionBody, options: { realNowMs?: number } = {}): DelayActionResult {
  const card = draft.tripCard;
  if (!card) throw new HttpError(409, '还没有行程卡');
  const { legIndex, leg, handling } = findDelayedLeg(draft, card, body.notificationId);
  const at = demoNow(draft.clock, options.realNowMs ?? Date.now());
  const notification = draft.notifications.find((n) => n.id === handling.notificationId);
  const impact = computeDelayImpact(draft, leg);
  const finish = (r: Omit<DelayActionResult, 'action' | 'legIndex' | 'delayMin' | 'arriveAt' | 'notification'>): DelayActionResult => ({
    action: body.action,
    legIndex,
    delayMin: leg.delayMin,
    arriveAt: impact.arriveAt,
    ...(notification ? { notification } : {}),
    ...r,
  });

  switch (body.action) {
    case 'postponePickup': {
      const pickup = draft.plan?.pickup;
      const p = impact.pickup;
      if (!pickup || !p) throw new HttpError(409, '这段行程没有接站安排，不需要推后接站');
      if (!p.needsUpdate) return finish({ changed: false, pickup });
      const oldMeetAt = pickup.meetAt;
      pickup.meetAt = p.newMeetAt;
      handling.pickupShiftMin = leg.delayMin;
      if (card.pickupMessage) card.pickupMessage.text = replaceMeetTime(card.pickupMessage.text, oldMeetAt, p.newMeetAt);
      updatePickupFaq(card, oldMeetAt, p.newMeetAt);
      const pickupMessage: PickupMessage = {
        at,
        to: pickup.name,
        text: pickupUpdateText(leg, impact, pickup.name, p.newMeetAt, pickup.meetPoint),
      };
      draft.pickupMessages.push(pickupMessage);
      const t = when(p.newMeetAt, impact.scheduledArriveAt);
      const text =
        compareIso(p.newMeetAt, oldMeetAt) > 0 ? zh`已推后接站到${t}，已通知${pickup.name}` : zh`已把接站时间改到${t}，已通知${pickup.name}`;
      const entry = appendTimeline(draft, { at, text, source: 'demo' });
      markDone(notification, 'postponePickup');
      const delayNotice = writeDelayNotice(
        draft,
        leg,
        'pickup',
        pickupWaitText(draft, pickup.name, p.newMeetAt, pickup.meetPoint, impact.scheduledArriveAt),
        at,
        impact,
        p.newMeetAt,
      );
      return finish({ changed: true, entry, pickup, pickupMessage, delayNotice });
    }

    case 'rebook': {
      if (!impact.long) throw new HttpError(409, `晚点不到 ${LONG_DELAY_MIN} 分钟，不提供改签方案`);
      if (handling.rebookedAt) return finish({ changed: false, ...(handling.rebookPlan ? { plan: handling.rebookPlan } : {}) });
      const plan = handling.rebookPlan ?? rebookPlanText(draft, leg, impact.arriveAt);
      handling.rebookPlan = plan;
      handling.rebookedAt = at;
      const entry = appendTimeline(draft, { at, text: `已确认改签方案（模拟）：${plan}`, source: 'demo' });
      markDone(notification, 'rebook');
      return finish({ changed: true, entry, plan });
    }

    case 'adjustDay': {
      if (!impact.long) throw new HttpError(409, `晚点不到 ${LONG_DELAY_MIN} 分钟，不需要调整当天安排`);
      if (handling.dayAdjustedAt) return finish({ changed: false, ...(handling.adjustDayPlan ? { plan: handling.adjustDayPlan } : {}) });
      const plan = adjustDayPlanText(draft, leg, impact);
      applyDayAdjustment(impact);
      handling.adjustDayPlan = plan;
      handling.dayAdjustedAt = at;
      const entry = appendTimeline(draft, { at, text: `已调整当天安排（模拟）：${plan}`, source: 'demo' });
      markDone(notification, 'adjustDay');
      return finish({ changed: true, entry, plan });
    }
  }
}

// ---------------------------------------------------------------------------
// 长辈端提示的方言和语音（后台）
// ---------------------------------------------------------------------------

export interface DelayNoticeDeps extends SpeakDeps {
  store: StateStore;
  logger: Pick<Console, 'warn' | 'error'>;
}

export interface DelayNoticeSpeaker {
  /** 停止订阅（进行中的合成完成后仍会写回） */
  stop(): void;
  /** 等待进行中的合成全部完成（测试用） */
  idle(): Promise<void>;
}

/**
 * 订阅状态，为还没就绪的 tripCard.delayNotice 改写方言并合成语音（与 notice.ts 的本程结束播报同样的做法）。
 * speakText 不抛错：改写失败保留原文，合成失败没有 audioUrl；写回时提示已经换了（新的晚点、推后接站、一键重置）就丢弃。
 */
export function startDelayNoticeSpeaker(ctx: DelayNoticeDeps): DelayNoticeSpeaker {
  const inflight = new Map<string, Promise<void>>();

  const speak = async (notice: DelayNotice, dialect: string): Promise<void> => {
    let patch: Pick<DelayNotice, 'dialect' | 'audioUrl'>;
    try {
      const r = await speakText(ctx, notice.mandarin, dialect);
      patch = { dialect: r.dialectText || notice.mandarin, ...(r.audioUrl ? { audioUrl: r.audioUrl } : {}) };
    } catch (err) {
      ctx.logger.warn(`[elder] 晚点提示的方言播报生成失败，只用文字：${(err as Error).message}`);
      patch = { dialect: notice.mandarin };
    }
    if (ctx.store.get().tripCard?.delayNotice?.id !== notice.id) return;
    ctx.store.update((d) => {
      const n = d.tripCard?.delayNotice;
      if (n?.id !== notice.id) return;
      n.dialect = patch.dialect;
      if (patch.audioUrl) n.audioUrl = patch.audioUrl;
      n.ready = true;
    });
  };

  const check = (state: DemoState) => {
    const notice = state.tripCard?.delayNotice;
    if (!notice || notice.ready || inflight.has(notice.id)) return;
    const job = speak(notice, elderDialectOf(state))
      .catch((err: unknown) => ctx.logger.error('[elder] 写回晚点提示的方言播报出错', err))
      .finally(() => inflight.delete(notice.id));
    inflight.set(notice.id, job);
  };

  const off = ctx.store.subscribe(check);
  check(ctx.store.get());
  return {
    stop: off,
    idle: async () => {
      while (inflight.size > 0) await Promise.all([...inflight.values()]);
    },
  };
}
