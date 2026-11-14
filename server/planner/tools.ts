// 规划助手的 9 个工具（设计文档组件 7）：8 个只读查询工具和结束本轮的 submit_plan。
// - PLANNER_TOOLS：交给模型的工具定义（严格 JSON Schema，中文说明写清什么时候用）。
// - executeTool：执行工具。查询结果只保留规划需要的字段，控制 token；参数错误或查询出错时返回 { error: 中文说明 }，不抛出。
// - submit_plan 的执行结果是 { ok: true, args, plan }（plan 为 null 表示本轮不修改方案）或 { error }，由规划对话循环处理。
import { z } from 'zod';
import {
  attractionDayInfo,
  DatasetQueryError,
  SERVICE_TYPE_NAMES,
  WALK_LEVELS,
  type Attraction,
  type Dataset,
  type DestinationOption,
  type FlightOption,
  type HotelOption,
  type OpenHours,
  type Service,
  type Station,
  type TrainOption,
  type Weather,
} from '../dataset';
import { WEEKDAY_NAMES } from '../../shared/time';
import type { Plan, TripRequest } from '../../shared/types';
import type { FunctionTool } from '../ai/gateway';
import { optional, parseToolArgs } from './args';
import { assemblePlan, seniorRuleLabel } from './assemble';
import { parseSubmitPlanArgs, SUBMIT_PLAN_PARAMETERS, type SubmitPlanArgs } from './submit-plan';

export const PLANNER_TOOL_NAMES = [
  'list_destinations',
  'search_trains',
  'search_flights',
  'get_station',
  'list_services',
  'search_hotels',
  'search_attractions',
  'get_weather',
  'submit_plan',
] as const;
export type PlannerToolName = (typeof PLANNER_TOOL_NAMES)[number];

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

const str = (description: string): Json => ({ type: 'string', description });
const nullableStr = (description: string): Json => ({ type: ['string', 'null'], description });

function tool(name: PlannerToolName, description: string, properties: Record<string, Json>): FunctionTool {
  return {
    type: 'function',
    name,
    description,
    strict: true,
    parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  };
}

const CITY_OR_STATION = '城市名（如 广州、北京）、站点编号（如 gz-south、pkx）或站名（如 广州南站）';

export const PLANNER_TOOLS: FunctionTool[] = [
  tool(
    'list_destinations',
    '列出预置目的地（北京、杭州）及适合长辈的理由、代表景点和车站机场。子女选择“让 AI 推荐”时先调用它，再给出 2～3 个推荐。',
    {},
  ),
  tool(
    'search_trains',
    '查某天两地之间的高铁车次，返回时刻、历时、经停、各席别价格和余票、靠过道座位、离卫生间近的位置和适老评分。规划去程和返程都要查。',
    {
      from: str(`出发地：${CITY_OR_STATION}`),
      to: str(`到达地：${CITY_OR_STATION}`),
      date: str('乘车日期 YYYY-MM-DD（去程用出发日期，返程用返程日期）'),
      earliestDepart: nullableStr('最早出发时刻 HH:mm，如长辈要午睡或不能早起时填 09:00；不限为 null'),
      latestArrive: nullableStr('最晚到达时刻 HH:mm（按乘车当天算），如 19:00；不限为 null'),
    },
  ),
  tool(
    'search_flights',
    '查某天两地之间的航班，返回时刻、历时、航站楼、舱位价格和余票、行李额、是否靠廊桥、准点率和适老评分。需要和高铁比较、或子女想坐飞机时使用。',
    {
      from: str(`出发地：${CITY_OR_STATION}`),
      to: str(`到达地：${CITY_OR_STATION}`),
      date: str('乘机日期 YYYY-MM-DD'),
      earliestDepart: nullableStr('最早起飞时刻 HH:mm；不限为 null'),
      latestArrive: nullableStr('最晚到达时刻 HH:mm；不限为 null'),
    },
  ),
  tool(
    'get_station',
    '查车站或机场的场内信息：进站口、电梯、无障碍通道、重点旅客服务台、出站口和接站点。长辈行动不便、需要说明进出站路线时使用。',
    { stationId: str('站点编号，如 gz-south、bj-west、pkx，来自车次或航班结果的 fromId、toId') },
  ),
  tool(
    'list_services',
    '查某个车站或机场可预约的服务：进站引导、轮椅、行李协助、爱心通道、接站专车（含司机和上车点）。为方案选服务和接站专车前调用。',
    { stationId: str('站点编号，如 gz-south、bj-west、pkx') },
  ),
  tool(
    'search_hotels',
    '查目的地的酒店，返回片区、地铁、适老标签、可订房型（是否适老）、到车站的车程和适老评分。方案包含住宿时使用；子女嫌贵时用 maxPricePerNight 找便宜的。',
    {
      city: str('城市名，如 北京'),
      nearStationId: nullableStr('附上到这个车站或机场的车程（不过滤），通常填去程到达站；不需要为 null'),
      tags: {
        type: ['array', 'null'],
        items: { type: 'string' },
        description:
          '必须同时具备的适老标签，如 ["elevator","grabBars"]；可用：elevator 有电梯、lowFloor 低楼层、grabBars 浴室有扶手、' +
          'noBathtub 无浴缸、accessibleRoom 无障碍客房、quiet 安静、nearMetro 近地铁、nearStation 近火车站、breakfast 含早餐、' +
          'wheelchairLoan 可借轮椅、medicalNearby 附近有医院或药店；不限为 null',
      },
      maxPricePerNight: { type: ['number', 'null'], description: '每晚最高价格（元），只保留有可订房型不高于这个价的酒店；不限为 null' },
    },
  ),
  tool(
    'search_attractions',
    '查目的地的景点，返回门票和老年人优惠、当天是否闭馆、开放时间、步行强度、台阶、缆车观光车等代步设施及价格、建议游览时长和当天的特殊活动（如降旗时刻）。排每日行程前按日期查。',
    {
      city: str('城市名，如 北京'),
      date: nullableStr('游玩日期 YYYY-MM-DD，给出时返回当天是否闭馆、开放时间、票价和特殊活动；不限为 null'),
      maxWalkLevel: {
        type: ['string', 'null'],
        enum: [...WALK_LEVELS, null],
        description: '最高步行强度：low 只要轻松的，mid 轻松和适中，high 不限；不限为 null',
      },
    },
  ),
  tool('get_weather', '查城市某天的天气和穿衣建议。给每日行程和行前提醒加衣物建议时使用。', {
    city: str('城市名，如 北京'),
    date: str('日期 YYYY-MM-DD'),
  }),
  {
    type: 'function',
    name: 'submit_plan',
    description:
      '每轮最后调用一次，交回给子女的回复、方案草稿、关怀追问、画像更新和推荐目的地，结束本轮。方案中的编号只能来自查询工具的结果；' +
      '价格、合计、出门时间和接站时间由系统计算。编号不对时会返回错误，请改正后重新调用。只回答问题或先确认意图时 plan 为 null。',
    strict: true,
    parameters: SUBMIT_PLAN_PARAMETERS,
  },
];

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

const text = z.string().trim().min(1);

const TripQueryArgs = z.object({
  from: text,
  to: text,
  date: text,
  earliestDepart: optional(z.string().trim()),
  latestArrive: optional(z.string().trim()),
});
const StationArgs = z.object({ stationId: text });
const HotelArgs = z.object({
  city: text,
  nearStationId: optional(z.string().trim()),
  tags: optional(z.array(z.string())),
  maxPricePerNight: optional(z.number()),
});
const AttractionArgs = z.object({
  city: text,
  date: optional(z.string().trim()),
  maxWalkLevel: optional(z.enum(WALK_LEVELS)),
});
const WeatherArgs = z.object({ city: text, date: text });

// ---------------------------------------------------------------------------
// 精简结果
// ---------------------------------------------------------------------------

const arriveText = (time: string, dayOffset: number) => (dayOffset > 0 ? `次日 ${time}` : time);

export function compactTrain(t: TrainOption) {
  return {
    id: t.id,
    from: t.from.name,
    fromId: t.from.id,
    to: t.to.name,
    toId: t.to.id,
    depart: t.departTime,
    arrive: arriveText(t.arriveTime, t.arriveDayOffset),
    durationMin: t.durationMin,
    stops: t.stops.count,
    seats: t.seatClasses.map((s) => ({
      code: s.code,
      name: s.name,
      price: s.price,
      available: s.available,
      aisleSeats: s.aisleSeats.join('、'),
      nearToilet: s.nearToiletNote,
    })),
    elderScore: t.elderScore,
    elderReason: t.elderScoreReason,
  };
}

export function compactFlight(f: FlightOption) {
  return {
    id: f.id,
    airline: f.airline,
    from: f.from.name,
    fromId: f.from.id,
    fromTerminal: f.from.terminal,
    to: f.to.name,
    toId: f.to.id,
    toTerminal: f.to.terminal,
    depart: f.departTime,
    arrive: arriveText(f.arriveTime, f.arriveDayOffset),
    durationMin: f.durationMin,
    cabins: f.cabins.map((c) => ({
      code: c.code,
      name: c.name,
      price: c.price,
      available: c.available,
      baggage: c.baggage.note ?? `托运 ${c.baggage.checkedKg} 公斤`,
    })),
    jetBridge: f.jetBridge,
    onTimeRate: f.onTimeRate,
    elderScore: f.elderScore,
    elderReason: f.elderScoreReason,
  };
}

export function compactStation(s: Station) {
  const ps = s.priorityService;
  return {
    id: s.id,
    name: s.name,
    kind: s.kind,
    city: s.city,
    entrance: s.entrance,
    elevators: s.elevators,
    accessibleRoute: s.accessibleRoute,
    priorityService: `${ps.name}：${ps.location}${ps.hours ? `（${ps.hours}）` : ''}`,
    exit: s.exit,
    pickupPoints: s.pickupPoints.map((p) => ({ kind: p.kind, name: p.name, location: p.location, walkMin: p.walkMin })),
    ...(s.terminals.length > 0 ? { terminals: s.terminals.map((t) => t.name) } : {}),
  };
}

export function compactService(s: Service) {
  return {
    id: s.id,
    type: s.type,
    typeName: SERVICE_TYPE_NAMES[s.type],
    name: s.name,
    meetPoint: s.meetPoint,
    price: s.price,
    bookAheadHours: s.bookAheadHours,
    description: s.description,
    ...(s.car
      ? { car: { vehicle: s.car.vehicle, seats: s.car.seats, driverTitle: s.car.driverTitle, pickupPoint: s.car.pickupPoint } }
      : {}),
  };
}

export function compactHotel(h: HotelOption) {
  return {
    id: h.id,
    name: h.name,
    area: h.areaName,
    metro: `${h.metro.line}${h.metro.station}${h.metro.exit ? ` ${h.metro.exit}` : ''}，步行 ${h.metro.walkMin} 分钟`,
    elderTags: h.elderTagNames,
    rooms: h.roomTypes
      .filter((r) => r.available)
      .map((r) => ({ id: r.id, name: r.name, price: r.price, elderFriendly: r.elderFriendly })),
    ...(h.toStation !== undefined
      ? { toStation: h.toStation ? { mode: h.toStation.mode, minutes: h.toStation.minutes, cost: h.toStation.cost } : null }
      : {}),
    elderScore: h.elderScore,
    elderReason: h.elderScoreReason,
  };
}

const hoursText = (h: OpenHours) =>
  `${h.label ? `${h.label} ` : ''}${h.open}-${h.close}${h.lastEntry ? `（${h.lastEntry} 停止入园）` : ''}`;

export function compactAttraction(a: Attraction, date?: string) {
  const day = date !== undefined ? attractionDayInfo(a, date) : undefined;
  const common = {
    id: a.id,
    name: a.name,
    ticket: {
      fullPrice: day ? day.fullPrice : a.ticket.fullPrice,
      senior: a.ticket.senior.map(seniorRuleLabel),
    },
  };
  const rest = {
    walkLevel: a.walkLevel,
    ...(a.walkMin !== undefined ? { walkMin: a.walkMin } : {}),
    stairs: a.stairs,
    aids: a.mobilityAids.map((m) => ({ name: m.name, type: m.type, price: m.price, ...(m.priceNote ? { priceNote: m.priceNote } : {}) })),
    suggestedMin: a.suggestedMin,
    elderScore: a.elderScore,
  };
  if (day) {
    return {
      ...common,
      closed: day.closed,
      ...(day.closedReason ? { closedReason: day.closedReason } : {}),
      openHours: day.openHours ? hoursText(day.openHours) : null,
      ...rest,
      events: day.events.map((e) => `${e.name} ${e.time}`),
    };
  }
  return {
    ...common,
    closedWeekdays: a.closedWeekdays.map((w) => WEEKDAY_NAMES[w - 1]).join('、') || '无',
    openHours: a.openHours.map(hoursText),
    ...rest,
    events: a.specialEvents.map((e) => e.name),
  };
}

export function compactWeather(w: Weather) {
  return {
    city: w.city,
    date: w.date,
    weather: w.weather,
    temp: `${w.tempLow}～${w.tempHigh}℃`,
    wind: w.wind,
    clothing: w.clothing,
    tips: w.tips,
  };
}

export function compactDestination(d: DestinationOption) {
  return {
    id: d.id,
    city: d.city,
    summary: d.summary,
    elderReasons: d.elderReasons,
    bestSeasons: d.bestSeasons,
    suggestedDays: d.suggestedDays,
    cautions: d.cautions,
    featuredAttractions: d.featuredAttractions.map((a) => a.name),
    stations: d.stations.map((s) => s.name),
  };
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

export interface ToolContext {
  dataset: Dataset;
  /** 当前出行信息；submit_plan 组装方案时需要 */
  request?: TripRequest;
}

export type ToolError = { error: string };
export type SubmitPlanOutcome = { ok: true; args: SubmitPlanArgs; plan: Plan | null };
export type ToolOutput = ToolError | SubmitPlanOutcome | Record<string, unknown>;

export function isToolError(output: unknown): output is ToolError {
  return typeof output === 'object' && output !== null && typeof (output as ToolError).error === 'string';
}

/**
 * 执行 submit_plan：解析参数；plan 不为 null 时组装方案。
 * 出错时 error 是交还给模型的中文说明（逐条列出），errors 是原始列表。
 */
export function submitPlan(rawArgs: unknown, ctx: ToolContext): SubmitPlanOutcome | (ToolError & { errors: string[] }) {
  const parsed = parseSubmitPlanArgs(rawArgs);
  if (!parsed.ok) return { error: parsed.error, errors: [parsed.error] };
  const args = parsed.value;
  if (args.plan === null) return { ok: true, args, plan: null };
  if (!ctx.request) return { error: '还没有出行信息，不能提交方案', errors: ['还没有出行信息，不能提交方案'] };
  const result = assemblePlan(args.plan, ctx.request, ctx.dataset);
  if (!result.ok) {
    return {
      error: `方案有 ${result.errors.length} 处问题，请改正后重新调用 submit_plan：\n${result.errors.map((e, i) => `${i + 1}. ${e}`).join('\n')}`,
      errors: result.errors,
    };
  }
  return { ok: true, args, plan: result.plan };
}

function runQuery<S extends z.ZodType>(schema: S, rawArgs: unknown, run: (args: z.output<S>) => Record<string, unknown>): ToolOutput {
  const parsed = parseToolArgs(schema, rawArgs);
  if (!parsed.ok) return { error: parsed.error };
  return run(parsed.value);
}

/** 执行工具。rawArgs 是模型给出的 arguments（JSON 字符串或对象）。不会抛出。 */
export function executeTool(name: string, rawArgs: unknown, ctx: ToolContext): ToolOutput {
  const ds = ctx.dataset;
  try {
    switch (name as PlannerToolName) {
      case 'list_destinations':
        return { destinations: ds.listDestinations().map(compactDestination) };
      case 'search_trains':
        return runQuery(TripQueryArgs, rawArgs, (a) => {
          const trains = ds.searchTrains(a).map(compactTrain);
          return trains.length > 0 ? { trains } : { trains, note: '没有符合条件的车次，可以放宽时刻条件或改坐飞机' };
        });
      case 'search_flights':
        return runQuery(TripQueryArgs, rawArgs, (a) => {
          const flights = ds.searchFlights(a).map(compactFlight);
          return flights.length > 0 ? { flights } : { flights, note: '没有符合条件的航班，可以放宽时刻条件或改坐高铁' };
        });
      case 'get_station':
        return runQuery(StationArgs, rawArgs, (a) => {
          const s = ds.getStation(a.stationId);
          if (!s) {
            const ids = ds.data.stations.map((x) => `${x.id}（${x.name}）`).join('、');
            return { error: `站点 ${a.stationId} 不存在。可用的站点：${ids}` };
          }
          return { station: compactStation(s) };
        });
      case 'list_services':
        return runQuery(StationArgs, rawArgs, (a) => ({ services: ds.listServices(a.stationId).map(compactService) }));
      case 'search_hotels':
        return runQuery(HotelArgs, rawArgs, (a) => ({ hotels: ds.searchHotels(a).map(compactHotel) }));
      case 'search_attractions':
        return runQuery(AttractionArgs, rawArgs, (a) => ({
          attractions: ds.searchAttractions(a).map((x) => compactAttraction(x, a.date)),
        }));
      case 'get_weather':
        return runQuery(WeatherArgs, rawArgs, (a) => {
          const w = ds.getWeather(a.city, a.date);
          return w ? { weather: compactWeather(w) } : { error: `没有${a.city} ${a.date} 的天气数据` };
        });
      case 'submit_plan': {
        const outcome = submitPlan(rawArgs, ctx);
        return 'error' in outcome ? { error: outcome.error } : outcome;
      }
      default:
        return { error: `没有这个工具：${name}。可用的工具：${PLANNER_TOOL_NAMES.join('、')}` };
    }
  } catch (e) {
    if (e instanceof DatasetQueryError) return { error: e.message };
    return { error: `工具执行出错：${e instanceof Error ? e.message : String(e)}` };
  }
}
