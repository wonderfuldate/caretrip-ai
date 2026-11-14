// Feature: xiaoxing-elder-travel, Property 6: 数据查询确定
//
// For any 查询条件，同一查询重复执行，返回的结果和顺序完全相同。
// 用 server/data 下的真实演示数据（含杭州等子目录）随机生成查询，验证：
// 1. 同一查询执行两次，结果深度相等，编号顺序相同（穿插其他查询后也一样）；
// 2. 两个独立创建的数据集实例（一个长期使用、一个每次新建）执行同一查询，结果也相同，不依赖内部缓存或调用历史；
// 3. 结果顺序满足 compareByElderPriceId（适老评分降序 → 价格升序，null 最后 → 编号升序）；
// 4. 查询不修改数据（执行前后 dataset.data 深度相等）。
// 查询抛出 DatasetQueryError 也算一种结果，重复执行应抛出同样的错误。
// **Validates: Requirements 20.7**
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  compareByElderPriceId,
  createDataset,
  DatasetQueryError,
  HOTEL_ELDER_TAGS,
  loadDatasetFromDir,
  readDatasetDir,
  WALK_LEVELS,
  type AttractionSearchQuery,
  type Dataset,
  type FlightSearchQuery,
  type HotelSearchQuery,
  type TrainSearchQuery,
} from './index';

const NUM_RUNS = 100;
const DATA_DIR = fileURLToPath(new URL('../data', import.meta.url));

// 真实数据只载入一次；另建一个独立实例，并保留原始数据用于每次新建实例
const ds = loadDatasetFromDir(DATA_DIR);
const raw = readDatasetDir(DATA_DIR);
const longLived = createDataset(structuredClone(raw));
const snapshot = structuredClone(ds.data);

// ---------------------------------------------------------------------------
// 查询的统一表示与执行
// ---------------------------------------------------------------------------

type Query =
  | { kind: 'searchTrains'; q: TrainSearchQuery }
  | { kind: 'searchFlights'; q: FlightSearchQuery }
  | { kind: 'searchHotels'; q: HotelSearchQuery }
  | { kind: 'searchAttractions'; q: AttractionSearchQuery }
  | { kind: 'listServices'; stationId: string }
  | { kind: 'listDestinations' };

type SortKey = { elderScore?: number; price: number | null; id: string };

type Outcome = { ok: true; items: { id: string }[]; keys: SortKey[] } | { ok: false; error: string };

/** 执行查询，并取出每条结果的排序键（与 index.ts 中各查询使用的排序依据一致） */
function runQuery(d: Dataset, query: Query): { items: { id: string }[]; keys: SortKey[] } {
  switch (query.kind) {
    case 'searchTrains': {
      const r = d.searchTrains(query.q);
      return { items: r, keys: r.map((o) => ({ elderScore: o.elderScore, price: o.lowestPrice, id: o.id })) };
    }
    case 'searchFlights': {
      const r = d.searchFlights(query.q);
      return { items: r, keys: r.map((o) => ({ elderScore: o.elderScore, price: o.lowestPrice, id: o.id })) };
    }
    case 'searchHotels': {
      const r = d.searchHotels(query.q);
      return { items: r, keys: r.map((o) => ({ elderScore: o.elderScore, price: o.lowestPrice, id: o.id })) };
    }
    case 'searchAttractions': {
      const r = d.searchAttractions(query.q);
      return { items: r, keys: r.map((o) => ({ elderScore: o.elderScore, price: o.ticket.fullPrice, id: o.id })) };
    }
    case 'listServices': {
      const r = d.listServices(query.stationId);
      return { items: r, keys: r.map((o) => ({ price: o.price, id: o.id })) };
    }
    case 'listDestinations': {
      const r = d.listDestinations();
      return { items: r, keys: r.map((o) => ({ elderScore: o.elderScore, price: null, id: o.id })) };
    }
  }
}

/** 查询结果或 DatasetQueryError；其他异常（如修改了冻结的数据）直接抛出，让属性失败 */
function attempt(d: Dataset, query: Query): Outcome {
  try {
    return { ok: true, ...runQuery(d, query) };
  } catch (err) {
    if (err instanceof DatasetQueryError) return { ok: false, error: `${err.name}: ${err.message}` };
    throw err;
  }
}

const ids = (o: Outcome) => (o.ok ? o.items.map((x) => x.id) : null);

/** 对一个查询验证全部 4 条性质；noise 为两次执行之间穿插的其他查询。返回第一次的结果，便于统计覆盖 */
function checkDeterministic(query: Query, noise: readonly Query[] = []): Outcome {
  const first = attempt(ds, query);
  for (const n of noise) attempt(ds, n);
  const second = attempt(ds, query);

  // 1. 同一实例重复执行：深度相等、序列化相同、编号顺序相同；出错时错误相同
  expect(second).toEqual(first);
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  expect(ids(second)).toEqual(ids(first));

  // 2. 独立实例：长期使用的实例和本次新建、从未查询过的实例
  for (const other of [longLived, createDataset(structuredClone(raw))]) {
    const r = attempt(other, query);
    expect(r).toEqual(first);
    expect(JSON.stringify(r)).toBe(JSON.stringify(first));
  }

  // 3. 结果顺序满足统一排序规则
  if (first.ok) {
    for (let i = 1; i < first.keys.length; i++) {
      const [a, b] = [first.keys[i - 1], first.keys[i]];
      expect(compareByElderPriceId(a, b), `${a.id} 应排在 ${b.id} 之前或与其相等`).toBeLessThanOrEqual(0);
    }
  }

  // 4. 查询不修改数据
  expect(ds.data).toEqual(snapshot);
  expect(longLived.data).toEqual(snapshot);
  return first;
}

// ---------------------------------------------------------------------------
// 生成器：城市、站点都取自真实数据
// ---------------------------------------------------------------------------

const cities = ds.listCities();
const cityNames = cities.map((c) => c.city);
const destinationCities = cities.filter((c) => c.isDestination).map((c) => c.city);
const stationBriefs = cities.flatMap((c) => [...c.railStations, ...c.airports]);
const cityOf = (stationId: string) => ds.getStation(stationId)!.city;

const cityArb = fc.constantFrom(...cityNames);
/** 偏向预置目的地的城市（只有目的地有酒店和景点） */
const placeCityArb = fc.oneof(cityArb, fc.constantFrom(...destinationCities));
const stationIdArb = fc.constantFrom(...stationBriefs.map((s) => s.id));

/** 出发地或到达地：多数是城市名，也有站点编号和站名（类型不对时会抛 DatasetQueryError） */
const endpointArb = fc.oneof(
  { weight: 4, arbitrary: cityArb },
  { weight: 1, arbitrary: stationIdArb },
  { weight: 1, arbitrary: fc.constantFrom(...stationBriefs.map((s) => s.name)) },
);

/** 城市对：随机组合，或取数据中真实存在的线路（保证有足够多非空结果） */
const pairArb = (routes: readonly (readonly [string, string])[]) =>
  fc.oneof(
    { weight: 1, arbitrary: fc.tuple(endpointArb, endpointArb) },
    { weight: 2, arbitrary: fc.constantFrom(...routes) },
  );
const trainRoutes = ds.data.trains.map((t) => [cityOf(t.fromStationId), cityOf(t.toStationId)] as const);
const flightRoutes = ds.data.flights.map((f) => [cityOf(f.fromAirportId), cityOf(f.toAirportId)] as const);

/** 2026-10-24 ～ 2026-11-10 之间的日期 */
const DATE_START = Date.UTC(2026, 9, 24);
const DAY_MS = 24 * 60 * 60 * 1000;
const dateArb = fc.integer({ min: 0, max: 17 }).map((d) => new Date(DATE_START + d * DAY_MS).toISOString().slice(0, 10));

const pad2 = (n: number) => String(n).padStart(2, '0');
const timeArb = fc
  .tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
  .map(([h, m]) => `${pad2(h)}:${pad2(m)}`);

/** 车次或航班查询：earliestDepart、latestArrive 随机给出或缺省 */
const tripQueryArb = (routes: readonly (readonly [string, string])[]): fc.Arbitrary<TrainSearchQuery> =>
  fc
    .tuple(
      pairArb(routes),
      fc.record({ date: dateArb, earliestDepart: timeArb, latestArrive: timeArb }, { requiredKeys: ['date'] }),
    )
    .map(([[from, to], rest]) => ({ from, to, ...rest }));

const trainQueryArb = tripQueryArb(trainRoutes);
const flightQueryArb = tripQueryArb(flightRoutes);

const hotelQueryArb: fc.Arbitrary<HotelSearchQuery> = fc.record(
  {
    city: placeCityArb,
    tags: fc.subarray([...HOTEL_ELDER_TAGS]),
    nearStationId: stationIdArb,
    maxPricePerNight: fc.integer({ min: 0, max: 2000 }),
  },
  { requiredKeys: ['city'] },
);

const attractionQueryArb: fc.Arbitrary<AttractionSearchQuery> = fc.record(
  { city: placeCityArb, date: dateArb, maxWalkLevel: fc.constantFrom(...WALK_LEVELS) },
  { requiredKeys: ['city'] },
);

const anyQueryArb: fc.Arbitrary<Query> = fc.oneof(
  trainQueryArb.map((q): Query => ({ kind: 'searchTrains', q })),
  flightQueryArb.map((q): Query => ({ kind: 'searchFlights', q })),
  hotelQueryArb.map((q): Query => ({ kind: 'searchHotels', q })),
  attractionQueryArb.map((q): Query => ({ kind: 'searchAttractions', q })),
  stationIdArb.map((stationId): Query => ({ kind: 'listServices', stationId })),
  fc.constant<Query>({ kind: 'listDestinations' }),
);

// ---------------------------------------------------------------------------
// 属性
// ---------------------------------------------------------------------------

/** 跑一个查询类型的属性，并确认至少有一部分查询返回了 2 条以上结果（排序检查不是空跑） */
function assertDeterministic<T>(arb: fc.Arbitrary<T>, toQuery: (v: T) => Query): void {
  let multi = 0;
  fc.assert(
    fc.property(arb, (v) => {
      const r = checkDeterministic(toQuery(v));
      if (r.ok && r.items.length >= 2) multi++;
    }),
    { numRuns: NUM_RUNS },
  );
  expect(multi).toBeGreaterThan(0);
}

describe('Property 6: 数据查询确定', () => {
  it('searchTrains：任意城市、日期和时刻条件，重复查询结果和顺序相同', () => {
    assertDeterministic(trainQueryArb, (q) => ({ kind: 'searchTrains', q }));
  });

  it('searchFlights：任意城市、日期和时刻条件，重复查询结果和顺序相同', () => {
    assertDeterministic(flightQueryArb, (q) => ({ kind: 'searchFlights', q }));
  });

  it('searchHotels：任意城市、适老标签子集、车站和价格上限，重复查询结果和顺序相同', () => {
    assertDeterministic(hotelQueryArb, (q) => ({ kind: 'searchHotels', q }));
  });

  it('searchAttractions：任意城市、日期和步行强度，重复查询结果和顺序相同', () => {
    assertDeterministic(attractionQueryArb, (q) => ({ kind: 'searchAttractions', q }));
  });

  it('listServices：任意站点，重复查询结果和顺序相同', () => {
    assertDeterministic(stationIdArb, (stationId) => ({ kind: 'listServices', stationId }));
  });

  it('listDestinations：重复查询结果和顺序相同', () => {
    assertDeterministic(fc.constant(null), () => ({ kind: 'listDestinations' }));
  });

  it('任意查询在两次执行之间穿插其他查询，结果和顺序不变', () => {
    fc.assert(
      fc.property(anyQueryArb, fc.array(anyQueryArb, { maxLength: 5 }), (query, noise) => {
        checkDeterministic(query, noise);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
