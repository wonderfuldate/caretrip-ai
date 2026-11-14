// Feature: xiaoxing-elder-travel, Property 1: 出门时间计算；Property 3: 分项价格与合计；Property 4: 超出预算提示
//
// Property 1：For any 出发时间、从家到站时间（含未填写）和大交通方式，建议出门时间都等于出发时间减去从家到站时间
//   （未填写时取 60 分钟）再减去预留时间（高铁 60 分钟、飞机 120 分钟），并且只有未填写时才标记为按默认值估算。
// Property 3：For any 由数据集实体组成的方案，每个分项都能在数据集中找到对应实体，分项金额等于单价乘以数量
//   （按人数、晚数或次数），合计等于全部分项金额之和。
// Property 4：For any 方案合计和预算，当且仅当合计大于预算时出现超预算提示，提示的金额等于合计减去预算。
//
// 测试对象是 assemble.ts 导出的纯函数 computeLeaveTime、priceLineItems、sumLineItems、overBudgetOf；
// Property 3 的实体全部从 server/data 的真实演示数据中随机挑选。
// **Validates: Requirements 2.8, 3.2, 3.6, 6.2, 6.7, 8.1**
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fullTicketPriceOn, loadDatasetFromDir, type MobilityAid } from '../dataset';
import { addDays, dateOf, diffMinutes, fromEpochMs, isValidIso, timeOf, toEpochMs, toMinutes } from '../../shared/time';
import type { LineItem, Mode } from '../../shared/types';
import { computeLeaveTime, overBudgetOf, priceLineItems, round2, sumLineItems, type PricingInput } from './assemble';

const NUM_RUNS = 100;
const DATA_DIR = fileURLToPath(new URL('../data', import.meta.url));
const ds = loadDatasetFromDir(DATA_DIR);

// ---------------------------------------------------------------------------
// Property 1: 出门时间计算
// ---------------------------------------------------------------------------

/** 需求 3.6 规定的预留时间（分钟），独立于源码中的常量 */
const BUFFER_MIN: Record<Mode, number> = { train: 60, flight: 120 };
const DEFAULT_HOME_MIN = 60;

const YEAR_START_MS = toEpochMs('2026-01-01T00:00:00+08:00');
const MINUTES_IN_2026 = 365 * 24 * 60;

/** 2026 年内任意整分钟的北京时间 ISO */
const anyMinuteIn2026 = fc
  .integer({ min: 0, max: MINUTES_IN_2026 - 1 })
  .map((m) => fromEpochMs(YEAR_START_MS + m * 60_000));

/** 2026 年内某天凌晨 00:00～06:59 的出发时间，最长提前 300 + 120 分钟时一定会跨到前一天 */
const earlyMorningIn2026 = fc
  .tuple(fc.integer({ min: 0, max: 364 }), fc.integer({ min: 0, max: 7 * 60 - 1 }))
  .map(([d, m]) => fromEpochMs(YEAR_START_MS + d * 86_400_000 + m * 60_000));

const departAtArb = fc.oneof(anyMinuteIn2026, earlyMorningIn2026);
const modeArb = fc.constantFrom<Mode>('train', 'flight');
const homeToStationArb = fc.option(fc.integer({ min: 5, max: 300 }), { nil: undefined });

describe('Property 1: 出门时间计算', () => {
  it('出门时间 = 出发时间 − 从家到站时间（未填 60 分钟）− 预留时间；只有未填写时标记为默认值', () => {
    fc.assert(
      fc.property(departAtArb, modeArb, homeToStationArb, (departAt, mode, home) => {
        const r = computeLeaveTime(departAt, mode, home);
        const offset = (home ?? DEFAULT_HOME_MIN) + BUFFER_MIN[mode];

        expect(isValidIso(r.leaveAt)).toBe(true);
        expect(r.leaveAt.endsWith('+08:00')).toBe(true);
        expect(diffMinutes(departAt, r.leaveAt)).toBe(offset);
        expect(r.defaulted).toBe(home === undefined);

        // 跨天：提前量最多 420 分钟，出发时刻早于提前量时落在前一天，否则同一天
        const crossesDay = toMinutes(timeOf(departAt)) < offset;
        expect(dateOf(r.leaveAt)).toBe(crossesDay ? addDays(dateOf(departAt), -1) : dateOf(departAt));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 3: 分项价格与合计
// ---------------------------------------------------------------------------

type PricingLeg = PricingInput['legs'][number];
type Direction = PricingLeg['direction'];

const stationName = (id: string): string => ds.getStation(id)!.name;

const trainsWithSeats = ds.data.trains.filter((t) => t.seatClasses.some((c) => c.available));
const flightsWithSeats = ds.data.flights.filter((f) => f.cabins.some((c) => c.available));
const hotelsWithRooms = ds.data.hotels.filter((h) => h.roomTypes.some((r) => r.available));

const trainLegArb = (direction: Direction): fc.Arbitrary<PricingLeg> =>
  fc.constantFrom(...trainsWithSeats).chain((t) =>
    fc.constantFrom(...t.seatClasses.filter((c) => c.available)).map((c) => ({
      direction,
      mode: 'train' as const,
      productId: t.id,
      fromName: stationName(t.fromStationId),
      toName: stationName(t.toStationId),
      seatClassName: c.name,
      price: c.price,
    })),
  );

const flightLegArb = (direction: Direction): fc.Arbitrary<PricingLeg> =>
  fc.constantFrom(...flightsWithSeats).chain((f) =>
    fc.constantFrom(...f.cabins.filter((c) => c.available)).map((c) => ({
      direction,
      mode: 'flight' as const,
      productId: f.id,
      fromName: stationName(f.fromAirportId),
      toName: stationName(f.toAirportId),
      seatClassName: c.name,
      price: c.price,
    })),
  );

const legArb = (direction: Direction) => fc.oneof(trainLegArb(direction), flightLegArb(direction));

/** 去程必有，返程可有可无 */
const legsArb = fc
  .tuple(legArb('outbound'), fc.option(legArb('return'), { nil: undefined }))
  .map(([out, ret]) => (ret ? [out, ret] : [out]));

const ELDER_TITLES = ['妈妈', '爸爸'] as const;

/** 1～2 位长辈，年龄 50～90 或未填 */
const eldersArb = fc
  .array(fc.option(fc.integer({ min: 50, max: 90 }), { nil: undefined }), { minLength: 1, maxLength: 2 })
  .map((ages) => ages.map((age, i) => ({ title: ELDER_TITLES[i]!, ...(age !== undefined ? { age } : {}) })));

const hotelArb: fc.Arbitrary<NonNullable<PricingInput['hotel']>> = fc.constantFrom(...hotelsWithRooms).chain((h) =>
  fc
    .record({
      room: fc.constantFrom(...h.roomTypes.filter((r) => r.available)),
      nights: fc.integer({ min: 1, max: 6 }),
      rooms: fc.integer({ min: 1, max: 2 }),
    })
    .map(({ room, nights, rooms }) => ({
      hotelId: h.id,
      name: h.name,
      roomName: room.name,
      pricePerNight: room.price,
      nights,
      rooms,
    })),
);

const dateIn2026 = fc.integer({ min: 0, max: 364 }).map((n) => addDays('2026-01-01', n));

const visitArb: fc.Arbitrary<PricingInput['visits'][number]> = fc.constantFrom(...ds.data.attractions).chain((a) =>
  fc.record({
    attraction: fc.constant(a),
    date: dateIn2026,
    aids: fc.subarray<MobilityAid>([...a.mobilityAids]),
  }),
);

const servicesArb = fc.subarray([...ds.data.services], { maxLength: 4 });

const aiServiceArb = fc
  .constantFrom(...ds.data.packages)
  .map((p) => ({ packageId: p.id, name: p.name, fee: p.aiServiceFee }));

const pricingInputArb: fc.Arbitrary<PricingInput> = fc
  .record({
    elders: eldersArb,
    legs: legsArb,
    hotel: fc.option(hotelArb, { nil: undefined }),
    visits: fc.array(visitArb, { maxLength: 4 }),
    services: servicesArb,
    aiService: aiServiceArb,
  })
  .map(({ hotel, ...rest }) => ({ ...rest, ...(hotel ? { hotel } : {}) }));

/** 某景点某天可能的门票单价：全价、半价、免票、各档优惠价 */
function possibleTicketPrices(attractionId: string, date: string): number[] {
  const a = ds.getAttraction(attractionId)!;
  const full = fullTicketPriceOn(a, date);
  const fixed = a.ticket.senior.flatMap((r) => (r.discount === 'fixed' && r.fixedPrice !== undefined ? [r.fixedPrice] : []));
  return [full, round2(full / 2), 0, ...fixed];
}

/** 分项的 refId 能在数据集中找到对应实体，单价与实体的价格一致 */
function expectEntityFor(item: LineItem, input: PricingInput): void {
  switch (item.category) {
    case 'train': {
      const t = ds.getTrain(item.refId);
      expect(t, `车次 ${item.refId}`).toBeDefined();
      expect(t!.seatClasses.some((c) => c.available && c.price === item.unitPrice)).toBe(true);
      break;
    }
    case 'flight': {
      const f = ds.getFlight(item.refId);
      expect(f, `航班 ${item.refId}`).toBeDefined();
      expect(f!.cabins.some((c) => c.available && c.price === item.unitPrice)).toBe(true);
      break;
    }
    case 'hotel': {
      const h = ds.getHotel(item.refId);
      expect(h, `酒店 ${item.refId}`).toBeDefined();
      expect(h!.roomTypes.some((r) => r.available && r.price === item.unitPrice)).toBe(true);
      break;
    }
    case 'ticket': {
      const a = ds.getAttraction(item.refId);
      expect(a, `景点 ${item.refId}`).toBeDefined();
      expect(item.date).toBeDefined();
      expect(input.visits.some((v) => v.attraction.id === item.refId && v.date === item.date)).toBe(true);
      expect(possibleTicketPrices(item.refId, item.date!)).toContain(item.unitPrice);
      break;
    }
    case 'aid': {
      const a = ds.getAttraction(item.refId);
      expect(a, `景点 ${item.refId}`).toBeDefined();
      expect(a!.mobilityAids.some((m) => m.price === item.unitPrice)).toBe(true);
      break;
    }
    case 'service':
    case 'car': {
      const s = ds.getService(item.refId);
      expect(s, `服务 ${item.refId}`).toBeDefined();
      expect(item.category).toBe(s!.type === 'car' ? 'car' : 'service');
      expect(item.unitPrice).toBe(s!.price);
      break;
    }
    case 'aiService': {
      const p = ds.getPackage(item.refId);
      expect(p, `套餐 ${item.refId}`).toBeDefined();
      expect(item.unitPrice).toBe(p!.aiServiceFee);
      break;
    }
  }
}

describe('Property 3: 分项价格与合计', () => {
  it('前提：演示数据中有可用的车次、航班、酒店、景点和套餐', () => {
    expect(trainsWithSeats.length).toBeGreaterThan(0);
    expect(flightsWithSeats.length).toBeGreaterThan(0);
    expect(hotelsWithRooms.length).toBeGreaterThan(0);
    expect(ds.data.attractions.length).toBeGreaterThan(0);
    expect(ds.data.packages.length).toBeGreaterThan(0);
  });

  it('每个分项都对应数据集实体，金额 = 单价 × 数量，合计 = 各分项金额之和', () => {
    fc.assert(
      fc.property(pricingInputArb, (input) => {
        const people = input.elders.length;
        const items = priceLineItems(input);
        const of = (...cats: LineItem['category'][]) => items.filter((i) => cats.includes(i.category));

        // 每个分项：对应实体存在，金额 = round2(单价 × 数量)
        for (const item of items) {
          expectEntityFor(item, input);
          expect(item.amount).toBe(round2(item.unitPrice * item.qty));
        }

        // 车票和机票：每段一条，按人数
        const legItems = of('train', 'flight');
        expect(legItems.map((i) => [i.category, i.refId, i.unitPrice])).toEqual(
          input.legs.map((l) => [l.mode, l.productId, l.price]),
        );
        for (const i of legItems) expect(i.qty).toBe(people);

        // 酒店：按晚数 × 间数
        const hotelItems = of('hotel');
        if (input.hotel) {
          expect(hotelItems).toHaveLength(1);
          expect(hotelItems[0]).toMatchObject({
            refId: input.hotel.hotelId,
            unitPrice: input.hotel.pricePerNight,
            qty: input.hotel.nights * input.hotel.rooms,
          });
        } else {
          expect(hotelItems).toHaveLength(0);
        }

        // 门票：每个景点每位长辈一条
        const tickets = of('ticket');
        expect(tickets).toHaveLength(input.visits.length * people);
        for (const i of tickets) expect(i.qty).toBe(1);

        // 代步设施：按人数
        const aids = of('aid');
        expect(aids).toHaveLength(input.visits.reduce((n, v) => n + v.aids.length, 0));
        for (const i of aids) expect(i.qty).toBe(people);

        // 服务和接站专车：按次
        const serviceItems = of('service', 'car');
        expect(serviceItems.map((i) => i.refId)).toEqual(input.services.map((s) => s.id));
        for (const i of serviceItems) expect(i.qty).toBe(1);

        // AI 陪行服务费：一次
        const ai = of('aiService');
        expect(ai).toHaveLength(1);
        expect(ai[0]).toMatchObject({ refId: input.aiService!.packageId, unitPrice: input.aiService!.fee, qty: 1 });

        // 没有其他分项
        expect(items).toHaveLength(
          legItems.length + hotelItems.length + tickets.length + aids.length + serviceItems.length + ai.length,
        );

        // 合计 = 各分项金额之和（按分精确累加），两位小数
        const total = sumLineItems(items);
        const cents = items.reduce((s, i) => s + Math.round(i.amount * 100), 0);
        expect(total).toBe(cents / 100);
        expect(round2(total)).toBe(total);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 4: 超出预算提示
// ---------------------------------------------------------------------------

/** 0～50000 元，两位小数（以分表示） */
const centsArb = fc.integer({ min: 0, max: 5_000_000 });
/** 预算：未填、与合计相同（边界）、整元或两位小数 */
const budgetChoiceArb = fc.oneof(
  fc.constant<'none'>('none'),
  fc.constant<'equal'>('equal'),
  fc.integer({ min: 0, max: 50_000 }).map((yuan) => yuan * 100),
  centsArb,
);

describe('Property 4: 超出预算提示', () => {
  it('当且仅当有预算且合计大于预算时有超出金额，金额 = 合计 − 预算', () => {
    fc.assert(
      fc.property(centsArb, budgetChoiceArb, (totalCents, choice) => {
        const budgetCents = choice === 'none' ? undefined : choice === 'equal' ? totalCents : choice;
        const total = totalCents / 100;
        const budget = budgetCents === undefined ? undefined : budgetCents / 100;
        const r = overBudgetOf(total, budget);

        if (budgetCents !== undefined && totalCents > budgetCents) {
          expect(r).toBe(round2(total - budget!));
          expect(r).toBe((totalCents - budgetCents) / 100);
          expect(r).toBeGreaterThan(0);
        } else {
          expect(r).toBeUndefined();
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
