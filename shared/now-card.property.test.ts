// Feature: xiaoxing-elder-travel, Property 12: 行程卡首屏随时钟切换
// For any 行程卡和演示时钟，时钟落在某段大交通的出发日时，首屏显示这段大交通的信息和当前陪行步骤；
// 落在游玩日时，首屏显示当天的每日行程。
// **Validates: Requirements 11.1, 17.1**
//
// 做法：以 server/demo/test-fixture.ts 的 makeTripCard / legGuide 为底，随机生成行程卡：
// - 去程（必有）和返程（可有可无）：高铁或飞机、出发日期和时刻、车程（可能跨夜）、出门提前量、晚点分钟数、
//   陪行进度 current（0～6，6 为本段完成）；两段在 legs 中的先后随机；返程出发日晚于去程（含晚点）的到达日；
// - 游玩日：去程到达日之后、返程出发日之前的若干天，每天 0～5 项安排（都有开始和结束时间、互不重叠，
//   景点的出门时间不早于上一项结束），在 slots 中的顺序随机打乱；乘车日也可能带吃药安排，用来检查乘车日优先显示大交通；
// - 可能有一条晚点提示（delayNotice，可能已与接站人会合），少数行程卡已标记 tripEnded；
// - 演示时钟：偏向出发日和游玩日，也覆盖行程前后、跨夜到达日和空闲日，时刻在当天随机。
// 断言分情况（selectNowCard 的规则见 shared/now-card.ts）：
// - tripEnded：显示“旅途结束”；
// - 出发日（跨夜车程还没走完时的到达日也算）：显示这段大交通——本段未完成时为当前陪行步骤（标题、播报、出发时间、
//   车次或航班、座位，晚点时的预计到达），完成后为接站或回家；晚点提示只会是这段的；
// - 游玩日：显示当天第一项还没结束的安排（当前或下一项：时间、地点、怎么去、入园方式），都结束了显示“今天的安排都完成了”；
//   当天没有安排时显示自由活动。
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { legGuide, makeTripCard } from '../server/demo/test-fixture';
import { selectNowCard, type NowCard } from './now-card';
import { addDays, addMinutes, dateOf, diffDays, fromMinutes, timeOf, toIso, toMinutes } from './time';
import type { DayPlan, DelayNotice, LegGuide, Slot, TripCard } from './types';

const RUNS = { numRuns: 100 };

/** 一天中最后一分钟（23:59） */
const LAST_MIN = 23 * 60 + 59;

const info = (c: NowCard, label: string) => c.keyInfo.find((k) => k.label === label)?.value;

/** 晚点后的到达时间 */
const arrivalOf = (l: LegGuide) => addMinutes(l.arriveAt, l.delayMin);

// ---------------------------------------------------------------------------
// 生成器：大交通
// ---------------------------------------------------------------------------

interface LegSpec {
  mode: LegGuide['mode'];
  /** 出发时刻（当天零点起的分钟数，06:00～22:59） */
  departMin: number;
  /** 车程（分钟），可能跨夜 */
  durationMin: number;
  /** 出门比出发早多少分钟 */
  leadMin: number;
  delayMin: number;
  current: number;
}

const legSpecArb: fc.Arbitrary<LegSpec> = fc.record({
  mode: fc.constantFrom<LegGuide['mode']>('train', 'flight'),
  departMin: fc.integer({ min: 6 * 60, max: 22 * 60 + 59 }),
  durationMin: fc.integer({ min: 60, max: 15 * 60 }),
  leadMin: fc.integer({ min: 30, max: 180 }),
  delayMin: fc.oneof({ arbitrary: fc.constant(0), weight: 3 }, { arbitrary: fc.integer({ min: 1, max: 180 }), weight: 1 }),
  current: fc.integer({ min: 0, max: 6 }),
});

/** legId 含 back 时为返程（与 legGuide 一致） */
function makeLeg(legId: string, date: string, s: LegSpec): LegGuide {
  const outbound = !legId.includes('back');
  const departAt = toIso(date, fromMinutes(s.departMin));
  return {
    ...legGuide(legId, s.current),
    mode: s.mode,
    productId: s.mode === 'train' ? (outbound ? 'G80' : 'G79') : outbound ? 'CZ3101' : 'CZ3106',
    departAt,
    arriveAt: addMinutes(departAt, s.durationMin),
    leaveAt: addMinutes(departAt, -s.leadMin),
    seatText: s.mode === 'train' ? '2 车 6C、6D' : '32C、32D',
    delayMin: s.delayMin,
  };
}

// ---------------------------------------------------------------------------
// 生成器：每日安排
// ---------------------------------------------------------------------------

type NonAttraction = Exclude<Slot['kind'], 'attraction'>;

const SLOT_TEXT: Readonly<Record<NonAttraction, string>> = {
  meal: '午饭，软烂清淡',
  rest: '回酒店午睡',
  medicine: '爸爸吃降压药',
  transit: '坐车去下一个地方',
  hotel: '回酒店休息',
  free: '自由活动',
};

const ATTRACTIONS = ['故宫博物院', '八达岭长城', '颐和园', '天坛公园'] as const;

const slotSpecArb = fc.record({
  kind: fc.oneof(
    { arbitrary: fc.constant<Slot['kind']>('attraction'), weight: 2 },
    { arbitrary: fc.constantFrom<Slot['kind']>('meal', 'rest', 'medicine', 'transit', 'hotel', 'free'), weight: 3 },
  ),
  /** 与上一项结束之间的空档（景点从出门算起） */
  gap: fc.integer({ min: 0, max: 120 }),
  /** 景点的当地交通分钟数（0 表示没有当地交通） */
  transport: fc.integer({ min: 0, max: 90 }),
  duration: fc.integer({ min: 10, max: 180 }),
  name: fc.constantFrom(...ATTRACTIONS),
  /** 在 slots 中的位置（用来打乱顺序） */
  order: fc.nat({ max: 100 }),
});
type SlotSpec = typeof slotSpecArb extends fc.Arbitrary<infer T> ? T : never;

/** 按时间先后排开一天的安排（互不重叠，超过 23:59 的不要），再按 order 打乱在数组中的顺序 */
function buildSlots(firstMin: number, specs: readonly SlotSpec[]): Slot[] {
  const placed: { slot: Slot; order: number; i: number }[] = [];
  let cursor = firstMin;
  for (const s of specs) {
    const from = cursor + s.gap;
    const start = s.kind === 'attraction' ? from + s.transport : from;
    const end = start + s.duration;
    if (end > LAST_MIN) break;
    const slot: Slot =
      s.kind === 'attraction'
        ? {
            start: fromMinutes(start),
            end: fromMinutes(end),
            kind: 'attraction',
            attractionId: 'spot',
            text: `游览${s.name}`,
            attractionName: s.name,
            ...(s.transport > 0 ? { localTransport: { mode: '打车', minutes: s.transport, cost: 30 } } : {}),
            entryMethod: '刷身份证入园',
          }
        : { start: fromMinutes(start), end: fromMinutes(end), kind: s.kind, text: SLOT_TEXT[s.kind as NonAttraction] };
    placed.push({ slot, order: s.order, i: placed.length });
    cursor = end;
  }
  return placed.sort((a, b) => a.order - b.order || a.i - b.i).map((p) => p.slot);
}

const daySlotsArb: fc.Arbitrary<Slot[]> = fc
  .record({ firstMin: fc.integer({ min: 5 * 60, max: 10 * 60 }), specs: fc.array(slotSpecArb, { maxLength: 5 }) })
  .map(({ firstMin, specs }) => buildSlots(firstMin, specs));

/** 乘车日方案中的吃药安排（没有结束时间，与真实方案一致） */
const medicine = (start: string): Slot => ({ start, kind: 'medicine', text: '爸爸吃降压药' });

// ---------------------------------------------------------------------------
// 生成器：行程卡和演示时钟
// ---------------------------------------------------------------------------

interface Scenario {
  tripCard: TripCard;
  /** 出发日（去程、返程） */
  legDates: string[];
  /** 有 days 条目的游玩日 */
  tourDates: string[];
  /** 行程前两天到行程后一天的每一天 */
  allDates: string[];
}

const scenarioArb: fc.Arbitrary<Scenario> = fc
  .record({
    startOffset: fc.integer({ min: 0, max: 30 }),
    out: legSpecArb,
    ret: fc.option(legSpecArb, { nil: undefined }),
    tourDays: fc.array(daySlotsArb, { maxLength: 4 }),
    /** 游玩日和返程之间空出的天数 */
    gapDays: fc.integer({ min: 0, max: 1 }),
    medicineOnTravelDays: fc.record({ out: fc.boolean(), ret: fc.boolean() }),
    swap: fc.boolean(),
    tripEnded: fc.oneof({ arbitrary: fc.constant(false), weight: 9 }, { arbitrary: fc.constant(true), weight: 1 }),
    notice: fc.option(
      fc.record({ onReturn: fc.boolean(), kind: fc.constantFrom<DelayNotice['kind']>('comfort', 'pickup'), ready: fc.boolean(), met: fc.boolean() }),
      { nil: undefined },
    ),
  })
  .map((g): Scenario => {
    const d0 = addDays('2026-10-20', g.startOffset);
    const outLeg = makeLeg('leg-out', d0, g.out);
    const tourStart = addDays(dateOf(arrivalOf(outLeg)), 1);
    const tourDates = g.tourDays.map((_, i) => addDays(tourStart, i));
    const retDate = addDays(tourStart, g.tourDays.length + g.gapDays);
    const retLeg = g.ret ? makeLeg('leg-back', retDate, g.ret) : undefined;
    const legs = retLeg ? (g.swap ? [retLeg, outLeg] : [outLeg, retLeg]) : [outLeg];

    const days: DayPlan[] = [
      ...(g.medicineOnTravelDays.out ? [{ date: d0, title: '去北京', slots: [medicine('08:00'), medicine('20:00')] }] : []),
      ...g.tourDays.map((slots, i) => ({ date: tourDates[i]!, title: `第 ${i + 1} 个游玩日`, slots })),
      ...(retLeg && g.medicineOnTravelDays.ret ? [{ date: retDate, title: '回广州', slots: [medicine('08:00')] }] : []),
    ];

    let delayNotice: DelayNotice | undefined;
    if (g.notice) {
      const target = g.notice.onReturn && retLeg ? retLeg : outLeg;
      if (g.notice.met) target.metAt = arrivalOf(target);
      const text = '晚点了，坐着休息，不用着急';
      delayNotice = {
        id: `delay-${target.legId}`,
        kind: g.notice.kind,
        legId: target.legId,
        at: target.departAt,
        delayMin: target.delayMin,
        arriveAt: arrivalOf(target),
        mandarin: text,
        dialect: `${text}（粤语）`,
        ready: g.notice.ready,
      };
    }

    const tripCard = makeTripCard({ legs, days, reminders: [], tripEnded: g.tripEnded, ...(delayNotice ? { delayNotice } : {}) });
    const last = [...legs.map((l) => dateOf(arrivalOf(l))), ...days.map((d) => d.date)].sort().at(-1)!;
    const allDates: string[] = [];
    for (let d = addDays(d0, -2); diffDays(d, last) <= 1; d = addDays(d, 1)) allDates.push(d);
    return { tripCard, legDates: legs.map((l) => dateOf(l.departAt)), tourDates, allDates };
  });

const caseArb = scenarioArb.chain((sc) =>
  fc
    .record({
      date: fc.oneof(
        { arbitrary: fc.constantFrom(...sc.legDates), weight: 2 },
        { arbitrary: fc.constantFrom(...(sc.tourDates.length > 0 ? sc.tourDates : sc.legDates)), weight: 2 },
        { arbitrary: fc.constantFrom(...sc.allDates), weight: 1 },
      ),
      minute: fc.integer({ min: 0, max: LAST_MIN }),
    })
    .map(({ date, minute }) => ({ sc, now: toIso(date, fromMinutes(minute)) })),
);

// ---------------------------------------------------------------------------
// 断言
// ---------------------------------------------------------------------------

/** 显示的是第 i 段大交通：本段未完成时为当前陪行步骤，完成后为接站或回家 */
function expectLegCard(card: NowCard, tripCard: TripCard, i: number): void {
  const leg = tripCard.legs[i]!;
  expect(card.legIndex).toBe(i);
  expect(card.date).toBe(dateOf(leg.departAt));
  expect(card.slotIndex).toBeUndefined();
  if (leg.current < leg.steps.length) {
    const step = leg.steps[leg.current]!;
    expect(card.kind).toBe('travel');
    expect(card.stepIndex).toBe(leg.current);
    expect(card.title).toBe(`第 ${leg.current + 1} 步：${step.title}`);
    expect(card.speakMandarin).toBe(step.mandarin);
    expect(info(card, '出发时间')).toBe(timeOf(leg.departAt));
    expect(info(card, leg.mode === 'train' ? '车次' : '航班')).toBe(leg.productId);
    expect(info(card, '座位')).toBe(leg.seatText);
    expect(info(card, '预计到达')).toBe(leg.delayMin > 0 ? timeOf(arrivalOf(leg)) : undefined);
  } else {
    expect(card.kind).toBe('afterTravel');
    expect(card.stepIndex).toBe(leg.steps.length);
  }
  // 晚点提示只会是这段大交通的
  if (card.notice) expect(tripCard.delayNotice?.legId).toBe(leg.legId);
}

/** 显示的是当天的安排：第一项还没结束的安排（当前或下一项） */
function expectDayCard(card: NowCard, day: DayPlan, now: string): void {
  expect(card.date).toBe(day.date);
  expect(card.legIndex).toBeUndefined();
  expect(card.stepIndex).toBeUndefined();
  expect(card.notice).toBeUndefined();
  if (day.slots.length === 0) {
    expect(card.kind).toBe('free');
    return;
  }
  expect(card.kind).toBe('tour');
  const nowMin = toMinutes(timeOf(now));
  const expected = [...day.slots].sort((a, b) => toMinutes(a.start) - toMinutes(b.start)).find((s) => toMinutes(s.end!) > nowMin);
  if (!expected) {
    expect(card.title).toBe('今天的安排都完成了');
    expect(card.slotIndex).toBeUndefined();
    return;
  }
  expect(card.slotIndex).toBe(day.slots.indexOf(expected));
  expect(info(card, '时间')).toBe(`${expected.start}～${expected.end}`);
  if (expected.kind === 'attraction') {
    expect(card.title).toBe(`今天去${expected.attractionName}`);
    expect(info(card, '地点')).toBe(expected.attractionName);
    expect(info(card, '入园方式')).toBe(expected.entryMethod);
    expect(info(card, '怎么去')).toBe(expected.localTransport ? `打车，大约 ${expected.localTransport.minutes} 分钟` : undefined);
  } else {
    expect(card.lines[0]).toContain(expected.start);
    expect(card.lines[0]).toContain(expected.text);
  }
}

describe('Property 12: 行程卡首屏随时钟切换', () => {
  it('出发日显示这段大交通和当前陪行步骤，游玩日显示当天的当前或下一项安排', () => {
    fc.assert(
      fc.property(caseArb, ({ sc, now }) => {
        const { tripCard } = sc;
        const card = selectNowCard({ tripCard }, now);
        const today = dateOf(now);

        if (tripCard.tripEnded) {
          expect(card.kind).toBe('ended');
          return;
        }

        // 出发日：这段大交通（生成器保证同一天最多一段出发，且出发日没有别的跨夜车程）
        const departing = tripCard.legs.findIndex((l) => dateOf(l.departAt) === today);
        if (departing >= 0) {
          expectLegCard(card, tripCard, departing);
          return;
        }
        // 跨夜车程走完前的到达日也算这段大交通的乘车日
        const overnight = tripCard.legs.findIndex(
          (l) =>
            l.current >= 1 &&
            l.current < l.steps.length &&
            diffDays(today, dateOf(l.departAt)) > 0 &&
            diffDays(today, dateOf(arrivalOf(l))) <= 0,
        );
        if (overnight >= 0) {
          expectLegCard(card, tripCard, overnight);
          return;
        }

        // 游玩日：当天的安排
        const day = tripCard.days.find((d) => d.date === today);
        if (day) expectDayCard(card, day, now);
      }),
      RUNS,
    );
  });
});
