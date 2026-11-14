// 看护面板的纯逻辑（任务 9.4；需求 9.5、10.8、13.4、13.5、14.7、15.2～15.4、16.7、17.5、17.6、18.1～18.3、18.5、18.6）。
// 只读演示状态，不发请求，便于单元测试：
// - 行程状态摘要：爸妈此刻在哪一步（去程第 n/6 步、已会合、已入住、游玩日第 n 天的进度），行程卡和位置共享状态；
// - 通知：服务端的通知（晚点、求助、报平安、呼叫）加上从行程卡提醒推出的“已提醒 / 已确认”，未处理的置顶、各自按时间倒序；
// - 晚点通知的拆分（影响、建议、改签和调整当天安排的方案）和处理结果；
// - 时间线：按日期分组、最新的在前，每条带来源（位置事件、长辈确认、演示控制）。
import { selectNowCard } from '../../../../shared/now-card';
import { dateLabel, monthDayText, sentences, stripPeriod, zh } from '../../../../shared/text';
import { addMinutes, compareIso, dateOf, isValidIso, timeOf, type IsoStr } from '../../../../shared/time';
import { eldersTitle } from '../../../../shared/trip-request';
import type {
  DayPlan,
  DelayHandling,
  DemoState,
  HelpSession,
  LegGuide,
  Notification,
  PickupMessage,
  Reminder,
  TimelineEntry,
  TripCard,
} from '../../../../shared/types';

// ---------------------------------------------------------------------------
// 称呼和时间
// ---------------------------------------------------------------------------

/** 出行长辈的合称（如 爸妈），没有出行信息时为“长辈” */
export function eldersTitleOf(state: Pick<DemoState, 'request'>): string {
  return eldersTitle(state.request?.elders ?? []);
}

/** 主联系人的称呼（如 妈妈），与服务端时间线的写法一致；取不到时为“长辈” */
export function primaryTitleOf(state: Pick<DemoState, 'request' | 'tripCard'>): string {
  const elders = state.request?.elders ?? [];
  const primary = elders.find((e) => e.isPrimary) ?? elders.find((e) => e.id === state.tripCard?.primaryElderId);
  return primary?.title.trim() || '长辈';
}

const safeDate = (at: string): string | undefined => (isValidIso(at) ? dateOf(at) : undefined);

/** 时间：和今天同一天时为 HH:mm，否则带上日期，如 10月28日 18:20；时间不合法时原样返回 */
export function formatAt(at: string, today: string): string {
  const date = safeDate(at);
  if (!date) return at;
  return date === today ? timeOf(at) : `${monthDayText(date)} ${timeOf(at)}`;
}

/** 按时间比较（不合法的时间排在最前面，即最旧） */
function compareAt(a: string, b: string): number {
  const va = isValidIso(a);
  const vb = isValidIso(b);
  if (va && vb) return compareIso(a, b);
  return va === vb ? 0 : va ? 1 : -1;
}

/** 按时间倒序（最新的在前）；时间相同时后写入的在前 */
export function sortByTimeDesc<T extends { at: string }>(list: readonly T[]): T[] {
  return list
    .map((item, i) => ({ item, i }))
    .sort((a, b) => compareAt(b.item.at, a.item.at) || b.i - a.i)
    .map(({ item }) => item);
}

// ---------------------------------------------------------------------------
// 时间线
// ---------------------------------------------------------------------------

export type TimelineSource = TimelineEntry['source'];

/** 来源的文字（需求 18.2）：界面上与图标一起显示，不只靠颜色区分 */
export const SOURCE_LABELS: Readonly<Record<TimelineSource, string>> = {
  location: '位置事件',
  elder: '长辈确认',
  demo: '演示控制',
};

export function sourceLabel(source: string): string {
  return SOURCE_LABELS[source as TimelineSource] ?? '其他';
}

export interface TimelineGroup {
  /** YYYY-MM-DD；时间不合法的条目为空字符串 */
  date: string;
  /** 如 今天 · 10月28日 周三 */
  label: string;
  /** 最新的在前 */
  entries: TimelineEntry[];
}

/**
 * 时间线按日期分组：日期新的组在前，组内最新的在前（演示时最新的进度在最显眼的位置）。
 * limit 给出时只取最新的 limit 条。
 */
export function groupTimeline(entries: readonly TimelineEntry[], today: string, limit?: number): TimelineGroup[] {
  const sorted = sortByTimeDesc(entries);
  const shown = limit === undefined ? sorted : sorted.slice(0, Math.max(0, limit));
  const groups: TimelineGroup[] = [];
  for (const e of shown) {
    const date = safeDate(e.at) ?? '';
    let g = groups.at(-1);
    if (!g || g.date !== date) {
      const label = date === '' ? '时间未知' : date === today ? `今天 · ${dateLabel(date)}` : dateLabel(date);
      g = { date, label, entries: [] };
      groups.push(g);
    }
    g.entries.push(e);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// 通知
// ---------------------------------------------------------------------------

export const NOTIFICATION_KINDS = ['delay', 'help', 'safe', 'call'] as const;
export type CareNoticeKind = (typeof NOTIFICATION_KINDS)[number] | 'reminder' | 'other';

/** 各类通知的名称（界面上的标签） */
export const NOTICE_KIND_LABELS: Readonly<Record<CareNoticeKind, string>> = {
  delay: '晚点',
  help: '求助',
  safe: '报平安',
  call: '呼叫',
  reminder: '提醒',
  other: '通知',
};

export function noticeKindOf(kind: string): CareNoticeKind {
  return (NOTIFICATION_KINDS as readonly string[]).includes(kind) ? (kind as CareNoticeKind) : 'other';
}

/** 看护面板上的一条通知：服务端的通知，或从行程卡提醒推出的“已提醒 / 已确认” */
export interface CareNotice {
  /** 列表的 key：通知编号，提醒为 rem:{提醒编号} */
  key: string;
  kind: CareNoticeKind;
  at: string;
  text: string;
  /** 未处理（置顶）：通知还没处理；提醒已展示、长辈还没点“知道了” */
  pending: boolean;
  notification?: Notification;
  reminder?: Reminder;
}

/** 提醒在时间线上的文字（与服务端 scheduler.ts、actions.ts 的写法一致） */
export const reminderShownText = (title: string, r: Pick<Reminder, 'mandarin'>) => `已提醒${title}：${r.mandarin}`;
export const reminderAckedText = (title: string, r: Pick<Reminder, 'mandarin'>) => `${title}已确认：${r.mandarin}`;

/** 时间线中最后一条文字为 text 的时间 */
function timelineAtOf(timeline: readonly TimelineEntry[], text: string): string | undefined {
  for (let i = timeline.length - 1; i >= 0; i -= 1) if (timeline[i]!.text === text) return timeline[i]!.at;
  return undefined;
}

/** 已展示或已确认的提醒（需求 13.4、13.5）：展示中为未处理，确认后为已处理；时间取时间线上对应记录的时间 */
export function reminderNotices(state: Pick<DemoState, 'request' | 'tripCard' | 'timeline'>): CareNotice[] {
  const card = state.tripCard;
  if (!card) return [];
  const title = primaryTitleOf(state);
  const out: CareNotice[] = [];
  for (const r of card.reminders) {
    if (r.status === 'shown') {
      const text = reminderShownText(title, r);
      out.push({ key: `rem:${r.id}`, kind: 'reminder', at: timelineAtOf(state.timeline, text) ?? r.triggerAt, text, pending: true, reminder: r });
    } else if (r.status === 'acked') {
      const text = reminderAckedText(title, r);
      out.push({ key: `rem:${r.id}`, kind: 'reminder', at: timelineAtOf(state.timeline, text) ?? r.triggerAt, text, pending: false, reminder: r });
    }
  }
  return out;
}

/** 未处理的置顶，两部分各自按时间倒序（需求 18.3） */
export function sortNotices<T extends { pending: boolean; at: string }>(list: readonly T[]): T[] {
  const desc = sortByTimeDesc(list);
  return [...desc.filter((n) => n.pending), ...desc.filter((n) => !n.pending)];
}

/**
 * 看护面板的全部通知：服务端通知加提醒，未处理的置顶、按时间倒序。
 * 未处理的里面，需要子女处理的通知（晚点、求助、报平安、呼叫）排在只等长辈点“知道了”的提醒前面。
 */
export function careNotices(state: Pick<DemoState, 'request' | 'tripCard' | 'timeline' | 'notifications'>): CareNotice[] {
  const fromServer: CareNotice[] = state.notifications.map((n) => ({
    key: n.id,
    kind: noticeKindOf(n.kind),
    at: n.at,
    text: n.text,
    pending: !n.handled,
    notification: n,
  }));
  const sorted = sortNotices([...fromServer, ...reminderNotices(state)]);
  return [
    ...sorted.filter((n) => n.pending && n.kind !== 'reminder'),
    ...sorted.filter((n) => n.pending && n.kind === 'reminder'),
    ...sorted.filter((n) => !n.pending),
  ];
}

/** 还没处理的呼叫，最新的在前（呼叫提示用，需求 11.4） */
export function pendingCalls(state: Pick<DemoState, 'notifications'> | undefined): Notification[] {
  if (!state) return [];
  return sortByTimeDesc(state.notifications.filter((n) => n.kind === 'call' && !n.handled));
}

/** 求助通知对应的求助卡和工作人员回答：只有当前这张求助卡（state.help）有详情，对应同一时间写入的那条或最近一条求助通知 */
export function helpSessionFor(state: Pick<DemoState, 'help' | 'notifications'>, n: Pick<Notification, 'id' | 'kind' | 'at'>): HelpSession | undefined {
  const help = state.help;
  if (!help || n.kind !== 'help') return undefined;
  if (n.at === help.card.at) return help;
  const helps = state.notifications.filter((x) => x.kind === 'help');
  const sameAt = helps.some((x) => x.at === help.card.at);
  return !sameAt && helps.at(-1)?.id === n.id ? help : undefined;
}

// ---------------------------------------------------------------------------
// 晚点通知
// ---------------------------------------------------------------------------

export const DELAY_ACTION_KEYS = ['postponePickup', 'rebook', 'adjustDay'] as const;
export type DelayActionKey = (typeof DELAY_ACTION_KEYS)[number];

export interface DelayTextItem {
  /** 接站、当天安排、建议 */
  label?: string;
  text: string;
}

/** 晚点通知的文字拆成标题（第一句）和各项；改签方案、调整当天安排两句另外展示，这里去掉 */
export function splitDelayText(text: string): { headline: string; items: DelayTextItem[] } {
  const all = sentences(text).map(stripPeriod);
  const [headline = '', ...rest] = all;
  const items: DelayTextItem[] = [];
  for (const s of rest) {
    if (/^(改签方案|调整当天安排)（模拟）：/.test(s)) continue;
    const m = /^(接站|当天安排|建议)：(.*)$/.exec(s);
    items.push(m ? { label: m[1]!, text: m[2]! } : { text: s });
  }
  return { headline, items };
}

export interface DelayView {
  legIndex: number;
  leg: LegGuide;
  /** 这条通知是这段的当前晚点通知时才有（旧的一条没有处理记录） */
  handling?: DelayHandling;
  /** 通知上还能执行的操作，按固定顺序 */
  actions: DelayActionKey[];
  /** 新的预计到达时间 */
  arriveAt: IsoStr;
  rebookPlan?: string;
  adjustDayPlan?: string;
  /** 已按这次晚点推后接站：新的接站时间、接站人、已同步给接站人的更新消息（模拟发送） */
  postponed?: { meetAt: string; name: string; message?: PickupMessage };
  rebooked?: { at: string; plan?: string };
  dayAdjusted?: { at: string; plan?: string };
}

/** 晚点通知对应的那段大交通和处理情况；找不到时 undefined */
export function delayViewOf(state: Pick<DemoState, 'tripCard' | 'plan' | 'pickupMessages'>, n: Pick<Notification, 'id' | 'actions'>): DelayView | undefined {
  const card = state.tripCard;
  if (!card) return undefined;
  const legIndex = card.legs.findIndex((l) => l.delayHandling?.notificationId === n.id);
  const actions = DELAY_ACTION_KEYS.filter((a) => n.actions?.includes(a));
  if (legIndex < 0) return undefined;
  const leg = card.legs[legIndex]!;
  const handling = leg.delayHandling!;
  const view: DelayView = {
    legIndex,
    leg,
    handling,
    actions,
    arriveAt: addMinutes(leg.arriveAt, leg.delayMin),
    ...(handling.rebookPlan ? { rebookPlan: handling.rebookPlan } : {}),
    ...(handling.adjustDayPlan ? { adjustDayPlan: handling.adjustDayPlan } : {}),
  };
  const pickup = state.plan?.pickup;
  if (pickup && handling.pickupShiftMin > 0 && handling.pickupShiftMin === leg.delayMin) {
    const message = [...state.pickupMessages].reverse().find((m) => m.to === pickup.name && m.text.startsWith('更新：'));
    view.postponed = { meetAt: pickup.meetAt, name: pickup.name, ...(message ? { message } : {}) };
  }
  if (handling.rebookedAt) view.rebooked = { at: handling.rebookedAt, ...(handling.rebookPlan ? { plan: handling.rebookPlan } : {}) };
  if (handling.dayAdjustedAt) view.dayAdjusted = { at: handling.dayAdjustedAt, ...(handling.adjustDayPlan ? { plan: handling.adjustDayPlan } : {}) };
  return view;
}

// ---------------------------------------------------------------------------
// 行程状态摘要
// ---------------------------------------------------------------------------

export type SummaryTone = 'idle' | 'active' | 'warn' | 'safe';

export interface LegStepView {
  key: string;
  title: string;
  status: 'done' | 'current' | 'todo';
}

export interface LegProgressView {
  legIndex: number;
  directionName: '去程' | '返程';
  /** 如 G66 广州南站→北京西站 */
  label: string;
  steps: LegStepView[];
  /** 0～步骤数，等于步骤数时本段已完成 */
  current: number;
  total: number;
  delayMin: number;
  /** 预计到达（含晚点） */
  arriveAt: string;
  metAt?: string;
  checkinAt?: string;
  endedAt?: string;
}

export type ConsentState = 'agree' | 'disagree' | 'unset';

export const CONSENT_LABELS: Readonly<Record<ConsentState, string>> = {
  agree: '已同意',
  disagree: '未同意',
  unset: '还没选择',
};

export interface CareSummary {
  /** 爸妈此刻在哪一步，如 去程第 3/6 步「检票」 */
  headline: string;
  detail?: string;
  tone: SummaryTone;
  /** 行程卡状态（需求 9.5、10.8）；还没有行程卡时没有 */
  card?: { delivered: boolean; deliveredAt?: string; opened: boolean; consent: ConsentState };
  /** 乘车日：这段大交通的陪行进度（需求 14.7） */
  leg?: LegProgressView;
}

export function consentOf(card: Pick<TripCard, 'locationConsent'>): ConsentState {
  return card.locationConsent === true ? 'agree' : card.locationConsent === false ? 'disagree' : 'unset';
}

export function legProgressOf(card: Pick<TripCard, 'legs'>, legIndex: number): LegProgressView | undefined {
  const leg = card.legs[legIndex];
  if (!leg) return undefined;
  const total = leg.steps.length;
  const current = Math.min(Math.max(0, leg.current), total);
  return {
    legIndex,
    directionName: leg.direction === 'return' ? '返程' : '去程',
    label: `${leg.productId} ${leg.fromName}→${leg.toName}`,
    steps: leg.steps.map(
      (s, i): LegStepView => ({ key: s.key, title: s.title, status: i < current ? 'done' : i === current ? 'current' : 'todo' }),
    ),
    current,
    total,
    delayMin: leg.delayMin,
    arriveAt: addMinutes(leg.arriveAt, leg.delayMin),
    ...(leg.metAt ? { metAt: leg.metAt } : {}),
    ...(leg.checkinAt ? { checkinAt: leg.checkinAt } : {}),
    ...(leg.endedAt ? { endedAt: leg.endedAt } : {}),
  };
}

/**
 * 游玩日，按日期先后：每日行程中有景点的天，或不是乘车日的天（方案里乘车日也可能有一天只放了吃药的安排）；
 * 已有进度的天也算。
 */
export function tourDays(card: Pick<TripCard, 'days' | 'legs' | 'dayProgress'>): DayPlan[] {
  const travelDates = new Set(card.legs.filter((l) => isValidIso(l.departAt)).map((l) => dateOf(l.departAt)));
  return card.days
    .filter(
      (d) =>
        d.slots.some((s) => s.kind === 'attraction') ||
        !travelDates.has(d.date) ||
        (card.dayProgress ?? []).some((p) => p.date === d.date),
    )
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** 当天的进度文字：已返回酒店 / 已到达{景点} / 已出门 / 还没出门 */
function dayStatusText(card: TripCard, date: string, hotelWord: string): { text: string; tone: SummaryTone } {
  const p = card.dayProgress?.find((x) => x.date === date);
  if (p?.backHotelAt) return { text: `已返回${hotelWord}`, tone: 'safe' };
  const last = p?.attractions.at(-1);
  if (last) return { text: `已到达${last.name}`, tone: 'active' };
  if (p?.leftAt) return { text: '已出门', tone: 'active' };
  return { text: '还没出门', tone: 'idle' };
}

const depVerb = (leg: Pick<LegGuide, 'mode'>) => (leg.mode === 'flight' ? '起飞' : '开车');
const arrVerb = (leg: Pick<LegGuide, 'mode'>) => (leg.mode === 'flight' ? '落地' : '到');

/**
 * 爸妈此刻在哪一步（看护面板顶部的摘要）：
 * 行程卡还没送出 / 已送达等待打开 → 按现在卡片：出发前、乘车日第 n/6 步、出站后（等待会合、已会合、已入住）、
 * 游玩日第 n 天（已出门、已到达景点、已返回酒店）、自由活动、行程结束。
 */
export function careSummary(state: Pick<DemoState, 'request' | 'plan' | 'tripCard'>, now: IsoStr): CareSummary {
  const card = state.tripCard;
  const who = eldersTitleOf(state);
  const primary = primaryTitleOf(state);
  if (!card) return { headline: '还没有行程卡', detail: '支付完成后会生成行程卡', tone: 'idle' };
  const cardState = {
    delivered: card.delivered,
    ...(card.deliveredAt ? { deliveredAt: card.deliveredAt } : {}),
    opened: card.opened,
    consent: consentOf(card),
  };
  const base = { card: cardState };
  if (!card.delivered) return { ...base, headline: '行程卡还没有送出', detail: `附上留言，送给${who}`, tone: 'idle' };
  if (!card.opened) return { ...base, headline: `行程卡已送达，等待${primary}打开`, tone: 'idle' };

  const nc = selectNowCard(state, now);
  const hotel = state.plan?.hotel;
  const pickup = state.plan?.pickup;

  if ((nc.kind === 'travel' || nc.kind === 'afterTravel') && nc.legIndex !== undefined) {
    const leg = card.legs[nc.legIndex]!;
    const view = legProgressOf(card, nc.legIndex)!;
    const withLeg = { ...base, leg: view };
    const delayed = leg.delayMin > 0;
    const arrive = timeOf(view.arriveAt);

    if (nc.kind === 'travel') {
      if (leg.current === 0 && compareIso(now, leg.leaveAt) < 0) {
        return {
          ...withLeg,
          headline: `今天${view.directionName}，还没出门`,
          detail: `建议 ${timeOf(leg.leaveAt)} 出门，${leg.productId} ${timeOf(leg.departAt)} ${depVerb(leg)}`,
          tone: 'idle',
        };
      }
      const step = leg.steps[view.current];
      return {
        ...withLeg,
        headline: `${view.directionName}第 ${view.current + 1}/${view.total} 步「${step?.title ?? ''}」`,
        detail: delayed
          ? `${view.label}，晚点 ${leg.delayMin} 分钟，预计 ${arrive} ${arrVerb(leg)}`
          : `${view.label}，预计 ${arrive} ${arrVerb(leg)}`,
        tone: delayed ? 'warn' : 'active',
      };
    }

    // 本段已完成
    if (leg.direction === 'return') {
      return { ...withLeg, headline: `已到${leg.toName}，正在回家`, tone: 'safe' };
    }
    if (leg.checkinAt) {
      return { ...withLeg, headline: `已入住${hotel?.name ?? '酒店'}`, detail: `${formatAt(leg.checkinAt, dateOf(now))} 入住`, tone: 'safe' };
    }
    if (leg.metAt) {
      const name = pickup?.name ?? '接站人';
      return {
        ...withLeg,
        headline: hotel ? `已和${name}会合，正在去酒店` : `已和${name}会合`,
        detail: `${formatAt(leg.metAt, dateOf(now))} 会合`,
        tone: 'safe',
      };
    }
    return {
      ...withLeg,
      headline: pickup ? `已出站，等待和${pickup.name}会合` : `已出站，正在去${hotel?.name ?? '住处'}`,
      ...(pickup ? { detail: `接站点：${pickup.meetPoint}` } : {}),
      tone: 'active',
    };
  }

  if (nc.kind === 'tour' && nc.date) {
    const days = tourDays(card);
    const index = days.findIndex((d) => d.date === nc.date);
    const day = days[index];
    const s = dayStatusText(card, nc.date, hotel ? '酒店' : '住处');
    return {
      ...base,
      headline: index >= 0 ? `游玩日第 ${index + 1} 天：${s.text}` : `今天：${s.text}`,
      ...(day ? { detail: `${dateLabel(day.date)} · ${day.title}` } : {}),
      tone: s.tone,
    };
  }

  if (nc.kind === 'countdown') {
    const first = [...card.legs].sort((a, b) => compareIso(a.departAt, b.departAt))[0];
    return {
      ...base,
      headline: zh`${who}${nc.title}`,
      ...(first
        ? {
            detail: `${dateLabel(dateOf(first.departAt))} ${timeOf(first.departAt)} 坐 ${first.productId} 去${first.toName}，建议 ${timeOf(first.leaveAt)} 出门`,
          }
        : {}),
      tone: 'idle',
    };
  }

  if (nc.kind === 'ended') return { ...base, headline: '行程已结束', detail: `${who}平安到家`, tone: 'safe' };
  return { ...base, headline: '今天自由活动', detail: `${who}在${hotel ? '酒店' : '住处'}休息`, tone: 'idle' };
}

// ---------------------------------------------------------------------------
// 游玩日进度（需求 17.5）
// ---------------------------------------------------------------------------

export interface DayProgressView {
  date: string;
  /** 第几个游玩日（从 1 开始） */
  index: number;
  title: string;
  isToday: boolean;
  leftAt?: string;
  /** 当天计划的景点：已到达的带时间 */
  attractions: { name: string; at?: string }[];
  backHotelAt?: string;
}

/** 已经开始或已有进度的游玩日（按日期先后）；计划外到达的景点也列出 */
export function dayProgressViews(card: Pick<TripCard, 'days' | 'legs' | 'dayProgress'> | undefined, today: string): DayProgressView[] {
  if (!card) return [];
  const out: DayProgressView[] = [];
  tourDays(card).forEach((day, i) => {
    const p = card.dayProgress?.find((x) => x.date === day.date);
    if (day.date > today && !p) return;
    const planned = day.slots.filter((s) => s.kind === 'attraction');
    const attractions: DayProgressView['attractions'] = planned.map((s) => {
      const name = s.attractionName ?? s.text;
      const hit = p?.attractions.find((a) => (s.attractionId ? a.attractionId === s.attractionId : a.name === name));
      return hit ? { name, at: hit.at } : { name };
    });
    for (const a of p?.attractions ?? []) {
      const known = planned.some((s) => (s.attractionId ? a.attractionId === s.attractionId : (s.attractionName ?? s.text) === a.name));
      if (!known) attractions.push({ name: a.name, at: a.at });
    }
    out.push({
      date: day.date,
      index: i + 1,
      title: day.title,
      isToday: day.date === today,
      ...(p?.leftAt ? { leftAt: p.leftAt } : {}),
      attractions,
      ...(p?.backHotelAt ? { backHotelAt: p.backHotelAt } : {}),
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// 接站消息
// ---------------------------------------------------------------------------

/** 发给接站人的消息，最新的在前（需求 9.4、15.3） */
export function pickupMessagesDesc(state: Pick<DemoState, 'pickupMessages'>): PickupMessage[] {
  return sortByTimeDesc(state.pickupMessages);
}
