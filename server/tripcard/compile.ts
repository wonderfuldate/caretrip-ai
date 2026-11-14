// 行程卡编译器（design.md 组件 8 的 TripCardCompiler；需求 9.3、10.3、13.1、13.2、14.1、14.2、14.5、14.6、14.8、17.1～17.4）。
// compileTripCard 是纯函数：只用订单、方案、出行信息、画像和演示数据，用代码生成普通话内容和结构，
// 不调用模型、不合成语音。所有 dialect 字段先填普通话原文，方言改写和语音预合成在后续步骤完成（compiled 标记）。
//
// 约定：
// - 乘车日：某段大交通出发时间所在的日期；游玩日：方案中有每日行程、且不是乘车日的日期。
//   乘车日只生成大交通相关的提醒和方案中的吃药提醒，游玩日生成出门、用餐、午休、回酒店和吃药提醒。
// - 每次从酒店出门去景点都提醒一次（当天第一个景点，以及午休或回酒店之后的景点，如傍晚看降旗）。
// - 触发时间早于编译时演示时间的提醒直接标为 skipped，避免一次弹出一串。
import { addDays, addMinutes, compareIso, dateOf, diffDays, timeOf, toIso, toMinutes } from '../../shared/time';
import { dateLabel, dateText, joinSentences, monthDayText, sentences, tidyText, zh } from '../../shared/text';
import { DEFAULT_HOME_TO_STATION_MIN, dialectName, eldersTitle } from '../../shared/trip-request';
import type {
  DayCard,
  DayPlan,
  Elder,
  Leg,
  LegGuide,
  Order,
  Plan,
  PlanService,
  ProfileItem,
  Reminder,
  ReminderKind,
  Slot,
  SpokenText,
  StepGuide,
  TripCard,
  TripCardFaq,
  TripRequest,
} from '../../shared/types';
import {
  FLIGHT_STEP_KEYS,
  RAIL_STEP_KEYS,
  STEP_TITLES,
  type Attraction,
  type Dataset,
  type Faq,
  type MobilityAid,
  type Station,
  type StepKey,
  type TemplatePlaceholder,
  type Weather,
} from '../dataset';
import { STATION_BUFFER_MIN } from '../planner/assemble';

/** 编译用到的数据集查询 */
export type TripCardDataset = Pick<Dataset, 'getStation' | 'getTrain' | 'getHotel' | 'getAttraction' | 'getWeather' | 'listFaq'>;

export interface CompileTripCardInput {
  order: Pick<Order, 'id'>;
  plan: Plan;
  request: TripRequest;
  /** 长辈出行画像 */
  profile: readonly ProfileItem[];
  dataset: TripCardDataset;
  /** 编译时的演示时间：触发时间早于它的提醒标为 skipped */
  now: string;
}

// ---------------------------------------------------------------------------
// 座位
// ---------------------------------------------------------------------------

export interface SeatAssignment {
  /** 车厢号（高铁） */
  coach?: string;
  /** 每位长辈一个座位，顺序与出行长辈相同 */
  seats: string[];
  /** 如 2 车 6C、6D 或 32C、32D */
  seatText: string;
  /** 座位是否都靠过道 */
  aisle: boolean;
}

/** 高铁：商务座 1 车、一等座 2 车、二等座 5 车，第 6 排 */
export const TRAIN_SEAT_PLAN: Readonly<Record<string, { coach: string; row: number }>> = {
  business: { coach: '1', row: 6 },
  first: { coach: '2', row: 6 },
  second: { coach: '5', row: 6 },
};
/** 飞机：经济舱 32C、32D，公务舱 3A、3C */
export const FLIGHT_SEAT_PLAN: Readonly<Record<string, { row: number; letters: readonly string[]; aisle: boolean }>> = {
  economy: { row: 32, letters: ['C', 'D'], aisle: true },
  premiumEconomy: { row: 30, letters: ['C', 'D'], aisle: true },
  business: { row: 3, letters: ['A', 'C'], aisle: false },
  first: { row: 1, letters: ['A', 'C'], aisle: false },
};
const DEFAULT_LETTERS = ['C', 'D'] as const;

/** 按交通方式和席别确定性地分配座位（两位长辈相邻，高铁用该席别靠过道的座位字母） */
export function assignSeats(
  leg: Pick<Leg, 'mode' | 'productId' | 'seatClass'>,
  travelers: number,
  dataset: Pick<Dataset, 'getTrain'>,
): SeatAssignment {
  const n = Math.max(1, Math.min(travelers, 2));
  if (leg.mode === 'train') {
    const plan = TRAIN_SEAT_PLAN[leg.seatClass] ?? TRAIN_SEAT_PLAN.second!;
    const aisle = dataset.getTrain(leg.productId)?.seatClasses.find((c) => c.code === leg.seatClass)?.aisleSeats ?? [];
    const letters = [...new Set([...aisle, ...DEFAULT_LETTERS])].slice(0, n);
    const seats = letters.map((l) => `${plan.row}${l}`);
    return { coach: plan.coach, seats, seatText: `${plan.coach} 车 ${seats.join('、')}`, aisle: true };
  }
  const plan = FLIGHT_SEAT_PLAN[leg.seatClass] ?? FLIGHT_SEAT_PLAN.economy!;
  const seats = plan.letters.slice(0, n).map((l) => `${plan.row}${l}`);
  return { seats, seatText: seats.join('、'), aisle: plan.aisle };
}

// ---------------------------------------------------------------------------
// 模板填充
// ---------------------------------------------------------------------------

export type TemplateVars = Partial<Record<TemplatePlaceholder, string>>;

const PLACEHOLDER_RE = /\{([^{}]*)\}/g;

const filled = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

/**
 * 填充陪行步骤模板：
 * - 检票口或登机口没有数据时，“{gate} 检票口”换成“大屏上写的检票口”，“{gate} 登机口”换成“登机牌上写的登机口”，其他位置填“看大屏”；
 * - 含有没有值的占位符的句子整句去掉（如没有接站人时去掉“{pickupName} 在 {pickupPoint} 等你们”）；
 * - 去掉汉字之间因替换产生的多余空格。
 */
export function fillTemplate(template: string, vars: TemplateVars): string {
  const v: TemplateVars = { ...vars };
  let t = template;
  if (!filled(v.gate)) {
    t = t.replace(/\{gate\}\s*检票口/g, '大屏上写的检票口').replace(/\{gate\}\s*登机口/g, '登机牌上写的登机口');
    v.gate = '看大屏';
  }
  const kept = sentences(t).filter((s) => [...s.matchAll(PLACEHOLDER_RE)].every((m) => filled(v[m[1] as TemplatePlaceholder])));
  return tidyText(kept.map((s) => s.replace(PLACEHOLDER_RE, (_, k: string) => v[k as TemplatePlaceholder]!)).join(''));
}

/** 站点数据缺少步骤提示时用的通用模板 */
const FALLBACK_HINTS: Readonly<Record<'train' | 'flight', Readonly<Partial<Record<StepKey, string>>>>> = {
  train: {
    leave: '{elderTitles}，{leaveTime} 出门去{stationName}。身份证、手机、药都带上，{trainNo} 次 {departTime} 开车。',
    enter: '到了{stationName}，刷身份证进站，包放上安检机。',
    gate: '看大屏找 {trainNo}，到 {gate} 检票口附近坐着等。开始检票就刷身份证进去。',
    board: '到 {coach} 号车厢门口排队上车，座位是 {seat}。',
    arrive: '快到{stationName}了，把东西收好，车停稳再起身。',
    exit: '跟着“出站”指示走，刷身份证出站。{pickupName} 在 {pickupPoint} 等你们。',
  },
  flight: {
    leave: '{elderTitles}，{leaveTime} 出门去{stationName}，坐 {flightNo} 航班，{departTime} 起飞。身份证一定带好。',
    checkin: '到了出发层，看大屏找 {flightNo} 的值机柜台，办值机和托运。',
    security: '过安检时把充电宝、雨伞、药拿出来放在筐里。',
    board: '跟着指示牌去 {gate} 登机口，坐着等广播叫 {flightNo} 登机。',
    land: '飞机落地了，等飞机停稳再起身，拿好行李架上的东西。',
    exit: '跟着“行李提取”指示取行李，再从出口出去。{pickupName} 在 {pickupPoint} 等你们。',
  },
};

/** 步骤名称：飞机的 board 为登机、exit 为取行李出站（需求 14.1） */
function stepTitle(key: StepKey, mode: Leg['mode']): string {
  if (mode === 'flight' && key === 'board') return '登机';
  if (mode === 'flight' && key === 'exit') return '取行李出站';
  return STEP_TITLES[key];
}

// ---------------------------------------------------------------------------
// 编译上下文
// ---------------------------------------------------------------------------

interface LegInfo {
  leg: Leg;
  from?: Station;
  to?: Station;
  fromCity: string;
  toCity: string;
  leaveAt: string;
  /** 返程从酒店到出发站或机场的车程（数据中有时） */
  transfer?: { mode: string; minutes: number };
  seat: SeatAssignment;
}

interface Ctx {
  plan: Plan;
  request: TripRequest;
  dataset: TripCardDataset;
  elders: readonly Elder[];
  primary: Elder;
  elderTitles: string;
  childTitle: string;
  dialect: string;
  profile: readonly ProfileItem[];
  /** 按出发时间排序 */
  legs: LegInfo[];
  /** 乘车日 */
  travelDates: Set<string>;
  /** 每日行程（景点时间段补充了入园方式和入口） */
  days: DayPlan[];
  /** 如 爸爸的降压药 */
  meds: string[];
  /** 画像中提到要带的物品，如 爸爸的助听器 */
  carry: string[];
}

const SERVICE_ORDER: readonly PlanService['type'][] = ['guide', 'wheelchair', 'luggage', 'priority'];

/** 某位或几位长辈的称呼（两位时用合称） */
function titlesOf(c: Pick<Ctx, 'elders'>, elderIds: readonly string[]): string {
  const list = c.elders.filter((e) => elderIds.includes(e.id));
  return eldersTitle(list.length > 0 ? list : c.elders);
}

/** 按文字合并画像条目：两位长辈的相同条目合成一句（如“爸妈每天都要午睡”） */
function groupProfile(c: Pick<Ctx, 'elders' | 'profile'>, filter: (p: ProfileItem) => boolean): { title: string; text: string; dimension: ProfileItem['dimension'] }[] {
  const groups = new Map<string, { ids: string[]; text: string; dimension: ProfileItem['dimension'] }>();
  for (const p of c.profile) {
    if (!filter(p)) continue;
    const text = p.text.trim().replace(/[。；;，,]+$/, '');
    if (text === '') continue;
    const key = `${p.dimension}|${text}`;
    const g = groups.get(key) ?? { ids: [], text, dimension: p.dimension };
    if (!g.ids.includes(p.elderId)) g.ids.push(p.elderId);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ title: titlesOf(c, g.ids), text: g.text, dimension: g.dimension }));
}

/** 画像中的药名：“……吃降压药” → 降压药 */
function drugOf(text: string): string {
  return /吃([^，。,；;、\s]{0,6}?药)/.exec(text)?.[1] ?? /([^，。,；;、\s]{1,6}药)/.exec(text)?.[1] ?? '药';
}

/** 画像中可能提到、出门要带的物品 */
const CARRY_KEYWORDS = ['老年证', '医保卡', '拐杖', '助听器', '老花镜', '血压计', '护膝', '晕车药'] as const;

function medsOf(c: Pick<Ctx, 'elders' | 'profile'>): string[] {
  const byDrug = new Map<string, string[]>();
  for (const p of c.profile) {
    if (p.dimension !== 'health' || !p.text.includes('药')) continue;
    const drug = drugOf(p.text);
    const ids = byDrug.get(drug) ?? [];
    if (!ids.includes(p.elderId)) ids.push(p.elderId);
    byDrug.set(drug, ids);
  }
  return [...byDrug.entries()].map(([drug, ids]) => `${titlesOf(c, ids)}的${drug}`);
}

function carryOf(c: Pick<Ctx, 'elders' | 'profile'>, meds: readonly string[]): string[] {
  const byItem = new Map<string, string[]>();
  for (const p of c.profile) {
    for (const kw of CARRY_KEYWORDS) {
      if (!p.text.includes(kw)) continue;
      const ids = byItem.get(kw) ?? [];
      if (!ids.includes(p.elderId)) ids.push(p.elderId);
      byItem.set(kw, ids);
    }
  }
  return [...byItem.entries()]
    .map(([kw, ids]) => `${titlesOf(c, ids)}的${kw}`)
    .filter((item) => !meds.includes(item));
}

function legInfoOf(leg: Leg, plan: Plan, request: TripRequest, dataset: TripCardDataset): LegInfo {
  const from = dataset.getStation(leg.fromId);
  const to = dataset.getStation(leg.toId);
  const outbound = leg.direction === 'outbound';
  const fromCity = from?.city ?? (outbound ? request.origin : plan.destination);
  const toCity = to?.city ?? (outbound ? plan.destination : request.origin);
  const seat = assignSeats(leg, plan.travelers, dataset);
  const buffer = STATION_BUFFER_MIN[leg.mode];
  if (outbound) {
    // 去程的出门时间就是方案的建议出门时间（从家到站时间 + 预留时间）
    const leaveAt = plan.legs.find((l) => l.direction === 'outbound') === leg ? plan.leaveAt : addMinutes(leg.departAt, -(DEFAULT_HOME_TO_STATION_MIN + buffer));
    return { leg, ...(from ? { from } : {}), ...(to ? { to } : {}), fromCity, toCity, leaveAt, seat };
  }
  const t = plan.hotel ? dataset.getHotel(plan.hotel.hotelId)?.transfers.find((x) => x.toStationId === leg.fromId) : undefined;
  const minutes = t?.minutes ?? DEFAULT_HOME_TO_STATION_MIN;
  return {
    leg,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    fromCity,
    toCity,
    leaveAt: addMinutes(leg.departAt, -(minutes + buffer)),
    ...(t ? { transfer: { mode: t.mode, minutes: t.minutes } } : {}),
    seat,
  };
}

function enrichDays(days: readonly DayPlan[], dataset: TripCardDataset): DayPlan[] {
  return days.map((d) => ({
    date: d.date,
    title: d.title,
    slots: d.slots.map((s): Slot => {
      const a = s.attractionId ? dataset.getAttraction(s.attractionId) : undefined;
      return {
        ...s,
        ...(s.localTransport ? { localTransport: { ...s.localTransport } } : {}),
        ...(s.aids ? { aids: [...s.aids] } : {}),
        ...(a ? { entryMethod: a.entryMethod, entrance: a.entrance } : {}),
      };
    }),
  }));
}

function buildCtx(input: CompileTripCardInput): Ctx {
  const { plan, request, dataset, profile } = input;
  const elders = request.elders;
  const primary = elders.find((e) => e.isPrimary) ?? elders[0]!;
  const legs = [...plan.legs]
    .sort((a, b) => compareIso(a.departAt, b.departAt))
    .map((l) => legInfoOf(l, plan, request, dataset));
  const base = { elders, profile };
  const meds = medsOf(base);
  return {
    plan,
    request,
    dataset,
    elders,
    primary,
    elderTitles: eldersTitle(elders),
    childTitle: request.childTitle.trim() || '孩子',
    dialect: dialectName(primary.dialect),
    profile,
    legs,
    travelDates: new Set(legs.map((l) => dateOf(l.leg.departAt))),
    days: enrichDays(plan.days, dataset),
    meds,
    carry: carryOf(base, meds),
  };
}

// ---------------------------------------------------------------------------
// 常用短句
// ---------------------------------------------------------------------------

const departVerb = (leg: Pick<Leg, 'mode'>) => (leg.mode === 'train' ? '开车' : '起飞');
const productWord = (leg: Pick<Leg, 'mode' | 'productId'>) => (leg.mode === 'train' ? zh`${leg.productId}次高铁` : zh`${leg.productId}航班`);
const outboundOf = (c: Ctx) => c.legs.find((l) => l.leg.direction === 'outbound') ?? c.legs[0];
const returnOf = (c: Ctx) => c.legs.find((l) => l.leg.direction === 'return');
/** 出发的地方：去程从家，返程从酒店（没有酒店时为住的地方） */
const startPlace = (c: Ctx, li: LegInfo) => (li.leg.direction === 'outbound' ? '家' : (c.plan.hotel?.name ?? '住的地方'));

function idCards(c: Ctx): string {
  return c.elders.length > 1 ? '两个人的身份证' : '身份证';
}

/** 出门必带：身份证、常用药（画像中有时）、手机，以及画像中提到的物品 */
function essentials(c: Ctx, phone = '手机'): string[] {
  return [idCards(c), ...c.meds, phone, ...c.carry];
}

function weatherOf(c: Ctx, city: string, date: string): Weather | undefined {
  return c.dataset.getWeather(city, date);
}

function weatherSentence(city: string, w: Weather | undefined, when = ''): string {
  return w ? zh`${city}${when}${w.weather}，${w.tempLow}到${w.tempHigh}度，要穿${w.clothing}` : zh`${city}${when}的天气还查不到`;
}

/** 当地交通：在酒店门口打车，大约 15 分钟 */
function transportLine(slot: Slot): string | undefined {
  const t = slot.localTransport;
  if (!t || t.minutes <= 0) return undefined;
  if (/打车|包车|出租/.test(t.mode)) return zh`在酒店门口${t.mode}，大约${t.minutes}分钟`;
  if (/^(地铁|公交|轻轨|有轨)/.test(t.mode)) return zh`坐${t.mode}，大约${t.minutes}分钟`;
  return zh`${t.mode}，大约${t.minutes}分钟`;
}

/** 带什么证件：刷身份证入园 → 带好身份证，刷身份证入园 */
function idLine(slot: Slot): string {
  if (!slot.entryMethod) return '带好身份证';
  return slot.entryMethod.includes('身份证') ? zh`带好身份证，${slot.entryMethod}` : zh`${slot.entryMethod}，身份证也带上`;
}

function aidPhrase(aid: MobilityAid): string {
  switch (aid.type) {
    case 'cableCar':
      return zh`坐${aid.name}上下，${aid.note}`;
    case 'wheelchair':
      return aid.note;
    default:
      return zh`坐${aid.name}，${aid.note}`;
  }
}

/** 代步设施：方案中预订的；没有预订时，景点能借轮椅就提一句 */
function aidsLine(c: Ctx, slot: Slot): string | undefined {
  const a: Attraction | undefined = slot.attractionId ? c.dataset.getAttraction(slot.attractionId) : undefined;
  const booked = (slot.aids ?? []).map((name) => a?.mobilityAids.find((m) => m.name === name) ?? { type: 'other' as const, name, price: 0, note: '' });
  if (booked.length > 0) return booked.map((aid) => (aid.note ? aidPhrase(aid) : zh`坐${aid.name}`)).join('；');
  const chair = a?.mobilityAids.find((m) => m.type === 'wheelchair');
  return chair ? zh`走累了可以借轮椅：${chair.note}` : undefined;
}

/** 景点时间段的出门时刻（开始时间 − 当地交通分钟数）和对应的时间点 */
function outingLeave(date: string, slot: Slot): { at: string; time: string } {
  const minutes = slot.localTransport?.minutes ?? 0;
  const at = addMinutes(toIso(date, slot.start), -minutes);
  return { at, time: timeOf(at) };
}

/** 需要从酒店出门的景点：当天第一个景点，以及紧跟在午休、回酒店之后的景点 */
function outingSlots(day: DayPlan): Slot[] {
  const out: Slot[] = [];
  let atHotel = true;
  for (const s of day.slots) {
    if (s.kind === 'attraction') {
      if (atHotel) out.push(s);
      atHotel = false;
    } else if (s.kind === 'rest' || s.kind === 'hotel') {
      atHotel = true;
    }
  }
  return out;
}

const slotName = (s: Slot) => s.attractionName ?? s.text;

// ---------------------------------------------------------------------------
// 陪行步骤
// ---------------------------------------------------------------------------

function stepVars(c: Ctx, li: LegInfo, departSide: boolean, service: PlanService | undefined): TemplateVars {
  const { leg } = li;
  const outbound = leg.direction === 'outbound';
  const pickup = outbound ? c.plan.pickup : undefined;
  const station = departSide ? li.from : li.to;
  const place = departSide ? startPlace(c, li) : outbound ? c.plan.hotel?.name : '家';
  const vars: TemplateVars = {
    elderTitles: c.elderTitles,
    childTitle: c.childTitle,
    dialectName: c.dialect,
    destination: li.toCity,
    departTime: timeOf(leg.departAt),
    arriveTime: timeOf(leg.arriveAt),
    leaveTime: timeOf(li.leaveAt),
    seatClass: leg.seatClassName,
    seat: li.seat.seats.join('、'),
    stationName: station?.name ?? (departSide ? leg.fromName : leg.toName),
  };
  if (leg.mode === 'train') vars.trainNo = leg.productId;
  else vars.flightNo = leg.productId;
  if (li.seat.coach) vars.coach = li.seat.coach;
  const terminal = departSide ? leg.fromTerminal : leg.toTerminal;
  if (terminal) vars.terminal = terminal;
  if (service) {
    vars.serviceName = service.name;
    vars.serviceMeetPoint = service.meetPoint;
  }
  if (pickup) {
    vars.pickupName = pickup.name;
    vars.pickupPoint = pickup.meetPoint;
    vars.pickupTime = timeOf(pickup.meetAt);
    if (pickup.car) vars.carPlate = pickup.car.plate;
  }
  if (place) vars.hotelName = place;
  return vars;
}

function legSteps(c: Ctx, li: LegInfo): StepGuide[] {
  const { leg } = li;
  const keys: readonly StepKey[] = leg.mode === 'train' ? RAIL_STEP_KEYS : FLIGHT_STEP_KEYS;
  const pick = (stationId: string, types: readonly PlanService['type'][]) =>
    c.plan.services
      .filter((s) => s.stationId === stationId && types.includes(s.type))
      .sort((a, b) => SERVICE_ORDER.indexOf(a.type) - SERVICE_ORDER.indexOf(b.type))[0];
  const departService = pick(leg.fromId, SERVICE_ORDER);
  const arriveService = pick(leg.toId, ['guide', 'wheelchair']);
  const outbound = leg.direction === 'outbound';
  const pickup = outbound ? c.plan.pickup : undefined;

  return keys.map((key, i): StepGuide => {
    const departSide = i < 4;
    const station = departSide ? li.from : li.to;
    const service = departSide ? departService : arriveService;
    const vars = stepVars(c, li, departSide, service);
    const template = station?.stepHints[key] ?? FALLBACK_HINTS[leg.mode][key] ?? '';
    let text = fillTemplate(template, vars);
    if (text === '') text = fillTemplate(FALLBACK_HINTS[leg.mode][key] ?? '', vars);
    const extra: string[] = [];
    // 预约的服务：模板没有提到时，在进站（值机）或到站（落地）这一步补一句
    const mentionsService = template.includes('{serviceName}') || template.includes('{serviceMeetPoint}');
    if (service && !mentionsService && service.type !== 'priority') {
      if (i === 1 && departSide) extra.push(zh`预约了${service.name}，到${service.meetPoint}找工作人员`);
      if (i === 4) extra.push(zh`预约了${service.name}：${service.meetPoint}`);
    }
    // 出站：没有接站人时告诉长辈接下来怎么走
    if (i === keys.length - 1 && !pickup) {
      if (!outbound) extra.push(zh`出来后回家，到家给${c.childTitle}报个平安`);
      else if (c.plan.hotel) extra.push(zh`出来后打车去${c.plan.hotel.name}`);
    }
    const mandarin = tidyText(joinSentences([text, ...extra]));
    return { key, title: stepTitle(key, leg.mode), mandarin, dialect: mandarin };
  });
}

function legGuideOf(c: Ctx, li: LegInfo): LegGuide {
  const { leg } = li;
  return {
    legId: leg.id,
    mode: leg.mode,
    direction: leg.direction,
    productId: leg.productId,
    fromName: leg.fromName,
    toName: leg.toName,
    departAt: leg.departAt,
    arriveAt: leg.arriveAt,
    leaveAt: li.leaveAt,
    seatText: li.seat.seatText,
    steps: legSteps(c, li),
    current: 0,
    delayMin: 0,
  };
}

// ---------------------------------------------------------------------------
// 提醒
// ---------------------------------------------------------------------------

/** 每 2 小时提醒起身活动；车程超过 2 小时才提醒，到达前 30 分钟内不再提醒 */
export const STRETCH_EVERY_MIN = 120;
export const STRETCH_QUIET_BEFORE_ARRIVAL_MIN = 30;
/** 高铁到站前 15 分钟、飞机落地前 20 分钟提醒 */
export const ARRIVING_LEAD_MIN: Readonly<Record<Leg['mode'], number>> = { train: 15, flight: 20 };
/** 去程前一天 19:00 提醒；出门前 1 小时提醒；游玩日出门前 30 分钟提醒 */
export const EVE_TIME = '19:00';
export const LEAVE_LEAD_MIN = 60;
export const DAY_LEAVE_LEAD_MIN = 30;

type Draft = Omit<Reminder, 'status' | 'dialect'>;

function legReminders(c: Ctx): Draft[] {
  const out: Draft[] = [];
  const first = outboundOf(c);
  if (first) {
    const { leg } = first;
    const w = weatherOf(c, first.toCity, dateOf(leg.arriveAt));
    const when = diffDays(dateOf(leg.arriveAt), dateOf(leg.departAt)) === 0 ? '明天' : monthDayText(dateOf(leg.arriveAt));
    out.push({
      id: 'rem-eve',
      kind: 'eve',
      triggerAt: toIso(dateOf(leg.departAt), EVE_TIME, -1),
      mandarin: joinSentences([
        zh`明天${timeOf(first.leaveAt)}出门，坐${leg.productId}去${first.toCity}，${timeOf(leg.departAt)}${departVerb(leg)}`,
        zh`今晚把要带的东西收拾好：${[idCards(c), ...c.meds, ...c.carry].join('、')}`,
        '手机今晚充满电',
        weatherSentence(first.toCity, w, when),
      ]),
    });
  }

  for (const li of c.legs) {
    const { leg } = li;
    const outbound = leg.direction === 'outbound';
    // 出门前 1 小时
    out.push({
      id: `rem-leave-${leg.id}`,
      kind: 'leave',
      triggerAt: addMinutes(li.leaveAt, -LEAVE_LEAD_MIN),
      mandarin: outbound
        ? joinSentences([zh`再过 1 小时，${timeOf(li.leaveAt)}出门去${leg.fromName}`, zh`${essentials(c).join('、')}都带上`])
        : joinSentences([
            zh`再过 1 小时，${timeOf(li.leaveAt)}从${startPlace(c, li)}出发去${leg.fromName}`,
            li.transfer && zh`${li.transfer.mode}大约${li.transfer.minutes}分钟`,
            zh`${essentials(c).join('、')}都带上，房间里的东西再看一遍`,
          ]),
    });
    // 车上起身活动
    if (leg.durationMin > STRETCH_EVERY_MIN) {
      for (let t = STRETCH_EVERY_MIN, n = 1; ; t += STRETCH_EVERY_MIN, n += 1) {
        const at = addMinutes(leg.departAt, t);
        if (compareIso(addMinutes(leg.arriveAt, -STRETCH_QUIET_BEFORE_ARRIVAL_MIN), at) <= 0) break;
        const hours = t / 60;
        out.push({
          id: `rem-stretch-${leg.id}-${n}`,
          kind: 'stretch',
          triggerAt: at,
          mandarin:
            leg.mode === 'train'
              ? joinSentences([zh`坐了${hours}个小时了，起来走动走动，喝点温水`, '扶着椅背慢慢走，不着急'])
              : joinSentences([zh`飞了${hours}个小时了，喝点水`, '安全带指示灯灭了，可以起来走走']),
        });
      }
    }
    // 到站或落地前
    out.push({
      id: `rem-arriving-${leg.id}`,
      kind: 'arriving',
      triggerAt: addMinutes(leg.arriveAt, -ARRIVING_LEAD_MIN[leg.mode]),
      mandarin:
        leg.mode === 'train'
          ? joinSentences([zh`还有 15 分钟到${leg.toName}`, '把随身的东西收好，准备下车', '车停稳再起身，慢慢走'])
          : '快落地了，系好安全带，等飞机停稳再起身。',
    });
  }
  return out;
}

const hhmm = (time: string) => time.replace(':', '');

function dayReminders(c: Ctx): Draft[] {
  const out: Draft[] = [];
  for (const day of c.days) {
    const tourDay = !c.travelDates.has(day.date);
    for (const s of day.slots) {
      const at = toIso(day.date, s.start);
      const id = `${day.date}-${hhmm(s.start)}`;
      if (s.kind === 'medicine') {
        out.push({ id: `rem-medicine-${id}`, kind: 'medicine', triggerAt: at, mandarin: joinSentences([zh`到点了，${s.text}`, '用温水送服']) });
      }
      if (!tourDay) continue;
      if (s.kind === 'meal') out.push({ id: `rem-meal-${id}`, kind: 'meal', triggerAt: at, mandarin: joinSentences(['到吃饭的时间了', s.text]) });
      if (s.kind === 'rest') out.push({ id: `rem-nap-${id}`, kind: 'nap', triggerAt: at, mandarin: joinSentences(['到午休的时间了', s.text]) });
      if (s.kind === 'hotel') {
        out.push({ id: `rem-backHotel-${id}`, kind: 'backHotel', triggerAt: at, mandarin: joinSentences(['该回酒店了', s.text]) });
      }
    }
    if (!tourDay) continue;
    for (const s of outingSlots(day)) {
      const leave = outingLeave(day.date, s);
      out.push({
        id: `rem-dayLeave-${day.date}-${hhmm(s.start)}`,
        kind: 'dayLeave',
        triggerAt: addMinutes(leave.at, -DAY_LEAVE_LEAD_MIN),
        mandarin: joinSentences([zh`${leave.time}出门去${slotName(s)}`, transportLine(s), idLine(s), aidsLine(c, s)]),
      });
    }
  }
  return out;
}

function finalizeReminders(drafts: Draft[], now: string): Reminder[] {
  const seen = new Map<string, number>();
  return drafts
    .map((d, i) => ({ d, i }))
    .sort((a, b) => compareIso(a.d.triggerAt, b.d.triggerAt) || a.i - b.i)
    .map(({ d }): Reminder => {
      const n = (seen.get(d.id) ?? 0) + 1;
      seen.set(d.id, n);
      const mandarin = tidyText(d.mandarin);
      return {
        id: n === 1 ? d.id : `${d.id}-${n}`,
        kind: d.kind as ReminderKind,
        triggerAt: d.triggerAt,
        mandarin,
        dialect: mandarin,
        status: compareIso(d.triggerAt, now) < 0 ? 'skipped' : 'scheduled',
      };
    });
}

// ---------------------------------------------------------------------------
// 行程日期、每日卡片、行程概要
// ---------------------------------------------------------------------------

function tripDates(c: Ctx): string[] {
  const candidates = [
    ...c.legs.flatMap((l) => [dateOf(l.leg.departAt), dateOf(l.leg.arriveAt)]),
    ...c.days.map((d) => d.date),
    c.request.departDate,
    ...(c.request.returnDate ? [c.request.returnDate] : []),
  ].sort();
  const start = outboundOf(c) ? dateOf(outboundOf(c)!.leg.departAt) : candidates[0]!;
  const end = candidates.at(-1)!;
  const dates: string[] = [];
  for (let d = start; diffDays(d, end) <= 0; d = addDays(d, 1)) dates.push(d);
  return dates;
}

/** 某段大交通的概述：坐什么、几点出门、几点出发、座位、几点到、谁来接 */
function legSummary(c: Ctx, li: LegInfo): string[] {
  const { leg } = li;
  const outbound = leg.direction === 'outbound';
  const pickup = outbound ? c.plan.pickup : undefined;
  const lines = [
    zh`今天坐${leg.productId}${outbound ? '去' : '回'}${li.toCity}`,
    zh`${timeOf(li.leaveAt)}从${startPlace(c, li)}出门，${timeOf(leg.departAt)}从${leg.fromName}${departVerb(leg)}`,
    zh`座位是${li.seat.seatText}`,
    zh`${timeOf(leg.arriveAt)}到${leg.toName}`,
  ];
  if (pickup) lines.push(zh`${pickup.name}在${pickup.meetPoint}等你们${c.plan.hotel ? zh`，送你们去${c.plan.hotel.name}` : ''}`);
  else if (outbound && c.plan.hotel) lines.push(zh`出站后打车去${c.plan.hotel.name}`);
  else if (!outbound) lines.push(zh`到家给${c.childTitle}报个平安`);
  return lines;
}

/** 一个时间段的口语短句；当天只有一个景点时（标题已经说了去哪），出门这句不再重复景点名 */
function slotLines(c: Ctx, date: string, s: Slot, onlyAttraction = false): string[] {
  if (s.kind !== 'attraction') return [zh`${s.start}${s.text}`];
  const leave = outingLeave(date, s);
  return [
    onlyAttraction ? zh`${leave.time}出门` : zh`${leave.time}出门去${slotName(s)}`,
    transportLine(s),
    [s.entryMethod, s.entrance].filter(Boolean).join('，'),
    aidsLine(c, s),
  ].filter((x): x is string => !!x);
}

function dayCardOf(c: Ctx, date: string): DayCard {
  const legsToday = c.legs.filter((l) => dateOf(l.leg.departAt) === date);
  const day = c.days.find((d) => d.date === date);
  const slots = day?.slots ?? [];
  const names = [...new Set(slots.filter((s) => s.kind === 'attraction').map(slotName))];
  const travelTitle = legsToday.map((l) => `${l.leg.direction === 'outbound' ? '去' : '回'}${l.toCity}`).join('，');
  const title = `${dateLabel(date)} ${legsToday.length > 0 ? travelTitle : slots.length > 0 ? day!.title : '自由活动'}`;
  const items: { min: number; lines: string[] }[] = [];
  if (legsToday.length > 0) {
    for (const li of legsToday) {
      // 第一句（今天坐什么去哪）放在最前面，其余按出门时间和当天其他安排排序
      const [headline, ...rest] = legSummary(c, li);
      items.push({ min: -1, lines: [headline!] }, { min: toMinutes(timeOf(li.leaveAt)), lines: rest });
    }
  } else if (slots.length > 0) {
    if (names.length > 0) items.push({ min: -1, lines: [zh`今天去${names.join('、')}`] });
  } else {
    items.push({ min: -1, lines: ['今天没有安排，在酒店好好休息'] });
  }
  const onlyAttraction = legsToday.length === 0 && names.length === 1;
  for (const s of slots) {
    const min = s.kind === 'attraction' ? toMinutes(timeOf(outingLeave(date, s).at)) : toMinutes(s.start);
    items.push({ min, lines: slotLines(c, date, s, onlyAttraction) });
  }
  items.sort((a, b) => a.min - b.min);
  // 天气：乘车日说到达城市，其他日子说目的地
  const city = legsToday.at(-1)?.toCity ?? c.plan.destination;
  const w = weatherOf(c, city, date);
  const weather = w ? zh`${city}今天${w.weather}，${w.tempLow}到${w.tempHigh}度，${w.clothing}` : undefined;
  const mandarin = tidyText(joinSentences([...items.flatMap((i) => i.lines), weather]));
  return { date, title, mandarin, dialect: mandarin };
}

function overviewOf(c: Ctx, dates: readonly string[]): SpokenText {
  const out = outboundOf(c);
  const ret = returnOf(c);
  const city = c.plan.destination;
  const trip = c.request.packageType === 'visit' ? '探亲之行' : '之旅';
  const parts: (string | undefined)[] = [zh`${c.childTitle}给${c.elderTitles}安排了${dates.length}天的${city}${trip}`];
  if (out) {
    const { leg } = out;
    const pickup = c.plan.pickup;
    parts.push(
      zh`${dateText(dateOf(leg.departAt))}坐${productWord(leg)}去，${timeOf(leg.departAt)}从${leg.fromName}${departVerb(leg)}，${timeOf(leg.arriveAt)}到${leg.toName}` +
        (pickup ? zh`，${pickup.name}来接` : ''),
    );
  }
  const tours = c.days
    .filter((d) => d.slots.some((s) => s.kind === 'attraction'))
    .map((d) => zh`${monthDayText(d.date)}去${d.title}`);
  if (tours.length > 0) parts.push(tours.join('，'));
  if (c.plan.hotel) parts.push(zh`住${c.plan.hotel.name}`);
  if (ret) {
    const { leg } = ret;
    parts.push(zh`${dateText(dateOf(leg.departAt))}坐${productWord(leg)}回${ret.toCity}，${timeOf(leg.arriveAt)}到`);
  }
  const mandarin = tidyText(joinSentences(parts));
  return { mandarin, dialect: mandarin };
}

// ---------------------------------------------------------------------------
// 接站消息（需求 9.3；Property 13）
// ---------------------------------------------------------------------------

/** 发给接站人的照顾要点：行动能力、听力与视力、语言（表单自动生成的“会讲某某话”除外）、行李 */
function pickupCarePoints(c: Ctx): string[] {
  const points = groupProfile(
    c,
    (p) =>
      p.dimension === 'mobility' ||
      p.dimension === 'hearingVision' ||
      p.dimension === 'luggage' ||
      (p.dimension === 'language' && p.source !== 'form'),
  ).map((g) => (g.dimension === 'mobility' ? zh`${g.title}${g.text}，请在电梯出口等，帮忙拿一下行李` : zh`${g.title}${g.text}`));
  return points.length > 0 ? points : [zh`${c.elderTitles}年纪大了，请帮忙拿一下行李，走慢一点`];
}

function pickupMessageOf(c: Ctx): TripCard['pickupMessage'] {
  const pickup = c.plan.pickup;
  const out = outboundOf(c);
  if (!pickup || !out) return undefined;
  const { leg } = out;
  const who =
    c.elders.length > 1
      ? `两位老人（${c.elders.map((e) => `${e.title}${e.name}`).join('、')}）`
      : `${c.elders[0]!.title}${c.elders[0]!.name}`;
  const text = tidyText(
    joinSentences([
      zh`${pickup.name}您好，${dateText(dateOf(pickup.meetAt))}请到${leg.toName}接${who}`,
      zh`他们坐${productWord(leg)}，预计${timeOf(pickup.meetAt)}${leg.mode === 'train' ? '到站' : '落地'}`,
      zh`接站点：${pickup.meetPoint}`,
      zh`照顾要点：${pickupCarePoints(c).join('；')}`,
      zh`主联系人${c.primary.title}的电话：${c.primary.phone}`,
      zh`紧急联系人${c.request.emergencyContact.name}：${c.request.emergencyContact.phone}`,
    ]),
  );
  return { to: pickup.name, text };
}

// ---------------------------------------------------------------------------
// 常见问题
// ---------------------------------------------------------------------------

type FaqAnswer = { date?: string; answer: string };

function seatAnswer(c: Ctx, li: LegInfo): string {
  const { leg, seat } = li;
  const who = c.elders.length > 1 ? c.elders.map((e, i) => zh`${e.title}坐${seat.seats[i] ?? seat.seats[0]}`).join('，') : zh`座位是${seat.seats[0]}`;
  return joinSentences([
    zh`${dateText(dateOf(leg.departAt))}的${leg.productId}，${leg.seatClassName}` + (seat.coach ? zh`，${seat.coach}号车厢` : ''),
    who,
    seat.aisle && c.elders.length > 1 ? '都靠过道，起身方便' : seat.aisle ? '靠过道，起身方便' : undefined,
  ]);
}

function ticketGateAnswer(li: LegInfo): string {
  const { leg } = li;
  if (leg.mode === 'train') {
    return joinSentences([
      zh`在${leg.fromName}检票`,
      zh`检票口看大屏上${leg.productId}那一行，或者问工作人员`,
      '开车前 15 分钟左右开始检票，别走远',
    ]);
  }
  return joinSentences([
    zh`在${leg.fromName}${leg.fromTerminal ?? ''}登机`,
    zh`先到${leg.carrier}的柜台办值机`,
    '登机口看大屏或登机牌，或者问工作人员',
  ]);
}

function leaveTimeAnswer(c: Ctx, li: LegInfo): string {
  const { leg } = li;
  const outbound = leg.direction === 'outbound';
  return joinSentences([
    outbound ? zh`${dateText(dateOf(li.leaveAt))}${timeOf(li.leaveAt)}出门` : zh`${dateText(dateOf(li.leaveAt))}${timeOf(li.leaveAt)}从${startPlace(c, li)}出发`,
    zh`坐${productWord(leg)}${outbound ? '去' : '回'}${li.toCity}，${timeOf(leg.departAt)}从${leg.fromName}${departVerb(leg)}`,
    li.transfer && zh`${li.transfer.mode}去${leg.fromName}大约${li.transfer.minutes}分钟`,
  ]);
}

function packingAnswer(c: Ctx, li: LegInfo): string {
  const { leg } = li;
  const w = weatherOf(c, li.toCity, dateOf(leg.arriveAt));
  return joinSentences([
    zh`要带好：${essentials(c, '手机和充电器').join('、')}`,
    w && zh`${li.toCity}${w.tempLow}到${w.tempHigh}度，要穿${w.clothing}`,
    leg.direction === 'return' ? '走之前把房间里的东西再看一遍，别落下' : undefined,
  ]);
}

function weatherAnswers(c: Ctx, dates: readonly string[]): FaqAnswer[] {
  const out: FaqAnswer[] = [];
  // 不分日期的总体说明：目的地这几天的气温和穿衣（行程开始前问“北京冷不冷”时用）
  const dest = c.plan.destination;
  const ws = dates.map((d) => weatherOf(c, dest, d)).filter((w): w is Weather => w !== undefined);
  if (ws.length > 0) {
    const coldest = ws.reduce((a, b) => (b.tempLow < a.tempLow ? b : a));
    const high = Math.max(...ws.map((w) => w.tempHigh));
    out.push({
      answer: joinSentences([
        zh`${dest}${monthDayText(dates[0]!)}到${monthDayText(dates.at(-1)!)}，${coldest.tempLow}到${high}度`,
        zh`要穿${coldest.clothing}`,
        coldest.tips[0],
      ]),
    });
  } else {
    out.push({ answer: joinSentences([zh`${dest}的天气还查不到`, zh`出门前问问${c.childTitle}`]) });
  }
  for (const date of dates) {
    const li = c.legs.find((l) => dateOf(l.leg.departAt) === date);
    const cities = li ? [li.fromCity, li.toCity] : [dest];
    const last = weatherOf(c, cities.at(-1)!, date);
    out.push({
      date,
      answer: joinSentences([
        ...cities.map((city, i) => weatherSentence(city, weatherOf(c, city, date), i === 0 ? '今天' : '')),
        last?.tips[0],
      ]),
    });
  }
  return out;
}

function pickupAnswer(c: Ctx): string {
  const pickup = c.plan.pickup;
  const out = outboundOf(c);
  if (!pickup || !out) {
    return joinSentences(['这次没有安排接站', c.plan.hotel ? zh`出站后打车去${c.plan.hotel.name}` : undefined]);
  }
  const car = pickup.car;
  return joinSentences([
    car ? zh`${pickup.name}来接，开${car.vehicle}，车牌是${car.plate}` : zh`${pickup.name}来接`,
    zh`${timeOf(pickup.meetAt)}到${out.leg.toName}后，在${pickup.meetPoint}等你们`,
    pickup.phone && zh`${pickup.name}的电话是${pickup.phone}`,
  ]);
}

function hotelAnswer(c: Ctx): string {
  const h = c.plan.hotel;
  if (!h) return '这次没有订酒店。';
  return joinSentences([
    zh`住${h.name}，${h.roomName}`,
    zh`地址是${h.address}`,
    zh`${monthDayText(h.checkIn)}入住，${monthDayText(h.checkOut)}退房`,
    zh`最近的地铁：${h.metro}`,
  ]);
}

function medicineAnswer(c: Ctx): string {
  const items = groupProfile(c, (p) => p.dimension === 'health' && p.text.includes('药'));
  if (items.length === 0) return joinSentences(['没有记录要按时吃的药', zh`有需要就问问${c.childTitle}`]);
  const hasSlots = c.days.some((d) => d.slots.some((s) => s.kind === 'medicine'));
  return joinSentences([...items.map((g) => `${g.title}${g.text}`), hasSlots ? '到时间我会提醒您' : undefined]);
}

function returnTripAnswer(c: Ctx): string {
  const ret = returnOf(c);
  if (!ret) return joinSentences(['这次没有订返程', zh`回程的安排问问${c.childTitle}`]);
  const { leg } = ret;
  return joinSentences([
    zh`${dateText(dateOf(leg.departAt))}回${ret.toCity}`,
    zh`${timeOf(ret.leaveAt)}从${startPlace(c, ret)}出发，坐${productWord(leg)}，${timeOf(leg.departAt)}从${leg.fromName}${departVerb(leg)}`,
    zh`${timeOf(leg.arriveAt)}到${leg.toName}`,
  ]);
}

function faqAnswers(c: Ctx, faq: Faq, dates: readonly string[], dayCards: readonly DayCard[]): FaqAnswer[] {
  const perLeg = (f: (li: LegInfo) => string): FaqAnswer[] => c.legs.map((li) => ({ date: dateOf(li.leg.departAt), answer: f(li) }));
  switch (faq.answerKey) {
    case 'leaveTime':
      return perLeg((li) => leaveTimeAnswer(c, li));
    case 'ticketGate':
      return perLeg(ticketGateAnswer);
    case 'seat':
      return perLeg((li) => seatAnswer(c, li));
    case 'packing':
      return perLeg((li) => packingAnswer(c, li));
    case 'weather':
      return weatherAnswers(c, dates);
    case 'today':
      return dayCards.map((d) => ({ date: d.date, answer: d.mandarin }));
    case 'pickup':
      return [{ answer: pickupAnswer(c) }];
    case 'hotel':
      return [{ answer: hotelAnswer(c) }];
    case 'medicine':
      return [{ answer: medicineAnswer(c) }];
    case 'returnTrip':
      return [{ answer: returnTripAnswer(c) }];
  }
}

function faqOf(c: Ctx, dates: readonly string[], dayCards: readonly DayCard[]): TripCardFaq[] {
  return c.dataset.listFaq().flatMap((f) =>
    faqAnswers(c, f, dates, dayCards).map((a): TripCardFaq => {
      const answer = tidyText(a.answer);
      return {
        id: f.id,
        label: f.label,
        question: f.question,
        answerKey: f.answerKey,
        ...(a.date !== undefined ? { date: a.date } : {}),
        answerMandarin: answer,
        answerDialect: answer,
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// compileTripCard
// ---------------------------------------------------------------------------

/**
 * 编译行程卡（纯函数）：陪行步骤（每段大交通 6 步，去程和返程都有）、提醒、每日卡片、行程概要、常见问题答案和接站消息。
 * 所有 dialect 先填普通话原文；delivered、opened、tripEnded 为 false，compiled 两项为 false。
 */
export function compileTripCard(input: CompileTripCardInput): TripCard {
  const c = buildCtx(input);
  const dates = tripDates(c);
  const dayCards = dates.map((d) => dayCardOf(c, d));
  const pickupMessage = pickupMessageOf(c);
  return {
    orderId: input.order.id,
    primaryElderId: c.primary.id,
    legs: c.legs.map((li) => legGuideOf(c, li)),
    days: c.days,
    reminders: finalizeReminders([...legReminders(c), ...dayReminders(c)], input.now),
    faq: faqOf(c, dates, dayCards),
    overview: overviewOf(c, dates),
    dayCards,
    ...(pickupMessage ? { pickupMessage } : {}),
    compiled: { dialectDone: false, audioDone: false },
    delivered: false,
    opened: false,
    tripEnded: false,
  };
}
