// Feature: xiaoxing-elder-travel, Property 7: 子订单与方案一致
//
// Property 7：For any 已支付的方案，每段大交通的票数等于出行长辈人数，门票数等于景点数乘以人数，
//   酒店订单的晚数等于方案中的晚数，子订单金额之和等于方案合计。
//
// 方案由 server/data 的真实演示数据随机组成：1～3 位长辈、去程（返程可选）的车次或航班、可选的酒店、
// 0～5 个景点（可选代步设施）、车站和机场服务、套餐的 AI 陪行服务费；分项经 priceLineItems 计价、
// sumLineItems 得合计，再用 createOrder（内部调用 buildSubOrders）模拟支付，检查子订单和 orderSummary。
// **Validates: Requirements 8.3, 8.4**
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { scheduleOn, type Attraction, type MobilityAid } from '../dataset';
import { addDays } from '../../shared/time';
import type { Leg, Plan, SubOrder } from '../../shared/types';
import { priceLineItems, round2, sumLineItems, type PricingInput } from '../planner/assemble';
import { buildSubOrders, createOrder, orderSummary, sumSubOrders, SUB_ORDER_CATEGORIES, SUB_ORDER_CATEGORY_NAMES } from '.';
import { loadRealDataset } from './test-plan';

const NUM_RUNS = 100;
const ds = loadRealDataset();

const stationName = (id: string): string => ds.getStation(id)!.name;

const trainsWithSeats = ds.data.trains.filter((t) => t.seatClasses.some((c) => c.available));
const flightsWithSeats = ds.data.flights.filter((f) => f.cabins.some((c) => c.available));
const hotelsWithRooms = ds.data.hotels.filter((h) => h.roomTypes.some((r) => r.available));

type Direction = Leg['direction'];

// ---------------------------------------------------------------------------
// 生成器
// ---------------------------------------------------------------------------

const ELDER_TITLES = ['妈妈', '爸爸', '姨妈'] as const;

/** 1～3 位长辈，年龄 50～90 或未填 */
const eldersArb = fc
  .array(fc.option(fc.integer({ min: 50, max: 90 }), { nil: undefined }), { minLength: 1, maxLength: 3 })
  .map((ages) => ages.map((age, i) => ({ title: ELDER_TITLES[i]!, ...(age !== undefined ? { age } : {}) })));

const trainLegArb = (direction: Direction, date: string): fc.Arbitrary<Leg> =>
  fc.constantFrom(...trainsWithSeats).chain((t) =>
    fc.constantFrom(...t.seatClasses.filter((c) => c.available)).map(
      (c): Leg => ({
        id: `leg-${direction}`,
        direction,
        mode: 'train',
        productId: t.id,
        fromId: t.fromStationId,
        toId: t.toStationId,
        ...scheduleOn(t, date),
        seatClass: c.code,
        fromName: stationName(t.fromStationId),
        toName: stationName(t.toStationId),
        carrier: t.trainModel,
        durationMin: t.durationMin,
        seatClassName: c.name,
        price: c.price,
      }),
    ),
  );

const flightLegArb = (direction: Direction, date: string): fc.Arbitrary<Leg> =>
  fc.constantFrom(...flightsWithSeats).chain((f) =>
    fc.constantFrom(...f.cabins.filter((c) => c.available)).map(
      (c): Leg => ({
        id: `leg-${direction}`,
        direction,
        mode: 'flight',
        productId: f.id,
        fromId: f.fromAirportId,
        toId: f.toAirportId,
        ...scheduleOn(f, date),
        seatClass: c.code,
        fromName: stationName(f.fromAirportId),
        toName: stationName(f.toAirportId),
        fromTerminal: f.fromTerminal,
        toTerminal: f.toTerminal,
        carrier: f.airline,
        durationMin: f.durationMin,
        seatClassName: c.name,
        price: c.price,
      }),
    ),
  );

const legArb = (direction: Direction, date: string) => fc.oneof(trainLegArb(direction, date), flightLegArb(direction, date));

/** 去程必有，返程可有可无；两段不是同一车次或航班 */
const legsArb = (departDate: string, returnDate: string): fc.Arbitrary<Leg[]> =>
  fc
    .tuple(legArb('outbound', departDate), fc.option(legArb('return', returnDate), { nil: undefined }))
    .filter(([out, ret]) => !ret || ret.mode !== out.mode || ret.productId !== out.productId)
    .map(([out, ret]) => (ret ? [out, ret] : [out]));

/** 酒店：入住去程当天，住 nights 晚；间数 ⌈人数 / 2⌉～人数 */
const hotelArb = (people: number, checkIn: string, nights: number): fc.Arbitrary<NonNullable<Plan['hotel']>> =>
  fc.constantFrom(...hotelsWithRooms).chain((h) =>
    fc
      .record({
        room: fc.constantFrom(...h.roomTypes.filter((r) => r.available)),
        rooms: fc.integer({ min: Math.ceil(people / 2), max: people }),
      })
      .map(({ room, rooms }) => ({
        hotelId: h.id,
        roomTypeId: room.id,
        nights,
        rooms,
        name: h.name,
        roomName: room.name,
        address: h.address,
        areaName: ds.getDestination(h.city)?.hotelAreas.find((a) => a.id === h.areaId)?.name ?? h.areaId,
        metro: `${h.metro.line}${h.metro.station}，步行 ${h.metro.walkMin} 分钟`,
        elderTagNames: [],
        pricePerNight: room.price,
        checkIn,
        checkOut: addDays(checkIn, nights),
      })),
  );

type Visit = { attraction: Attraction; date: string; aids: readonly MobilityAid[] };

/** 0～5 个不同的景点，每个在行程内某天游览一次，可选代步设施 */
const visitsArb = (departDate: string, days: number): fc.Arbitrary<Visit[]> =>
  fc.subarray([...ds.data.attractions], { maxLength: 5 }).chain((attractions) =>
    fc.tuple(
      ...attractions.map((a) =>
        fc.record({
          attraction: fc.constant(a),
          date: fc.integer({ min: 0, max: days - 1 }).map((n) => addDays(departDate, n)),
          aids: fc.subarray<MobilityAid>([...a.mobilityAids]),
        }),
      ),
    ),
  );

const servicesArb = fc.subarray([...ds.data.services], { maxLength: 4 });
const packageArb = fc.constantFrom(...ds.data.packages);

interface PlanCase {
  plan: Pick<Plan, 'travelers' | 'legs' | 'hotel' | 'lineItems' | 'total'>;
  visits: Visit[];
  packageId: (typeof ds.data.packages)[number]['id'];
  packageName: string;
}

/** 已组装好的方案：分项经 priceLineItems 计价，合计 = sumLineItems */
const planCaseArb: fc.Arbitrary<PlanCase> = fc
  .record({
    elders: eldersArb,
    departDate: fc.integer({ min: 0, max: 330 }).map((n) => addDays('2026-01-01', n)),
    nights: fc.integer({ min: 1, max: 6 }),
  })
  .chain(({ elders, departDate, nights }) =>
    fc
      .record({
        legs: legsArb(departDate, addDays(departDate, nights)),
        hotel: fc.option(hotelArb(elders.length, departDate, nights), { nil: undefined }),
        visits: visitsArb(departDate, nights + 1),
        services: servicesArb,
        pkg: packageArb,
      })
      .map(({ legs, hotel, visits, services, pkg }): PlanCase => {
        const input: PricingInput = {
          elders,
          legs,
          ...(hotel ? { hotel } : {}),
          visits,
          services,
          aiService: { packageId: pkg.id, name: pkg.name, fee: pkg.aiServiceFee },
        };
        const lineItems = priceLineItems(input);
        return {
          plan: { travelers: elders.length, legs, ...(hotel ? { hotel } : {}), lineItems, total: sumLineItems(lineItems) },
          visits,
          packageId: pkg.id,
          packageName: pkg.name,
        };
      }),
  );

const qtyOf = (subs: readonly SubOrder[]): number => subs.reduce((n, s) => n + s.qty, 0);
const centsOf = (amount: number): number => Math.round(amount * 100);

// ---------------------------------------------------------------------------
// Property 7
// ---------------------------------------------------------------------------

describe('Property 7: 子订单与方案一致', () => {
  it('前提：演示数据中有可用的车次、航班、酒店、景点和套餐', () => {
    expect(trainsWithSeats.length).toBeGreaterThan(0);
    expect(flightsWithSeats.length).toBeGreaterThan(0);
    expect(hotelsWithRooms.length).toBeGreaterThan(0);
    expect(ds.data.attractions.length).toBeGreaterThan(0);
    expect(ds.data.packages.length).toBeGreaterThan(0);
  });

  it('票数 = 人数，门票 = 景点数 × 人数，酒店晚数和间数取自方案，子订单金额之和 = 方案合计', () => {
    fc.assert(
      fc.property(planCaseArb, ({ plan, visits, packageId, packageName }) => {
        const people = plan.travelers;
        const order = createOrder({ plan, packageType: packageId, packageName, paidAt: '2026-10-26T20:00:00+08:00', serial: 1 });
        const subs = order.subOrders;

        // 已支付的订单：子订单由方案分项一一生成，单价、数量、金额和日期原样沿用
        expect(order.status).toBe('paid');
        expect(subs).toEqual(buildSubOrders(plan));
        expect(subs.map((s) => [s.category, s.refId, s.unitPrice, s.qty, s.amount, s.date])).toEqual(
          plan.lineItems.map((i) => [i.category, i.refId, i.unitPrice, i.qty, i.amount, i.date]),
        );
        for (const s of subs) expect(s.categoryName).toBe(SUB_ORDER_CATEGORY_NAMES[s.category]);

        // 大交通：每段对应一个子订单，票数 = 出行长辈人数
        const legSubs = subs.filter((s) => s.category === 'train' || s.category === 'flight');
        expect(legSubs.map((s) => [s.category, s.refId])).toEqual(plan.legs.map((l) => [l.mode, l.productId]));
        for (const leg of plan.legs) {
          const ofLeg = subs.filter((s) => s.category === leg.mode && s.refId === leg.productId);
          expect(qtyOf(ofLeg)).toBe(people);
          expect(ofLeg[0]!.name).toBe(
            `${SUB_ORDER_CATEGORY_NAMES[leg.mode]} ${leg.productId} ${leg.fromName}→${leg.toName} ${leg.seatClassName}`,
          );
        }

        // 门票：景点数 × 人数，每个景点每位长辈一张
        const tickets = subs.filter((s) => s.category === 'ticket');
        expect(qtyOf(tickets)).toBe(visits.length * people);
        for (const v of visits) {
          const ofVisit = tickets.filter((s) => s.refId === v.attraction.id && s.date === v.date);
          expect(ofVisit).toHaveLength(people);
          expect(qtyOf(ofVisit)).toBe(people);
        }

        // 酒店：一个订单，晚数和间数取自方案，数量 = 晚数 × 间数
        const hotelSubs = subs.filter((s) => s.category === 'hotel');
        if (plan.hotel) {
          const { hotelId, nights, rooms, pricePerNight } = plan.hotel;
          expect(hotelSubs).toHaveLength(1);
          expect(hotelSubs[0]).toMatchObject({ refId: hotelId, nights, rooms, qty: nights * rooms });
          expect(hotelSubs[0]!.amount).toBe(round2(pricePerNight * (nights * rooms)));
        } else {
          expect(hotelSubs).toHaveLength(0);
        }

        // 金额：子订单金额之和 = 方案合计 = 订单合计（两位小数，按分精确）
        const total = sumSubOrders(subs);
        expect(total).toBe(plan.total);
        expect(order.total).toBe(total);
        expect(total).toBe(subs.reduce((n, s) => n + centsOf(s.amount), 0) / 100);

        // 订单详情的按品类汇总：品类按固定顺序、只列有子订单的；个数、数量和金额与子订单一致
        const summary = orderSummary(subs);
        expect(summary.rows.map((r) => r.category)).toEqual(
          SUB_ORDER_CATEGORIES.filter((c) => subs.some((s) => s.category === c)),
        );
        for (const row of summary.rows) {
          const items = subs.filter((s) => s.category === row.category);
          expect(row.orders).toBe(items.length);
          expect(row.qty).toBe(qtyOf(items));
          expect(row.amount).toBe(sumSubOrders(items));
        }
        expect(summary.orders).toBe(subs.length);
        expect(summary.rows.reduce((n, r) => n + r.orders, 0)).toBe(subs.length);
        expect(summary.total).toBe(plan.total);
        expect(summary.rows.reduce((n, r) => n + centsOf(r.amount), 0)).toBe(centsOf(plan.total));
        if (plan.hotel) {
          expect(summary.rows.find((r) => r.category === 'hotel')!.countText).toBe(
            `1 个订单（${plan.hotel.nights} 晚 × ${plan.hotel.rooms} 间）`,
          );
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
