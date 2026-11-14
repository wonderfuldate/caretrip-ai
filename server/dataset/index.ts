// 演示数据集：载入、校验、建索引，以及确定性的查询函数（设计文档组件 5、组件 7 的查询工具）。
//
// 约定：
// - 查询结果统一按 适老评分降序 → 价格升序 → 编号升序 排序（编号按字符编码比较，不受运行环境语言影响），
//   相同参数多次查询，结果和顺序完全一致（需求 20.7）。
// - 载入后的数据被深度冻结，任何调用方都不能修改；查询返回的结果对象是新建的，但其中嵌套的数组和对象仍是冻结的，
//   需要修改时请先复制（如 structuredClone）。
// - 按编号获取单条数据的 getXxx 在找不到时返回 undefined；search/list 类查询遇到不认识的城市、站点、日期格式等
//   会抛出 DatasetQueryError，错误信息可以直接作为工具结果交还给模型。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { monthOf, toIso, toMinutes, isValidDate, isValidTime, weekdayOf, weekdayName, MINUTES_PER_DAY } from '../../shared/time';
import {
  DATASET_FILES,
  DatasetSchema,
  DatasetValidationError,
  HOTEL_ELDER_TAGS,
  HOTEL_ELDER_TAG_NAMES,
  WALK_LEVELS,
  toDatasetIssues,
  type Attraction,
  type DatasetData,
  type DatasetIssue,
  type DatasetKey,
  type DemoStory,
  type Destination,
  type Faq,
  type Flight,
  type FlightCabin,
  type HelpPreset,
  type HelpScene,
  type Hotel,
  type HotelElderTag,
  type OpenHours,
  type Package,
  type RoomType,
  type Service,
  type Station,
  type StationKind,
  type Train,
  type TrainSeatClass,
  type Weather,
} from './schema';

export * from './schema';

// ---------------------------------------------------------------------------
// 查询参数与结果类型（适合直接作为模型工具的输入输出）
// ---------------------------------------------------------------------------

export class DatasetQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatasetQueryError';
  }
}

export type WalkLevel = (typeof WALK_LEVELS)[number];

/** 站点摘要 */
export interface StationBrief {
  id: string;
  name: string;
  city: string;
  kind: StationKind;
}

export interface TrainSearchQuery {
  /** 出发城市名（如 广州）、站点编号（如 gz-south）或站名（如 广州南站） */
  from: string;
  /** 到达城市名、站点编号或站名 */
  to: string;
  /** 乘车日期 YYYY-MM-DD */
  date: string;
  /** 最早出发时刻 HH:mm（含） */
  earliestDepart?: string;
  /** 最晚到达时刻 HH:mm（含，按乘车当天计算；次日到达的车次视为晚于该时刻） */
  latestArrive?: string;
}

export type FlightSearchQuery = TrainSearchQuery;

export interface TrainOption {
  mode: 'train';
  /** 车次号，即编号 */
  id: string;
  trainModel: string;
  from: StationBrief;
  to: StationBrief;
  date: string;
  /** 带 +08:00 的出发时间点 */
  departAt: string;
  /** 带 +08:00 的到达时间点（跨天时为次日） */
  arriveAt: string;
  departTime: string;
  arriveTime: string;
  arriveDayOffset: number;
  durationMin: number;
  stops: Train['stops'];
  hasDiningCar: boolean;
  seatClasses: TrainSeatClass[];
  /** 有余票的席别中的最低票价（元/人）；全部无票时为 null */
  lowestPrice: number | null;
  elderScore: number;
  elderScoreReason: string;
  notes: string[];
}

export interface FlightOption {
  mode: 'flight';
  /** 航班号，即编号 */
  id: string;
  airline: string;
  airlineCode: string;
  aircraft: string;
  from: StationBrief & { terminal: string };
  to: StationBrief & { terminal: string };
  date: string;
  departAt: string;
  arriveAt: string;
  departTime: string;
  arriveTime: string;
  arriveDayOffset: number;
  durationMin: number;
  cabins: FlightCabin[];
  jetBridge: boolean;
  onTimeRate: number;
  meal?: string;
  /** 有余票的舱位中的最低票价（元/人，含税）；全部无票时为 null */
  lowestPrice: number | null;
  elderScore: number;
  elderScoreReason: string;
  notes: string[];
}

export interface HotelSearchQuery {
  /** 城市名（如 北京）或目的地编号（如 beijing） */
  city: string;
  /** 附上到这个车站或机场的车程（不过滤） */
  nearStationId?: string;
  /** 必须同时具备的适老标签，可用代码（如 grabBars）或中文名（如 浴室有扶手） */
  tags?: string[];
  /** 只保留至少有一个可订房型不高于这个价格的酒店（元/晚） */
  maxPricePerNight?: number;
}

export interface HotelOption extends Hotel {
  areaName: string;
  /** 适老标签的中文名，顺序与 elderTags 一致 */
  elderTagNames: string[];
  /** 可订房型中的最低每晚价格；全部不可订时为 null */
  lowestPrice: number | null;
  /** 只在查询带 nearStationId 时出现；数据中没有这段车程时为 null */
  toStation?: { stationId: string; mode: string; minutes: number; cost: number } | null;
}

export interface AttractionSearchQuery {
  /** 城市名或目的地编号 */
  city: string;
  /** 游玩日期；给出时结果中带上 onDate（是否闭馆、当天开放时间、当天票价、当天的特殊活动） */
  date?: string;
  /** 最高步行强度：low 只要轻松的，mid 轻松和适中，high 不限 */
  maxWalkLevel?: WalkLevel;
}

export interface AttractionDayInfo {
  date: string;
  /** 1=周一 … 7=周日 */
  weekday: number;
  /** 当天是否不开放（闭馆日或该月份不开放）。闭馆的景点不会被排除，只做标记，便于说明原因 */
  closed: boolean;
  closedReason?: string;
  /** 当天适用的开放时间；不开放时为 null */
  openHours: OpenHours | null;
  /** 当天的全价门票（按淡旺季） */
  fullPrice: number;
  /** 当天的特殊活动及时刻，如 降旗 17:05 */
  events: { name: string; time: string; description: string; location?: string }[];
}

export interface AttractionOption extends Attraction {
  /** 只在查询带 date 时出现 */
  onDate?: AttractionDayInfo;
}

export interface DestinationOption extends Destination {
  featuredAttractions: { id: string; name: string }[];
  stations: StationBrief[];
}

export interface CityInfo {
  city: string;
  /** 是否是预置目的地（有酒店和景点） */
  isDestination: boolean;
  railStations: StationBrief[];
  airports: StationBrief[];
}

export interface Dataset {
  /** 校验后的全部数据（深度冻结） */
  readonly data: DatasetData;

  // 工具对应的查询
  listDestinations(): DestinationOption[];
  searchTrains(query: TrainSearchQuery): TrainOption[];
  searchFlights(query: FlightSearchQuery): FlightOption[];
  getStation(id: string): Station | undefined;
  listServices(stationId: string): Service[];
  searchHotels(query: HotelSearchQuery): HotelOption[];
  searchAttractions(query: AttractionSearchQuery): AttractionOption[];
  getWeather(city: string, date: string): Weather | undefined;

  // 按编号获取
  getTrain(id: string): Train | undefined;
  getFlight(id: string): Flight | undefined;
  getHotel(id: string): Hotel | undefined;
  getRoomType(hotelId: string, roomTypeId: string): RoomType | undefined;
  getAttraction(id: string): Attraction | undefined;
  getService(id: string): Service | undefined;
  getPackage(id: string): Package | undefined;
  /** 按目的地编号（beijing）或城市名（北京）获取 */
  getDestination(idOrCity: string): Destination | undefined;
  getHelpPreset(id: string): HelpPreset | undefined;
  getFaq(id: string): Faq | undefined;

  // 其他
  listPackages(): Package[];
  /** 数据集支持的城市（出发地和目的地下拉框用），按城市名排序 */
  listCities(): CityInfo[];
  /** 把城市名、带“市”的城市名、目的地编号、站点编号或站名换成城市名；不认识时返回 undefined */
  resolveCity(input: string): string | undefined;
  /** 某个城市的车站或机场 */
  stationsInCity(city: string, kind?: StationKind): Station[];
  /** 某个场景的求助模板：先是该场景的，再是通用的，各自按 order、编号排序 */
  listHelpPresets(scene?: HelpScene): HelpPreset[];
  /** 常见问题：when 给出时只返回该场景和通用的，按 order、编号排序 */
  listFaq(when?: Faq['when']): Faq[];
  getDemoStory(): DemoStory;
}

// ---------------------------------------------------------------------------
// 纯函数：开行规律、价格、开放时间、闭馆日、特殊活动
// ---------------------------------------------------------------------------

/** 编号比较：按字符编码，不受运行环境语言影响 */
export function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 统一排序：适老评分降序 → 价格升序（null 排最后）→ 编号升序。
 * 没有适老评分的数据（如服务）按评分相同处理。
 */
export function compareByElderPriceId(
  a: { elderScore?: number; price: number | null; id: string },
  b: { elderScore?: number; price: number | null; id: string },
): number {
  const sa = a.elderScore ?? 0;
  const sb = b.elderScore ?? 0;
  if (sa !== sb) return sb - sa;
  if (a.price !== b.price) {
    if (a.price === null) return 1;
    if (b.price === null) return -1;
    return a.price - b.price;
  }
  return compareId(a.id, b.id);
}

function sortBy<T>(items: T[], key: (t: T) => { elderScore?: number; price: number | null; id: string }): T[] {
  return items
    .map((item) => ({ item, k: key(item) }))
    .sort((x, y) => compareByElderPriceId(x.k, y.k))
    .map((x) => x.item);
}

/** 有余票的席别或舱位中的最低价；全部无票时为 null */
export function lowestAvailablePrice(classes: readonly { price: number; available: boolean }[]): number | null {
  let min: number | null = null;
  for (const c of classes) {
    if (c.available && (min === null || c.price < min)) min = c.price;
  }
  return min;
}

/** 车次或航班在这一天是否开行 */
export function runsOn(runDays: Train['runDays'], date: string): boolean {
  return runDays === 'daily' || runDays.includes(weekdayOf(date));
}

/** 车次或航班在某天的出发、到达时间点（带 +08:00） */
export function scheduleOn(
  item: { departTime: string; arriveTime: string; arriveDayOffset: number },
  date: string,
): { departAt: string; arriveAt: string } {
  return { departAt: toIso(date, item.departTime), arriveAt: toIso(date, item.arriveTime, item.arriveDayOffset) };
}

/** 景点在某天适用的开放时间：先找写了该月份的，再找全年的；都没有时为 null（该月不开放） */
export function openHoursOn(attraction: Attraction, date: string): OpenHours | null {
  const month = monthOf(date);
  return (
    attraction.openHours.find((h) => h.months?.includes(month)) ?? attraction.openHours.find((h) => h.months === undefined) ?? null
  );
}

/** 景点在某天是否不开放，以及原因 */
export function closedOn(attraction: Attraction, date: string): { closed: boolean; reason?: string } {
  if (attraction.closedWeekdays.includes(weekdayOf(date))) {
    const note = attraction.closedNote ? `（${attraction.closedNote}）` : '';
    return { closed: true, reason: `${attraction.name}${weekdayName(date)}闭馆${note}` };
  }
  if (!openHoursOn(attraction, date)) {
    return { closed: true, reason: `${attraction.name}${monthOf(date)} 月不开放` };
  }
  return { closed: false };
}

/** 某天的全价门票（按淡旺季）；不给日期时为 ticket.fullPrice */
export function fullTicketPriceOn(attraction: Attraction, date?: string): number {
  if (date === undefined) return attraction.ticket.fullPrice;
  const month = monthOf(date);
  return attraction.ticket.seasons.find((s) => s.months.includes(month))?.fullPrice ?? attraction.ticket.fullPrice;
}

/**
 * 某位游客的门票价格（元/人）：按年龄取符合条件的最高一档老年人优惠（如 60 周岁半价、65 周岁免票），
 * 不符合任何一档时为全价。半价保留两位小数。
 */
export function ticketPriceFor(attraction: Attraction, options: { date?: string; age?: number } = {}): number {
  const full = fullTicketPriceOn(attraction, options.date);
  const age = options.age;
  if (age === undefined) return full;
  const rule = attraction.ticket.senior
    .filter((r) => age >= r.minAge)
    .sort((a, b) => b.minAge - a.minAge)[0];
  if (!rule) return full;
  if (rule.discount === 'free') return 0;
  if (rule.discount === 'fixed') return rule.fixedPrice ?? full;
  return Math.round((full / 2) * 100) / 100;
}

/** 景点某天的特殊活动时刻：每个活动先按具体日期匹配，再按月份匹配，都没有时当天不列出 */
export function eventsOn(attraction: Attraction, date: string): AttractionDayInfo['events'] {
  const month = monthOf(date);
  const result: AttractionDayInfo['events'] = [];
  for (const ev of attraction.specialEvents) {
    const entry = ev.schedule.find((s) => s.date === date) ?? ev.schedule.find((s) => !s.date && s.months?.includes(month));
    if (entry) {
      result.push({
        name: ev.name,
        time: entry.time,
        description: entry.note ? `${ev.description}（${entry.note}）` : ev.description,
        ...(ev.location ? { location: ev.location } : {}),
      });
    }
  }
  return result;
}

/** 景点在某天的信息：是否开放、开放时间、票价、特殊活动 */
export function attractionDayInfo(attraction: Attraction, date: string): AttractionDayInfo {
  const c = closedOn(attraction, date);
  return {
    date,
    weekday: weekdayOf(date),
    closed: c.closed,
    ...(c.reason ? { closedReason: c.reason } : {}),
    openHours: c.closed ? null : openHoursOn(attraction, date),
    fullPrice: fullTicketPriceOn(attraction, date),
    events: eventsOn(attraction, date),
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

// ---------------------------------------------------------------------------
// createDataset：校验并建立索引
// ---------------------------------------------------------------------------

const zhCN = z.locales.zhCN();

/** 校验原始数据并建立按编号的索引。校验失败时抛出 DatasetValidationError，指出哪个文件哪条数据哪个字段。 */
export function createDataset(raw: unknown): Dataset {
  const parsed = DatasetSchema.safeParse(raw, { error: zhCN.localeError });
  if (!parsed.success) throw new DatasetValidationError(toDatasetIssues(parsed.error.issues, raw));
  const data = deepFreeze(parsed.data);

  const byId = <T extends { id: string }>(items: readonly T[]) => new Map(items.map((x) => [x.id, x] as const));
  const packages = byId(data.packages);
  const destinations = byId(data.destinations);
  const destinationsByCity = new Map(data.destinations.map((d) => [d.city, d] as const));
  const trains = byId(data.trains);
  const flights = byId(data.flights);
  const stations = byId(data.stations);
  const services = byId(data.services);
  const hotels = byId(data.hotels);
  const attractions = byId(data.attractions);
  const helpPresets = byId(data.helpPresets);
  const faqs = byId(data.faq);
  const weather = new Map(data.weather.map((w) => [`${w.city} ${w.date}`, w] as const));
  const areaNames = new Map(data.destinations.flatMap((d) => d.hotelAreas.map((a) => [a.id, a.name] as const)));
  const cities = [...new Set([...data.destinations.map((d) => d.city), ...data.stations.map((s) => s.city)])].sort(compareId);
  const tagByName = new Map<string, HotelElderTag>(
    HOTEL_ELDER_TAGS.flatMap((t) => [[t, t] as const, [HOTEL_ELDER_TAG_NAMES[t], t] as const]),
  );

  const brief = (s: Station): StationBrief => ({ id: s.id, name: s.name, city: s.city, kind: s.kind });

  const resolveCity = (input: string): string | undefined => {
    const q = input.trim();
    if (q === '') return undefined;
    if (cities.includes(q)) return q;
    const noSuffix = q.replace(/市$/, '');
    if (cities.includes(noSuffix)) return noSuffix;
    const dest = destinations.get(q) ?? data.destinations.find((d) => d.id.toLowerCase() === q.toLowerCase());
    if (dest) return dest.city;
    const station = stations.get(q) ?? data.stations.find((s) => s.name === q);
    return station?.city;
  };

  const requireCity = (input: string, field: string): string => {
    const city = resolveCity(input);
    if (city === undefined) {
      throw new DatasetQueryError(`${field}：不认识的城市“${input}”。可用的城市：${cities.join('、')}`);
    }
    return city;
  };

  const requireDate = (date: string, field = 'date') => {
    if (typeof date !== 'string' || !isValidDate(date)) {
      throw new DatasetQueryError(`${field}：日期格式应为 YYYY-MM-DD，收到“${String(date)}”`);
    }
  };
  const optionalTime = (time: string | undefined, field: string) => {
    if (time !== undefined && (typeof time !== 'string' || !isValidTime(time))) {
      throw new DatasetQueryError(`${field}：时刻格式应为 HH:mm，收到“${String(time)}”`);
    }
  };

  const stationsInCity = (city: string, kind?: StationKind): Station[] =>
    data.stations.filter((s) => s.city === city && (kind === undefined || s.kind === kind)).sort((a, b) => compareId(a.id, b.id));

  /** 出发地或到达地：站点编号、站名、城市名或目的地编号 → 该方式的站点列表 */
  const resolveEndpoint = (input: string, kind: StationKind, field: string): Station[] => {
    if (typeof input !== 'string' || input.trim() === '') throw new DatasetQueryError(`${field}：不能为空`);
    const q = input.trim();
    const station = stations.get(q) ?? data.stations.find((s) => s.name === q);
    if (station) {
      if (station.kind !== kind) {
        const want = kind === 'rail' ? '高铁站' : '机场';
        throw new DatasetQueryError(`${field}：${station.name}（${station.id}）不是${want}，可以直接填城市名`);
      }
      return [station];
    }
    const city = resolveCity(q);
    if (city === undefined) {
      const ids = data.stations.filter((s) => s.kind === kind).map((s) => `${s.id}（${s.name}）`);
      throw new DatasetQueryError(`${field}：不认识的城市或站点“${input}”。可用的城市：${cities.join('、')}；站点：${ids.join('、')}`);
    }
    return stationsInCity(city, kind);
  };

  /** 时刻过滤：最早出发、最晚到达（按乘车当天计算） */
  const withinTimes = (
    item: { departTime: string; arriveTime: string; arriveDayOffset: number },
    q: { earliestDepart?: string; latestArrive?: string },
  ): boolean => {
    if (q.earliestDepart !== undefined && toMinutes(item.departTime) < toMinutes(q.earliestDepart)) return false;
    if (q.latestArrive !== undefined) {
      const arrive = item.arriveDayOffset * MINUTES_PER_DAY + toMinutes(item.arriveTime);
      if (arrive > toMinutes(q.latestArrive)) return false;
    }
    return true;
  };

  const checkTripQuery = (q: TrainSearchQuery) => {
    if (q === null || typeof q !== 'object') throw new DatasetQueryError('查询参数应为对象');
    requireDate(q.date);
    optionalTime(q.earliestDepart, 'earliestDepart');
    optionalTime(q.latestArrive, 'latestArrive');
  };

  const searchTrains = (q: TrainSearchQuery): TrainOption[] => {
    checkTripQuery(q);
    const from = new Set(resolveEndpoint(q.from, 'rail', 'from').map((s) => s.id));
    const to = new Set(resolveEndpoint(q.to, 'rail', 'to').map((s) => s.id));
    const matched = data.trains.filter(
      (t) => from.has(t.fromStationId) && to.has(t.toStationId) && runsOn(t.runDays, q.date) && withinTimes(t, q),
    );
    const options = matched.map((t): TrainOption => {
      const { departAt, arriveAt } = scheduleOn(t, q.date);
      return {
        mode: 'train',
        id: t.id,
        trainModel: t.trainModel,
        from: brief(stations.get(t.fromStationId)!),
        to: brief(stations.get(t.toStationId)!),
        date: q.date,
        departAt,
        arriveAt,
        departTime: t.departTime,
        arriveTime: t.arriveTime,
        arriveDayOffset: t.arriveDayOffset,
        durationMin: t.durationMin,
        stops: t.stops,
        hasDiningCar: t.hasDiningCar,
        seatClasses: t.seatClasses,
        lowestPrice: lowestAvailablePrice(t.seatClasses),
        elderScore: t.elderScore,
        elderScoreReason: t.elderScoreReason,
        notes: t.notes,
      };
    });
    return sortBy(options, (o) => ({ elderScore: o.elderScore, price: o.lowestPrice, id: o.id }));
  };

  const searchFlights = (q: FlightSearchQuery): FlightOption[] => {
    checkTripQuery(q);
    const from = new Set(resolveEndpoint(q.from, 'airport', 'from').map((s) => s.id));
    const to = new Set(resolveEndpoint(q.to, 'airport', 'to').map((s) => s.id));
    const matched = data.flights.filter(
      (f) => from.has(f.fromAirportId) && to.has(f.toAirportId) && runsOn(f.runDays, q.date) && withinTimes(f, q),
    );
    const options = matched.map((f): FlightOption => {
      const { departAt, arriveAt } = scheduleOn(f, q.date);
      return {
        mode: 'flight',
        id: f.id,
        airline: f.airline,
        airlineCode: f.airlineCode,
        aircraft: f.aircraft,
        from: { ...brief(stations.get(f.fromAirportId)!), terminal: f.fromTerminal },
        to: { ...brief(stations.get(f.toAirportId)!), terminal: f.toTerminal },
        date: q.date,
        departAt,
        arriveAt,
        departTime: f.departTime,
        arriveTime: f.arriveTime,
        arriveDayOffset: f.arriveDayOffset,
        durationMin: f.durationMin,
        cabins: f.cabins,
        jetBridge: f.jetBridge,
        onTimeRate: f.onTimeRate,
        ...(f.meal ? { meal: f.meal } : {}),
        lowestPrice: lowestAvailablePrice(f.cabins),
        elderScore: f.elderScore,
        elderScoreReason: f.elderScoreReason,
        notes: f.notes,
      };
    });
    return sortBy(options, (o) => ({ elderScore: o.elderScore, price: o.lowestPrice, id: o.id }));
  };

  const listServices = (stationId: string): Service[] => {
    if (!stations.has(stationId)) {
      throw new DatasetQueryError(`stationId：站点 ${stationId} 不存在。可用的站点：${[...stations.keys()].sort(compareId).join('、')}`);
    }
    return sortBy(
      data.services.filter((s) => s.stationId === stationId),
      (s) => ({ price: s.price, id: s.id }),
    );
  };

  const resolveTags = (tags: string[] | undefined): HotelElderTag[] => {
    if (tags === undefined) return [];
    if (!Array.isArray(tags)) throw new DatasetQueryError('tags：应为字符串数组');
    return tags.map((t) => {
      const tag = tagByName.get(String(t).trim());
      if (!tag) {
        const all = HOTEL_ELDER_TAGS.map((x) => `${x}（${HOTEL_ELDER_TAG_NAMES[x]}）`).join('、');
        throw new DatasetQueryError(`tags：不认识的适老标签“${t}”。可用的标签：${all}`);
      }
      return tag;
    });
  };

  const searchHotels = (q: HotelSearchQuery): HotelOption[] => {
    if (q === null || typeof q !== 'object') throw new DatasetQueryError('查询参数应为对象');
    const city = requireCity(q.city, 'city');
    const tags = resolveTags(q.tags);
    if (q.nearStationId !== undefined && !stations.has(q.nearStationId)) {
      throw new DatasetQueryError(`nearStationId：站点 ${q.nearStationId} 不存在`);
    }
    if (q.maxPricePerNight !== undefined && !(typeof q.maxPricePerNight === 'number' && q.maxPricePerNight >= 0)) {
      throw new DatasetQueryError('maxPricePerNight：应为不小于 0 的数字');
    }
    const max = q.maxPricePerNight;
    const matched = data.hotels.filter(
      (h) =>
        h.city === city &&
        tags.every((t) => h.elderTags.includes(t)) &&
        (max === undefined || h.roomTypes.some((r) => r.available && r.price <= max)),
    );
    const options = matched.map((h): HotelOption => {
      const option: HotelOption = {
        ...h,
        areaName: areaNames.get(h.areaId) ?? h.areaId,
        elderTagNames: h.elderTags.map((t) => HOTEL_ELDER_TAG_NAMES[t]),
        lowestPrice: lowestAvailablePrice(h.roomTypes),
      };
      if (q.nearStationId !== undefined) {
        const tr = h.transfers.find((x) => x.toStationId === q.nearStationId);
        option.toStation = tr ? { stationId: tr.toStationId, mode: tr.mode, minutes: tr.minutes, cost: tr.cost } : null;
      }
      return option;
    });
    return sortBy(options, (o) => ({ elderScore: o.elderScore, price: o.lowestPrice, id: o.id }));
  };

  const searchAttractions = (q: AttractionSearchQuery): AttractionOption[] => {
    if (q === null || typeof q !== 'object') throw new DatasetQueryError('查询参数应为对象');
    const city = requireCity(q.city, 'city');
    if (q.date !== undefined) requireDate(q.date);
    let maxLevel = WALK_LEVELS.length - 1;
    if (q.maxWalkLevel !== undefined) {
      maxLevel = WALK_LEVELS.indexOf(q.maxWalkLevel);
      if (maxLevel < 0) throw new DatasetQueryError(`maxWalkLevel：应为 ${WALK_LEVELS.join('、')} 之一，收到“${q.maxWalkLevel}”`);
    }
    const matched = data.attractions.filter((a) => a.city === city && WALK_LEVELS.indexOf(a.walkLevel) <= maxLevel);
    // 闭馆处理：不排除闭馆的景点，而是在 onDate 中标出 closed 和原因，便于规划助手说明“故宫周一闭馆”
    const options = matched.map((a): AttractionOption => (q.date !== undefined ? { ...a, onDate: attractionDayInfo(a, q.date) } : { ...a }));
    return sortBy(options, (o) => ({ elderScore: o.elderScore, price: o.ticket.fullPrice, id: o.id }));
  };

  const getWeather = (city: string, date: string): Weather | undefined => {
    const c = requireCity(city, 'city');
    requireDate(date);
    return weather.get(`${c} ${date}`);
  };

  const listDestinations = (): DestinationOption[] => {
    const options = data.destinations.map(
      (d): DestinationOption => ({
        ...d,
        featuredAttractions: d.featuredAttractionIds.map((id) => ({ id, name: attractions.get(id)!.name })),
        stations: [...d.railStationIds, ...d.airportIds].map((id) => brief(stations.get(id)!)),
      }),
    );
    return sortBy(options, (o) => ({ elderScore: o.elderScore, price: null, id: o.id }));
  };

  const listCities = (): CityInfo[] =>
    cities.map((city) => ({
      city,
      isDestination: destinationsByCity.has(city),
      railStations: stationsInCity(city, 'rail').map(brief),
      airports: stationsInCity(city, 'airport').map(brief),
    }));

  const byOrderThenId = (a: { order: number; id: string }, b: { order: number; id: string }) =>
    a.order !== b.order ? a.order - b.order : compareId(a.id, b.id);

  const listHelpPresets = (scene?: HelpScene): HelpPreset[] => {
    if (scene === undefined) return [...data.helpPresets].sort(byOrderThenId);
    const own = data.helpPresets.filter((p) => p.scene === scene).sort(byOrderThenId);
    const common = scene === 'any' ? [] : data.helpPresets.filter((p) => p.scene === 'any').sort(byOrderThenId);
    return [...own, ...common];
  };

  const listFaq = (when?: Faq['when']): Faq[] =>
    data.faq.filter((f) => when === undefined || when === 'any' || f.when === when || f.when === 'any').sort(byOrderThenId);

  return {
    data,
    listDestinations,
    searchTrains,
    searchFlights,
    getStation: (id) => stations.get(id),
    listServices,
    searchHotels,
    searchAttractions,
    getWeather,
    getTrain: (id) => trains.get(id),
    getFlight: (id) => flights.get(id),
    getHotel: (id) => hotels.get(id),
    getRoomType: (hotelId, roomTypeId) => hotels.get(hotelId)?.roomTypes.find((r) => r.id === roomTypeId),
    getAttraction: (id) => attractions.get(id),
    getService: (id) => services.get(id),
    getPackage: (id) => packages.get(id as Package['id']),
    getDestination: (idOrCity) => {
      const direct = destinations.get(idOrCity);
      if (direct) return direct;
      const city = resolveCity(idOrCity);
      return city === undefined ? undefined : destinationsByCity.get(city);
    },
    getHelpPreset: (id) => helpPresets.get(id),
    getFaq: (id) => faqs.get(id),
    listPackages: () => [...data.packages],
    listCities,
    resolveCity,
    stationsInCity,
    listHelpPresets,
    listFaq,
    getDemoStory: () => data.demoStory,
  };
}

// ---------------------------------------------------------------------------
// 从目录载入
// ---------------------------------------------------------------------------

/** 只能放在顶层目录的文件（不是数组，子目录中不能出现） */
const TOP_LEVEL_ONLY_KEYS: readonly DatasetKey[] = ['demoStory'];

/** 拍照问路的预置照片目录（server/data/photos），读取数据集时跳过 */
export const PHOTOS_DIR_NAME = 'photos';

/** 回忆短片的预置照片目录（server/data/memory，见 server/memory/），读取数据集时同样跳过 */
export const MEMORY_DIR_NAME = 'memory';

/** 合并后数组中的一段数据来自哪个文件：merged[start .. start+count) ← file */
export interface DatasetSource {
  key: DatasetKey;
  /** 相对数据目录的路径，用 / 分隔，如 trains.json、hangzhou/trains.json */
  file: string;
  start: number;
  count: number;
}

export interface DatasetDirContent {
  /** 按 DatasetSchema 字段组织的原始数据（子目录的数组已追加到顶层数组之后） */
  raw: Record<DatasetKey, unknown>;
  /** 各数组字段的来源分段，按合并顺序排列 */
  sources: DatasetSource[];
}

const readJson = (path: string, label: string, errors: string[]): { ok: true; value: unknown } | { ok: false } => {
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    errors.push(`${label} 不是合法的 JSON：${(err as Error).message}`);
    return { ok: false };
  }
};

/**
 * 读取数据目录，并记录每条数据来自哪个文件。
 * - 顶层的 12 个文件必须都存在。
 * - 顶层下的每个子目录（按名称的字符编码顺序，跳过以 . 开头的）可以放同名的数组文件，如 hangzhou/trains.json，
 *   内容追加到顶层数组之后；子目录中的文件都是可选的，demo-story.json 只能放在顶层。
 * - 子目录中出现不认识的 .json 文件、JSON 不合法或不是数组时抛错，并指出是哪个子目录的哪个文件。
 */
export function readDatasetDirWithSources(dir: string): DatasetDirContent {
  const entries = Object.entries(DATASET_FILES) as [DatasetKey, string][];
  const missing = entries.filter(([, file]) => !existsSync(join(dir, file))).map(([, file]) => file);
  if (missing.length > 0) {
    throw new Error(`演示数据目录 ${dir} 缺少文件：${missing.join('、')}`);
  }
  const raw = {} as Record<DatasetKey, unknown>;
  const errors: string[] = [];
  for (const [key, file] of entries) {
    const r = readJson(join(dir, file), file, errors);
    if (r.ok) raw[key] = r.value;
  }

  const keyByFile = new Map(entries.map(([key, file]) => [file, key] as const));
  const subdirs = readdirSync(dir, { withFileTypes: true })
    // photos/ 是拍照问路的预置照片（server/elder/photo.ts），memory/ 是回忆短片的预置照片（server/memory/），都不是城市数据
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== PHOTOS_DIR_NAME && e.name !== MEMORY_DIR_NAME)
    .map((e) => e.name)
    .sort(compareId);
  const extra = new Map<DatasetKey, { file: string; items: unknown[] }[]>();
  for (const sub of subdirs) {
    const files = readdirSync(join(dir, sub), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
      .map((e) => e.name);
    const allowed = entries.filter(([k]) => !TOP_LEVEL_ONLY_KEYS.includes(k)).map(([, f]) => f);
    for (const f of files.filter((x) => !keyByFile.has(x)).sort(compareId)) {
      errors.push(`${sub}/${f} 不是演示数据文件，子目录中可用的文件名：${allowed.join('、')}`);
    }
    for (const [key, file] of entries) {
      if (!files.includes(file)) continue;
      const label = `${sub}/${file}`;
      if (TOP_LEVEL_ONLY_KEYS.includes(key)) {
        errors.push(`${label}：${file} 只能放在数据目录顶层，子目录中的不会被读取，请删除或移到顶层`);
        continue;
      }
      const r = readJson(join(dir, sub, file), label, errors);
      if (!r.ok) continue;
      if (!Array.isArray(r.value)) {
        errors.push(`${label} 应为 JSON 数组（与顶层的 ${file} 格式相同）`);
        continue;
      }
      const list = extra.get(key) ?? [];
      list.push({ file: label, items: r.value });
      extra.set(key, list);
    }
  }
  if (errors.length > 0) throw new Error(`演示数据读取失败：\n- ${errors.join('\n- ')}`);

  const sources: DatasetSource[] = [];
  for (const [key, file] of entries) {
    const top = raw[key];
    if (!Array.isArray(top)) continue; // 顶层格式不对时交给 schema 校验报错
    const merged: unknown[] = [...top];
    sources.push({ key, file, start: 0, count: top.length });
    for (const part of extra.get(key) ?? []) {
      sources.push({ key, file: part.file, start: merged.length, count: part.items.length });
      merged.push(...part.items);
    }
    raw[key] = merged;
  }
  return { raw, sources };
}

/** 读取数据目录（含子目录的合并），返回按 DatasetSchema 字段组织的原始数据。文件缺失或 JSON 不合法时抛错。 */
export function readDatasetDir(dir: string): Record<DatasetKey, unknown> {
  return readDatasetDirWithSources(dir).raw;
}

/** 合并数组中的下标 → 来源文件和文件内的下标 */
function locateIndex(sources: readonly DatasetSource[], key: DatasetKey, index: number): { file: string; index: number } | undefined {
  const s = sources.find((x) => x.key === key && index >= x.start && index < x.start + x.count);
  return s ? { file: s.file, index: index - s.start } : undefined;
}

/** 把合并后数组的下标换回具体文件（如 hangzhou/trains.json 第 2 条） */
export function locateDatasetIssue(issue: DatasetIssue, sources: readonly DatasetSource[]): DatasetIssue {
  if (issue.index === undefined) return issue;
  const key = (Object.entries(DATASET_FILES) as [DatasetKey, string][]).find(([, file]) => file === issue.file)?.[0];
  if (key === undefined) return issue;
  const loc = locateIndex(sources, key, issue.index);
  if (!loc) return issue;
  // 编号重复的提示“与第 N 条重复”中的 N 也是合并后的序号，一并换成具体文件
  const message = issue.message.replace(/与第 (\d+) 条重复$/, (m, n: string) => {
    const prev = locateIndex(sources, key, Number(n) - 1);
    return prev ? `与 ${prev.file} 第 ${prev.index + 1} 条重复` : m;
  });
  return { ...issue, file: loc.file, index: loc.index, message };
}

/** 读取并校验 server/data 下的演示数据（含子目录，如 server/data/hangzhou） */
export function loadDatasetFromDir(dir: string): Dataset {
  const { raw, sources } = readDatasetDirWithSources(dir);
  try {
    return createDataset(raw);
  } catch (err) {
    if (err instanceof DatasetValidationError) {
      throw new DatasetValidationError(err.issues.map((i) => locateDatasetIssue(i, sources)));
    }
    throw err;
  }
}
