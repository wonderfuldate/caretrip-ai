// Feature: xiaoxing-elder-travel, Property 13: 接站消息要素完整
// For any 包含接站安排的方案，生成的接站消息都包含长辈称呼、车次或航班、预计到达时间、接站点、照顾要点和主联系人电话。
// **Validates: Requirements 9.3**
//
// 做法：以 test-card.ts 的演示行程卡输入（server/data 的真实数据和演示方案）为底，随机改动：
// - 出行长辈 1～2 位：称呼、姓名、手机号、会讲的方言随机，主联系人随机指定一位；
// - 去程：从演示数据中出发地到目的地的车次和航班里随机挑一个（席别或舱位随机，时刻用 scheduleOn 排在去程日期）；
// - 接站：接站专车或家人接站，接站人、电话（可无）、接站点随机；接站时间为去程到达时间，或推后若干分钟（晚点后推后接站）；
// - 画像：表单生成的语言和同行条目，加上 0～5 条随机的回答或推断条目（行动、听力视力、行李、语言、健康、作息），
//   因此也可能没有一条照顾相关的条目。
// 用 compileTripCard 编译后检查 pickupMessage：发给接站人；包含每位长辈的称呼、车次或航班号、预计到达时刻、接站点、
// 照顾要点（画像中行动、听力视力、行李和非表单语言条目的原文，行动不便时请在电梯出口等；没有这些条目时为通用的照顾提醒），
// 以及主联系人的称呼和电话。
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { addMinutes, timeOf } from '../../shared/time';
import { profileFromTripRequest } from '../../shared/trip-request';
import type { CareDimension, Elder, Leg, Plan, ProfileItem, TripRequest } from '../../shared/types';
import { scheduleOn } from '../dataset';
import { loadRealDataset } from '../orders/test-plan';
import { STATION_BUFFER_MIN } from '../planner/assemble';
import { compileTripCard } from './compile';
import { demoTripCardInput } from './test-card';

const RUNS = { numRuns: 100 };

const ds = loadRealDataset();
const base = demoTripCardInput(ds);
const DEPART_DATE = base.request.departDate;
const ORIGIN = base.request.origin;
const DESTINATION = base.plan.destination;
const basePickup = base.plan.pickup!;
const baseOutbound = base.plan.legs.find((l) => l.direction === 'outbound')!;

const station = (id: string) => ds.getStation(id)!;
const onRoute = (fromId: string, toId: string) => station(fromId).city === ORIGIN && station(toId).city === DESTINATION;

const trains = ds.data.trains.filter((t) => onRoute(t.fromStationId, t.toStationId) && t.seatClasses.length > 0);
const flights = ds.data.flights.filter((f) => onRoute(f.fromAirportId, f.toAirportId) && f.cabins.length > 0);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------------------
// 生成器
// ---------------------------------------------------------------------------

/** 11 位手机号 */
const phoneArb = fc
  .tuple(fc.integer({ min: 3, max: 9 }), fc.integer({ min: 0, max: 999_999_999 }))
  .map(([second, rest]) => `1${second}${String(rest).padStart(9, '0')}`);

const TITLE_PAIRS = [
  ['妈妈', '爸爸'],
  ['奶奶', '爷爷'],
  ['外婆', '外公'],
  ['姨妈', '姨父'],
] as const;
const NAMES = ['陈秀英', '林国强', '王桂兰', '李建华', '张淑芬', '刘德明'] as const;

/** 1～2 位长辈，恰好一位主联系人 */
const eldersArb: fc.Arbitrary<Elder[]> = fc
  .record({
    titles: fc.constantFrom(...TITLE_PAIRS),
    count: fc.integer({ min: 1, max: 2 }),
    names: fc.uniqueArray(fc.constantFrom(...NAMES), { minLength: 2, maxLength: 2 }),
    phones: fc.uniqueArray(phoneArb, { minLength: 2, maxLength: 2 }),
    dialects: fc.array(fc.constantFrom('yue', 'cmn', '潮汕话'), { minLength: 2, maxLength: 2 }),
    reversed: fc.boolean(),
    primary: fc.integer({ min: 0, max: 1 }),
  })
  .map(({ titles, count, names, phones, dialects, reversed, primary }) => {
    const ordered = reversed ? [titles[1], titles[0]] : [titles[0], titles[1]];
    return ordered.slice(0, count).map(
      (title, i): Elder => ({
        id: `elder-${i + 1}`,
        title,
        name: names[i]!,
        phone: phones[i]!,
        dialect: dialects[i]!,
        isPrimary: i === primary % count,
      }),
    );
  });

const trainLegArb: fc.Arbitrary<Leg> = fc.constantFrom(...trains).chain((t) =>
  fc.constantFrom(...t.seatClasses).map(
    (c): Leg => ({
      id: baseOutbound.id,
      direction: 'outbound',
      mode: 'train',
      productId: t.id,
      fromId: t.fromStationId,
      toId: t.toStationId,
      ...scheduleOn(t, DEPART_DATE),
      seatClass: c.code,
      fromName: station(t.fromStationId).name,
      toName: station(t.toStationId).name,
      carrier: t.trainModel,
      durationMin: t.durationMin,
      seatClassName: c.name,
      price: c.price,
    }),
  ),
);

const flightLegArb: fc.Arbitrary<Leg> = fc.constantFrom(...flights).chain((f) =>
  fc.constantFrom(...f.cabins).map(
    (c): Leg => ({
      id: baseOutbound.id,
      direction: 'outbound',
      mode: 'flight',
      productId: f.id,
      fromId: f.fromAirportId,
      toId: f.toAirportId,
      ...scheduleOn(f, DEPART_DATE),
      seatClass: c.code,
      fromName: station(f.fromAirportId).name,
      toName: station(f.toAirportId).name,
      fromTerminal: f.fromTerminal,
      toTerminal: f.toTerminal,
      carrier: f.airline,
      durationMin: f.durationMin,
      seatClassName: c.name,
      price: c.price,
    }),
  ),
);

const outboundArb = fc.oneof(trainLegArb, flightLegArb);

const MEET_POINTS = [
  basePickup.meetPoint,
  '北京西站北出口（出站后右手边的接站区）',
  '北京西站北广场 P2 停车场 B 区',
  '大兴机场到达层 3 号门',
  '首都机场 T3 到达层 5 号门外',
] as const;

const pickupArb = (leg: Leg): fc.Arbitrary<NonNullable<Plan['pickup']>> =>
  fc
    .record({
      type: fc.constantFrom<'car' | 'family'>('car', 'family'),
      name: fc.constantFrom('张师傅', '李师傅', '表哥小王', '舅舅'),
      phone: fc.option(phoneArb, { nil: undefined }),
      meetPoint: fc.constantFrom(...MEET_POINTS),
      /** 推后接站的分钟数（0 为按原到达时间接站） */
      pushMin: fc.oneof({ arbitrary: fc.constant(0), weight: 3 }, { arbitrary: fc.integer({ min: 5, max: 240 }), weight: 1 }),
    })
    .map(({ type, name, phone, meetPoint, pushMin }) => ({
      type,
      name,
      ...(phone !== undefined ? { phone } : {}),
      meetPoint,
      meetAt: addMinutes(leg.arriveAt, pushMin),
      ...(type === 'car' ? { serviceId: basePickup.serviceId!, car: { ...basePickup.car! } } : {}),
    }));

/** 画像条目的候选：照顾要点相关的维度（行动、听力视力、行李、语言）和无关的维度（健康、作息） */
const CARE_POOL: readonly { dimension: CareDimension; text: string }[] = [
  { dimension: 'mobility', text: '膝盖不好，爬不了台阶' },
  { dimension: 'mobility', text: '腿脚不太方便，要拄拐杖' },
  { dimension: 'hearingVision', text: '耳朵有点背，说话要大声一点' },
  { dimension: 'hearingVision', text: '眼睛不好，看不清小字' },
  { dimension: 'luggage', text: '带了两个大箱子' },
  { dimension: 'language', text: '只会讲粤语，普通话听不太懂' },
  { dimension: 'health', text: '有高血压，每天早晚吃降压药' },
  { dimension: 'routine', text: '每天都要午睡' },
];

const careItemsArb = fc.array(
  fc.record({
    pick: fc.nat({ max: CARE_POOL.length - 1 }),
    elder: fc.nat({ max: 1 }),
    source: fc.constantFrom<ProfileItem['source']>('answer', 'inferred'),
  }),
  { maxLength: 5 },
);

const caseArb = fc
  .record({ elders: eldersArb, outbound: outboundArb, care: careItemsArb })
  .chain(({ elders, outbound, care }) => pickupArb(outbound).map((pickup) => ({ elders, outbound, care, pickup })))
  .map(({ elders, outbound, care, pickup }) => {
    const request: TripRequest = {
      ...structuredClone(base.request),
      elders,
      pickup: pickup.type === 'family' ? { type: 'family', name: pickup.name, ...(pickup.phone ? { phone: pickup.phone } : {}) } : { type: 'car' },
    };
    const homeToStation = request.homeToStationMin ?? 60;
    const plan: Plan = {
      ...structuredClone(base.plan),
      travelers: elders.length,
      legs: base.plan.legs.map((l) => (l.direction === 'outbound' ? outbound : structuredClone(l))),
      leaveAt: addMinutes(outbound.departAt, -(homeToStation + STATION_BUFFER_MIN[outbound.mode])),
      pickup,
    };
    const profile: ProfileItem[] = [
      ...profileFromTripRequest(request),
      ...care.map((c, i): ProfileItem => ({
        id: `care-${i}`,
        elderId: elders[c.elder % elders.length]!.id,
        ...CARE_POOL[c.pick]!,
        source: c.source,
      })),
    ];
    return { ...base, request, plan, profile };
  });

/** 照顾要点要写进接站消息的画像条目：行动、听力视力、行李，以及不是表单自动生成的语言条目 */
const isPickupCare = (p: ProfileItem) =>
  p.dimension === 'mobility' || p.dimension === 'hearingVision' || p.dimension === 'luggage' || (p.dimension === 'language' && p.source !== 'form');

// ---------------------------------------------------------------------------
// Property 13
// ---------------------------------------------------------------------------

describe('Property 13: 接站消息要素完整', () => {
  it('前提：演示数据中有出发地到目的地的车次和航班', () => {
    expect(trains.length).toBeGreaterThan(0);
    expect(flights.length).toBeGreaterThan(0);
  });

  it('有接站安排时，消息包含长辈称呼、车次或航班、预计到达时间、接站点、照顾要点和主联系人电话', () => {
    fc.assert(
      fc.property(caseArb, (input) => {
        const { plan, request, profile } = input;
        const pickup = plan.pickup!;
        const outbound = plan.legs.find((l) => l.direction === 'outbound')!;
        const msg = compileTripCard(input).pickupMessage;

        expect(msg).toBeDefined();
        expect(msg!.to).toBe(pickup.name);
        const text = msg!.text;

        // 长辈称呼
        for (const e of request.elders) expect(text).toContain(e.title);
        // 车次或航班
        expect(text).toContain(outbound.productId);
        // 预计到达时间（接站时间：按原到达时间，或推后后的时间）
        expect(text).toContain(`预计 ${timeOf(pickup.meetAt)}`);
        // 接站点
        expect(text).toContain(pickup.meetPoint);
        // 照顾要点
        expect(text).toContain('照顾要点');
        const cares = profile.filter(isPickupCare);
        for (const p of cares) expect(text).toContain(p.text);
        if (cares.some((p) => p.dimension === 'mobility')) expect(text).toContain('请在电梯出口等');
        if (cares.length === 0) expect(text).toContain('请帮忙拿一下行李');
        // 主联系人的称呼和电话（在同一句中）
        const primary = request.elders.find((e) => e.isPrimary)!;
        expect(text).toContain(primary.phone);
        expect(text).toMatch(new RegExp(`主联系人[^。]*${escapeRe(primary.title)}[^。]*${primary.phone}`));
      }),
      RUNS,
    );
  });
});
