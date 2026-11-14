// 长辈端首页的“现在卡片”（前后端共用的纯函数；需求 11.1、11.2、14.1、17.1；design.md Property 12）。
// selectNowCard 根据行程卡和演示时钟决定此刻只显示的一件事：
// - 还没有行程卡：等待提示；
// - 行程开始前：倒计时和下一件事（如“后天出发，明天晚上提醒您收拾行李”）；
// - 某段大交通的出发日（按出发时间所在日期判断；跨夜的车程走完前也算）：这段大交通的信息和当前陪行步骤
//   （leg.current 对应的步骤；还没出门时突出出门时间）；本段完成后当天剩余时间显示接站或回家信息；
// - 游玩日：当前或下一项安排（时间、地点、怎么去、入园方式）；
// - 行程结束后：“旅途结束，平安到家”。
// 卡片文字都是普通话；speakDialect 只在行程卡的方言改写完成后、内容直接来自行程卡时给出。
import { addDays, addMinutes, compareIso, dateOf, diffDays, timeOf, toIso, toMinutes, type IsoStr } from './time';
import { dateLabel, dateText, joinSentences, monthDayText, sentences, stripPeriod, zh } from './text';
import type { DelayNotice, DemoState, LegGuide, Slot, TripCard, TripCardFaq } from './types';

export type NowCardKind =
  /** 还没有收到行程卡 */
  | 'waiting'
  /** 行程开始前 */
  | 'countdown'
  /** 乘车日：大交通信息和当前陪行步骤 */
  | 'travel'
  /** 乘车日本段完成后：接站或回家 */
  | 'afterTravel'
  /** 游玩日：当前或下一项安排 */
  | 'tour'
  /** 行程中没有安排的一天 */
  | 'free'
  /** 行程结束 */
  | 'ended';

export interface NowCardInfo {
  label: string;
  value: string;
}

/**
 * 晚点提示（tripCard.delayNotice，需求 15.1、15.5）：这段大交通晚点后，乘车途中和出站后、与接站人会合前显示，
 * 如“列车晚点约 20 分钟，预计 18:20 到北京西站。坐着休息，不用着急，张师傅会等你们。”
 */
export interface NowCardNotice {
  id: string;
  kind: DelayNotice['kind'];
  /** 普通话原文（大字） */
  text: string;
  /** 方言（后台改写完成后才有） */
  dialect?: string;
  audioUrl?: string;
}

export interface NowCard {
  kind: NowCardKind;
  title: string;
  /** 主要文字，不超过 2 行 */
  lines: string[];
  /** 关键信息，如 出发时间、车次、座位、检票口、接站人 */
  keyInfo: NowCardInfo[];
  /** 播报用的普通话 */
  speakMandarin: string;
  /** 播报用的方言（行程卡方言改写完成、内容直接来自行程卡时才有） */
  speakDialect?: string;
  /** 当前陪行步骤的下标（乘车日；本段完成时为步骤数） */
  stepIndex?: number;
  /** 当前大交通在 tripCard.legs 中的下标 */
  legIndex?: number;
  /** 游玩日当前或下一项安排在当天 slots 中的下标 */
  slotIndex?: number;
  /** 卡片对应的日期（游玩日、乘车日） */
  date?: string;
  /** 乘车日：这段大交通的晚点提示（见 NowCardNotice） */
  notice?: NowCardNotice;
}

/** selectNowCard 的输入：演示状态（DemoState）或其中的这几项 */
export type NowCardSource = Partial<Pick<DemoState, 'tripCard' | 'plan' | 'request'>>;

export const MAX_NOW_CARD_LINES = 2;

const depVerb = (leg: Pick<LegGuide, 'mode'>) => (leg.mode === 'train' ? '开车' : '起飞');

function card(kind: NowCardKind, title: string, lines: string[], extra: Partial<NowCard> = {}): NowCard {
  const shown = lines.filter((l) => l.trim() !== '').slice(0, MAX_NOW_CARD_LINES);
  return {
    kind,
    title,
    lines: shown,
    keyInfo: [],
    speakMandarin: joinSentences([title, ...shown]),
    ...extra,
  };
}

/** 到达城市：去程为目的地，返程为出发地；取不到时用到达站名 */
function cityOf(source: NowCardSource, leg: LegGuide): string {
  if (leg.direction === 'outbound') return source.plan?.destination ?? source.request?.destination ?? leg.toName;
  return source.request?.origin ?? leg.toName;
}

/** 晚点后的到达时间 */
function arriveAtOf(leg: LegGuide): IsoStr {
  return leg.delayMin > 0 ? addMinutes(leg.arriveAt, leg.delayMin) : leg.arriveAt;
}

/** 这段大交通的晚点提示：晚点后到与接站人会合（或本程结束）前 */
function delayNoticeOf(tripCard: TripCard, leg: LegGuide): NowCardNotice | undefined {
  const n = tripCard.delayNotice;
  if (!n || n.legId !== leg.legId || leg.delayMin <= 0 || leg.metAt || leg.endedAt) return undefined;
  return {
    id: n.id,
    kind: n.kind,
    text: n.mandarin,
    ...(n.ready ? { dialect: n.dialect } : {}),
    ...(n.audioUrl ? { audioUrl: n.audioUrl } : {}),
  };
}

/** 此刻要显示的大交通：跨夜还没走完的那段，或今天出发的（先取还没完成的，都完成了取最后一段） */
function activeLeg(legs: readonly LegGuide[], now: IsoStr, today: string): number {
  const total = (l: LegGuide) => l.steps.length;
  const overnight = legs.findIndex(
    (l) =>
      l.current >= 1 &&
      l.current < total(l) &&
      diffDays(today, dateOf(l.departAt)) > 0 &&
      diffDays(today, dateOf(arriveAtOf(l))) <= 0 &&
      compareIso(now, l.leaveAt) >= 0,
  );
  if (overnight >= 0) return overnight;
  const todays = legs.map((l, i) => ({ l, i })).filter(({ l }) => dateOf(l.departAt) === today);
  if (todays.length === 0) return -1;
  return (todays.find(({ l }) => l.current < total(l)) ?? todays.at(-1)!).i;
}

function travelCard(source: NowCardSource, tripCard: TripCard, index: number, now: IsoStr): NowCard {
  const leg = tripCard.legs[index]!;
  const city = cityOf(source, leg);
  const outbound = leg.direction === 'outbound';
  const pickup = outbound ? source.plan?.pickup : undefined;
  const dialectDone = tripCard.compiled?.dialectDone === true;
  const date = dateOf(leg.departAt);
  const notice = delayNoticeOf(tripCard, leg);
  const withNotice = notice ? { notice } : {};

  if (leg.current >= leg.steps.length) {
    // 本段完成：去程显示接站和酒店，返程显示回家
    const hotel = outbound ? source.plan?.hotel : undefined;
    const base = { stepIndex: leg.steps.length, legIndex: index, date, ...withNotice };
    if (!outbound) {
      return card('afterTravel', '回家', [zh`到${leg.toName}了，回家好好休息`, zh`到家给${source.request?.childTitle ?? '孩子'}报个平安`], base);
    }
    const keyInfo: NowCardInfo[] = [];
    if (pickup) {
      keyInfo.push({ label: '接站人', value: pickup.name });
      if (pickup.phone) keyInfo.push({ label: '电话', value: pickup.phone });
      if (pickup.car) keyInfo.push({ label: '车牌', value: pickup.car.plate });
    }
    if (hotel) keyInfo.push({ label: '酒店', value: hotel.name }, { label: '地址', value: hotel.address });
    const lines = pickup
      ? [zh`坐${pickup.name}的车去${hotel?.name ?? '住的地方'}`, pickup.car ? zh`车牌是${pickup.car.plate}` : '']
      : hotel
        ? [zh`打车去${hotel.name}`, hotel.address]
        : [zh`到${city}了，好好休息`];
    return card('afterTravel', hotel ? '去酒店' : zh`到${city}了`, lines, { ...base, keyInfo });
  }

  const step = leg.steps[leg.current]!;
  const beforeLeave = leg.current === 0 && compareIso(now, leg.leaveAt) < 0;
  const lines = beforeLeave
    ? [zh`${timeOf(leg.leaveAt)}出门`, zh`坐${leg.productId}，${timeOf(leg.departAt)}${depVerb(leg)}`]
    : sentences(step.mandarin).slice(0, MAX_NOW_CARD_LINES).map(stripPeriod);
  const keyInfo: NowCardInfo[] = [];
  if (leg.current === 0) keyInfo.push({ label: '出门时间', value: timeOf(leg.leaveAt) });
  keyInfo.push(
    { label: '出发时间', value: timeOf(leg.departAt) },
    { label: leg.mode === 'train' ? '车次' : '航班', value: leg.productId },
    { label: '座位', value: leg.seatText },
    { label: leg.mode === 'train' ? '检票口' : '登机口', value: '看大屏' },
  );
  if (leg.delayMin > 0) keyInfo.push({ label: '预计到达', value: timeOf(arriveAtOf(leg)) });
  if (pickup) keyInfo.push({ label: '接站人', value: pickup.name });
  return {
    kind: 'travel',
    title: `第 ${leg.current + 1} 步：${step.title}`,
    lines,
    keyInfo,
    speakMandarin: step.mandarin,
    ...(dialectDone ? { speakDialect: step.dialect } : {}),
    stepIndex: leg.current,
    legIndex: index,
    date,
    ...withNotice,
  };
}

/** 行程的第一天和最后一天 */
function tripRange(source: NowCardSource, tripCard: TripCard): { start?: string; end?: string } {
  const legs = [...tripCard.legs].sort((a, b) => compareIso(a.departAt, b.departAt));
  const dates = [
    ...legs.flatMap((l) => [dateOf(l.departAt), dateOf(arriveAtOf(l))]),
    ...tripCard.days.map((d) => d.date),
    ...(source.request?.departDate ? [source.request.departDate] : []),
    ...(source.request?.returnDate ? [source.request.returnDate] : []),
  ].sort();
  const start = legs[0] ? dateOf(legs[0].departAt) : dates[0];
  return { ...(start ? { start } : {}), ...(dates.length > 0 ? { end: dates.at(-1)! } : {}) };
}

/** 相对今天的说法：今天、明天、后天、10月28日 */
function relativeDay(date: string, today: string): string {
  const n = diffDays(date, today);
  if (n === 0) return '今天';
  if (n === 1) return '明天';
  if (n === 2) return '后天';
  return monthDayText(date);
}

function countdownCard(source: NowCardSource, tripCard: TripCard, start: string, today: string, now: IsoStr): NowCard {
  const n = diffDays(start, today);
  const title = n === 1 ? '明天出发' : n === 2 ? '后天出发' : `${n} 天后出发`;
  const first = [...tripCard.legs].sort((a, b) => compareIso(a.departAt, b.departAt))[0];
  if (!first) return card('countdown', title, [zh`${monthDayText(start)}出发`]);
  const city = cityOf(source, first);
  const eve = tripCard.reminders.find((r) => r.kind === 'eve');
  const next =
    eve && compareIso(now, eve.triggerAt) < 0
      ? `${relativeDay(dateOf(eve.triggerAt), today)}晚上提醒您收拾行李`
      : n === 1
        ? zh`明天${timeOf(first.leaveAt)}出门，今晚早点休息`
        : zh`${monthDayText(dateOf(first.leaveAt))}${timeOf(first.leaveAt)}出门`;
  return card('countdown', title, [zh`${dateText(start)}坐${first.productId}去${city}`, next], {
    keyInfo: [
      { label: '出发日期', value: dateLabel(start) },
      { label: first.mode === 'train' ? '车次' : '航班', value: first.productId },
      { label: '出发时间', value: timeOf(first.departAt) },
      { label: '出门时间', value: timeOf(first.leaveAt) },
    ],
  });
}

const SLOT_TITLES: Readonly<Record<Slot['kind'], string>> = {
  attraction: '游玩',
  meal: '吃饭',
  rest: '午休',
  medicine: '吃药',
  transit: '路上',
  hotel: '回酒店',
  free: '自由活动',
};

/** 吃药这类“到点做一下”的安排在现在卡片上最多显示 30 分钟 */
export const MEDICINE_CARD_MIN = 30;

interface SlotWindow {
  slot: Slot;
  /** 现在卡片开始显示这项安排的时刻（分钟）：景点从出门时间开始，其余从开始时间开始 */
  from: number;
  /** 显示到的时刻（分钟，不含）：有结束时间用结束时间，否则到下一项开始为止（吃药最多 30 分钟，最后一项 60 分钟） */
  to: number;
}

/** 景点的出门时刻（分钟）：开始时间 − 当地交通分钟数 */
const leaveMinOf = (s: Slot) => toMinutes(s.start) - (s.localTransport?.minutes ?? 0);

/** 景点的出门时刻 HH:mm */
const leaveTimeOf = (date: string, s: Slot) => timeOf(addMinutes(toIso(date, s.start), -(s.localTransport?.minutes ?? 0)));

/** 当天每项安排在现在卡片上的显示时段，按开始显示的时刻排序 */
function slotWindows(slots: readonly Slot[]): SlotWindow[] {
  const sorted = slots
    .map((slot, i) => ({ slot, i, from: slot.kind === 'attraction' ? leaveMinOf(slot) : toMinutes(slot.start) }))
    .sort((a, b) => a.from - b.from || a.i - b.i);
  return sorted.map(({ slot, from }, j) => {
    const next = sorted[j + 1];
    let to = slot.end ? toMinutes(slot.end) : next ? next.from : from + 60;
    if (!slot.end && slot.kind === 'medicine') to = Math.min(to, from + MEDICINE_CARD_MIN);
    return { slot, from, to: Math.max(to, from + 1) };
  });
}

function transportText(s: Slot): string | undefined {
  const t = s.localTransport;
  return t && t.minutes > 0 ? zh`${t.mode}，大约${t.minutes}分钟` : undefined;
}

function tourCard(source: NowCardSource, tripCard: TripCard, date: string, now: IsoStr): NowCard {
  const day = tripCard.days.find((d) => d.date === date)!;
  const windows = slotWindows(day.slots);
  const nowMin = toMinutes(timeOf(now));
  const i = windows.findIndex((w) => w.to > nowMin);
  if (i < 0) {
    const tomorrow = addDays(date, 1);
    const nextDay = tripCard.days.find((d) => d.date === tomorrow);
    const nextLeg = tripCard.legs.find((l) => dateOf(l.departAt) === tomorrow);
    const preview = nextLeg
      ? zh`明天坐${nextLeg.productId}${nextLeg.direction === 'outbound' ? '去' : '回'}${cityOf(source, nextLeg)}`
      : nextDay
        ? zh`明天去${nextDay.title}`
        : '';
    return card('tour', '今天的安排都完成了', ['好好休息', preview], { date });
  }
  const s = windows[i]!.slot;
  const slotIndex = day.slots.indexOf(s);
  const time = s.end ? `${s.start}～${s.end}` : s.start;
  if (s.kind === 'attraction') {
    const name = s.attractionName ?? s.text;
    const leaveMin = leaveMinOf(s);
    const leaveTime = leaveTimeOf(date, s);
    const transport = transportText(s);
    const lines =
      nowMin < toMinutes(s.start)
        ? [nowMin < leaveMin ? zh`${leaveTime}出门` : '现在出发', transport ?? s.text]
        : [s.entryMethod ?? s.text, s.entrance ?? ''];
    const keyInfo: NowCardInfo[] = [
      { label: '时间', value: time },
      { label: '地点', value: name },
    ];
    if (transport) keyInfo.push({ label: '怎么去', value: transport });
    if (s.entryMethod) keyInfo.push({ label: '入园方式', value: s.entryMethod });
    if (s.entrance) keyInfo.push({ label: '入口', value: s.entrance });
    if (s.aids && s.aids.length > 0) keyInfo.push({ label: '代步', value: s.aids.join('、') });
    return {
      ...card('tour', zh`今天去${name}`, lines, { keyInfo, slotIndex, date }),
      speakMandarin: joinSentences([zh`今天去${name}`, zh`${leaveTime}出门`, transport, s.entryMethod, s.entrance]),
    };
  }
  const next = windows[i + 1]?.slot;
  const nextLine = !next
    ? ''
    : next.kind === 'attraction'
      ? zh`接下来：${leaveTimeOf(date, next)}出门去${next.attractionName ?? next.text}`
      : zh`接下来：${next.start}${next.text}`;
  return card('tour', SLOT_TITLES[s.kind], [zh`${s.start}${s.text}`, nextLine], {
    keyInfo: [{ label: '时间', value: time }],
    slotIndex,
    date,
  });
}

/**
 * 现在卡片（Property 12）：时钟落在某段大交通的出发日时显示这段大交通和当前陪行步骤，落在游玩日时显示当天的安排。
 * @param source 演示状态，或 { tripCard, plan, request }
 * @param nowIso 当前演示时间（带偏移的 ISO）
 */
export function selectNowCard(source: NowCardSource, nowIso: IsoStr): NowCard {
  const tripCard = source.tripCard;
  if (!tripCard) return card('waiting', '等待行程卡', ['孩子为您安排好行程后，会在这里收到']);
  const ended = card('ended', '旅途结束', ['旅途结束，平安到家'], { speakMandarin: '旅途结束，平安到家。' });
  if (tripCard.tripEnded) return ended;

  const today = dateOf(nowIso);
  const legIndex = activeLeg(tripCard.legs, nowIso, today);
  if (legIndex >= 0) return travelCard(source, tripCard, legIndex, nowIso);

  const { start, end } = tripRange(source, tripCard);
  if (start && diffDays(today, start) < 0) return countdownCard(source, tripCard, start, today, nowIso);
  if (end && diffDays(today, end) > 0) return ended;

  const day = tripCard.days.find((d) => d.date === today);
  if (day && day.slots.length > 0) return tourCard(source, tripCard, today, nowIso);
  return card('free', '今天自由活动', ['今天没有安排', '在酒店好好休息'], { date: today });
}

/**
 * 取某个常见问题在某天的答案：先找这一天的，再找不分日期的，再找之后最近一天的，最后取最后一条。
 * 例如行程开始前问“几点出门”，得到去程那天的答案。
 */
export function pickFaq(faq: readonly TripCardFaq[], id: string, date: string): TripCardFaq | undefined {
  const list = faq.filter((f) => f.id === id);
  return (
    list.find((f) => f.date === date) ??
    list.find((f) => f.date === undefined) ??
    list.filter((f) => f.date !== undefined && f.date > date).sort((a, b) => (a.date! < b.date! ? -1 : 1))[0] ??
    list.at(-1)
  );
}
