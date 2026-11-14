// 方案组装与计价（设计文档组件 7 的 PlanAssembler；Property 1、3、4）。
// submit_plan 交回的方案草稿只有编号和每日安排，这里把编号换成数据集实体并校验，再计算建议出门时间、
// 分项价格、合计和超出预算的金额，得到可以直接展示的 Plan。
// 校验失败时返回中文错误列表（指出哪一项编号不存在或不合理），交还模型重试。
// computeLeaveTime、priceLineItems、sumLineItems、overBudgetOf 是纯函数，单独导出供属性测试使用。
import {
  closedOn,
  fullTicketPriceOn,
  HOTEL_ELDER_TAG_NAMES,
  runsOn,
  scheduleOn,
  ticketPriceFor,
  type Attraction,
  type Dataset,
  type MobilityAid,
  type SeniorDiscount,
  type Service,
  type Station,
} from '../dataset';
import { addDays, addMinutes, compareIso, dateOf, diffDays, isValidDate, isValidTime, timeOf, toMinutes } from '../../shared/time';
import { DEFAULT_HOME_TO_STATION_MIN } from '../../shared/trip-request';
import type { DayPlan, Leg, LineItem, Mode, Plan, PlanService, Slot, TripRequest } from '../../shared/types';
import type { LegDraft, PlanDraft } from './submit-plan';

// ---------------------------------------------------------------------------
// 纯函数：出门时间
// ---------------------------------------------------------------------------

/** 预留时间（分钟）：高铁 60、飞机 120（需求 3.6） */
export const STATION_BUFFER_MIN: Readonly<Record<Mode, number>> = { train: 60, flight: 120 };

/**
 * 建议出门时间 = 出发时间 − 从家到站时间（未填按 60 分钟，defaulted 为 true）− 预留时间（需求 2.8、3.6）。
 * 结果为北京时间 ISO，可以跨到前一天。
 */
export function computeLeaveTime(
  departAt: string,
  mode: Mode,
  homeToStationMin?: number,
): { leaveAt: string; defaulted: boolean } {
  const defaulted = homeToStationMin === undefined;
  const home = homeToStationMin ?? DEFAULT_HOME_TO_STATION_MIN;
  return { leaveAt: addMinutes(departAt, -(home + STATION_BUFFER_MIN[mode])), defaulted };
}

// ---------------------------------------------------------------------------
// 纯函数：门票说明、分项价格、合计、超出预算
// ---------------------------------------------------------------------------

export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** 每间房最多住 2 人 */
export const MAX_GUESTS_PER_ROOM = 2;

/** 老年人优惠的简短说明，如 60 周岁以上半价、65 周岁以上免票 */
export function seniorRuleLabel(rule: SeniorDiscount): string {
  switch (rule.discount) {
    case 'half':
      return `${rule.minAge} 周岁以上半价`;
    case 'free':
      return `${rule.minAge} 周岁以上免票`;
    case 'fixed':
      return `${rule.minAge} 周岁以上优惠价 ${rule.fixedPrice ?? ''} 元`;
  }
}

/** 某位长辈某天的门票说明：免费 | 全价 | 老年人优惠（与 ticketPriceFor 取同一档） */
export function ticketLabel(attraction: Attraction, date: string, age?: number): string {
  if (fullTicketPriceOn(attraction, date) === 0) return '免费';
  if (age === undefined) return '全价';
  const rule = attraction.ticket.senior.filter((r) => age >= r.minAge).sort((a, b) => b.minAge - a.minAge)[0];
  return rule ? seniorRuleLabel(rule) : '全价';
}

/** 景点时间段的门票说明：各位长辈相同时写一次，不同时分别写明；都是全价时不写 */
export function ticketNoteFor(
  attraction: Attraction,
  date: string,
  elders: readonly { title: string; age?: number }[],
): string | undefined {
  const labels = elders.map((e) => ticketLabel(attraction, date, e.age));
  if (labels.length === 0 || labels.every((l) => l === '全价')) return undefined;
  if (labels.every((l) => l === labels[0])) return labels[0];
  return elders.map((e, i) => `${e.title}：${labels[i]}`).join('；');
}

export interface PricingInput {
  /** 出行长辈：车票、机票和代步设施按人数，门票按每位长辈的年龄分别计价 */
  elders: readonly { title: string; age?: number }[];
  legs: readonly Pick<Leg, 'direction' | 'mode' | 'productId' | 'fromName' | 'toName' | 'seatClassName' | 'price'>[];
  hotel?: { hotelId: string; name: string; roomName: string; pricePerNight: number; nights: number; rooms: number };
  /** 每个景点每天一次：门票按每位长辈，代步设施按人数 */
  visits: readonly { attraction: Attraction; date: string; aids: readonly MobilityAid[] }[];
  /** 车站和机场服务、接站专车：按次 */
  services: readonly Pick<Service, 'id' | 'type' | 'name' | 'price'>[];
  /** 套餐的 AI 陪行服务费 */
  aiService?: { packageId: string; name: string; fee: number };
}

function lineItem(
  category: LineItem['category'],
  refId: string,
  name: string,
  unitPrice: number,
  qty: number,
  date?: string,
): LineItem {
  return { category, refId, name, unitPrice, qty, amount: round2(unitPrice * qty), ...(date !== undefined ? { date } : {}) };
}

/**
 * 分项价格（需求 3.2、8.1）：车票和机票按人数；酒店按晚数 × 间数；门票按每位长辈（免票也列出，单价 0）；
 * 代步设施按人数；服务和接站专车按次；最后是 AI 陪行服务费。amount = unitPrice × qty（两位小数）。
 */
export function priceLineItems(input: PricingInput): LineItem[] {
  const people = input.elders.length;
  const items: LineItem[] = [];
  for (const leg of input.legs) {
    const dir = leg.direction === 'outbound' ? '去程' : '返程';
    items.push(
      lineItem(leg.mode, leg.productId, `${dir} ${leg.productId} ${leg.fromName}→${leg.toName} ${leg.seatClassName}`, leg.price, people),
    );
  }
  const h = input.hotel;
  if (h) {
    items.push(
      lineItem('hotel', h.hotelId, `${h.name} ${h.roomName}（${h.nights} 晚 × ${h.rooms} 间）`, h.pricePerNight, h.nights * h.rooms),
    );
  }
  for (const v of input.visits) {
    for (const e of input.elders) {
      const label = ticketLabel(v.attraction, v.date, e.age);
      const price = ticketPriceFor(v.attraction, { date: v.date, ...(e.age !== undefined ? { age: e.age } : {}) });
      items.push(lineItem('ticket', v.attraction.id, `${v.attraction.name}门票（${e.title}，${label}）`, price, 1, v.date));
    }
    for (const aid of v.aids) {
      const name = aid.priceNote ? `${aid.name}（${aid.priceNote}）` : aid.name;
      items.push(lineItem('aid', v.attraction.id, name, aid.price, people, v.date));
    }
  }
  for (const s of input.services) {
    items.push(lineItem(s.type === 'car' ? 'car' : 'service', s.id, s.name, s.price, 1));
  }
  if (input.aiService) {
    const a = input.aiService;
    items.push(lineItem('aiService', a.packageId, `${a.name} AI 陪行服务费`, a.fee, 1));
  }
  return items;
}

/** 合计 = 各分项金额之和（两位小数） */
export function sumLineItems(items: readonly LineItem[]): number {
  return round2(items.reduce((sum, item) => sum + item.amount, 0));
}

/** 超出预算的金额：有预算且合计大于预算时为 合计 − 预算，否则为 undefined（需求 6.7） */
export function overBudgetOf(total: number, budget?: number): number | undefined {
  return budget !== undefined && total > budget ? round2(total - budget) : undefined;
}

// ---------------------------------------------------------------------------
// assemblePlan：编号换成实体、校验、计价
// ---------------------------------------------------------------------------

export type AssembleResult = { ok: true; plan: Plan } | { ok: false; errors: string[] };

const DIRECTION_NAMES = { outbound: '去程', return: '返程' } as const;

/** 车次和航班的统一视图 */
interface Product {
  id: string;
  fromId: string;
  toId: string;
  departTime: string;
  arriveTime: string;
  arriveDayOffset: number;
  durationMin: number;
  runDays: 'daily' | number[];
  classes: readonly { code: string; name: string; price: number; available: boolean }[];
  carrier: string;
  fromTerminal?: string;
  toTerminal?: string;
}

function productOf(dataset: Dataset, mode: Mode, id: string): Product | undefined {
  if (mode === 'train') {
    const t = dataset.getTrain(id);
    if (!t) return undefined;
    return {
      id: t.id,
      fromId: t.fromStationId,
      toId: t.toStationId,
      departTime: t.departTime,
      arriveTime: t.arriveTime,
      arriveDayOffset: t.arriveDayOffset,
      durationMin: t.durationMin,
      runDays: t.runDays,
      classes: t.seatClasses,
      carrier: t.trainModel,
    };
  }
  const f = dataset.getFlight(id);
  if (!f) return undefined;
  return {
    id: f.id,
    fromId: f.fromAirportId,
    toId: f.toAirportId,
    departTime: f.departTime,
    arriveTime: f.arriveTime,
    arriveDayOffset: f.arriveDayOffset,
    durationMin: f.durationMin,
    runDays: f.runDays,
    classes: f.cabins,
    carrier: f.airline,
    fromTerminal: f.fromTerminal,
    toTerminal: f.toTerminal,
  };
}

function metroText(m: { line: string; station: string; exit?: string; walkMin: number }): string {
  return `${m.line}${m.station}${m.exit ? ` ${m.exit}` : ''}，步行 ${m.walkMin} 分钟`;
}

/**
 * 把方案草稿换成完整方案。规则见任务 4.3：
 * - 大交通：车次或航班存在、当天开行（去程 departDate，返程 returnDate）、起止城市与出发地和目的地一致、席别存在且有票；
 * - 服务：编号存在，所属站点是方案中用到的车站或机场；接站专车只能放在 pickup；
 * - 接站：car 用去程到达站的接站专车，family 用出行信息中的接站人和到达站的接站点；
 * - 酒店：在目的地、房型可订；入住为去程到达日，退房为返程出发日；每间最多 2 人；
 * - 每日行程：日期在行程内；景点存在、在目的地、当天开放；代步设施名称必须是该景点的；按酒店片区填当地交通建议。
 */
export function assemblePlan(draft: PlanDraft, request: TripRequest, dataset: Dataset): AssembleResult {
  const errors: string[] = [];
  const err = (message: string) => {
    if (!errors.includes(message)) errors.push(message);
  };
  const elders = request.elders;
  const travelers = elders.length;
  const origin = dataset.resolveCity(request.origin) ?? request.origin;
  const destination = request.destination !== undefined ? (dataset.resolveCity(request.destination) ?? request.destination) : undefined;
  if (destination === undefined) {
    return {
      ok: false,
      errors: ['还没有选定目的地：请先在 destinationOptions 中推荐 2～3 个目的地（plan 为 null），等子女选定后再提交方案'],
    };
  }
  const stationName = (id: string) => dataset.getStation(id)?.name ?? id;

  // 1. 大交通 ---------------------------------------------------------------
  const resolveLeg = (d: LegDraft, date: string, fromCity: string, toCity: string): Leg | undefined => {
    const dir = DIRECTION_NAMES[d.direction];
    const kindName = d.mode === 'train' ? '车次' : '航班';
    const p = productOf(dataset, d.mode, d.productId);
    if (!p) {
      const other = d.mode === 'train' ? dataset.getFlight(d.productId) : dataset.getTrain(d.productId);
      const hint = other
        ? `（${d.productId} 是${d.mode === 'train' ? '航班，mode 应为 flight' : '高铁车次，mode 应为 train'}）`
        : `，请使用 ${d.mode === 'train' ? 'search_trains' : 'search_flights'} 查到的编号`;
      err(`${dir}${kindName} ${d.productId} 不存在${hint}`);
      return undefined;
    }
    let ok = true;
    if (!runsOn(p.runDays, date)) {
      err(`${dir}${kindName} ${p.id} 在 ${date} 不开行，请换一班`);
      ok = false;
    }
    const from = dataset.getStation(p.fromId) as Station;
    const to = dataset.getStation(p.toId) as Station;
    if (from.city !== fromCity) {
      err(`${dir}${kindName} ${p.id} 从${from.name}（${from.city}）出发，${dir}应从${fromCity}出发`);
      ok = false;
    }
    if (to.city !== toCity) {
      err(`${dir}${kindName} ${p.id} 到达${to.name}（${to.city}），${dir}应到达${toCity}`);
      ok = false;
    }
    const seat = p.classes.find((c) => c.code === d.seatClass);
    if (!seat) {
      const choices = p.classes.map((c) => `${c.code}（${c.name}${c.available ? '' : '，无票'}）`).join('、');
      err(`${dir}${kindName} ${p.id} 没有${d.mode === 'train' ? '席别' : '舱位'} ${d.seatClass}，可选：${choices}`);
      ok = false;
    } else if (!seat.available) {
      err(`${dir}${kindName} ${p.id} 的${seat.name}已无票，请换${d.mode === 'train' ? '席别或车次' : '舱位或航班'}`);
      ok = false;
    }
    if (!ok || !seat) return undefined;
    const { departAt, arriveAt } = scheduleOn(p, date);
    const seatPref = d.seatPref?.trim();
    return {
      id: `leg-${d.direction}`,
      direction: d.direction,
      mode: d.mode,
      productId: p.id,
      fromId: p.fromId,
      toId: p.toId,
      departAt,
      arriveAt,
      seatClass: seat.code,
      ...(seatPref ? { seatPref } : {}),
      fromName: from.name,
      toName: to.name,
      ...(p.fromTerminal !== undefined ? { fromTerminal: p.fromTerminal } : {}),
      ...(p.toTerminal !== undefined ? { toTerminal: p.toTerminal } : {}),
      carrier: p.carrier,
      durationMin: p.durationMin,
      seatClassName: seat.name,
      price: seat.price,
    };
  };

  const outDrafts = draft.legs.filter((l) => l.direction === 'outbound');
  const retDrafts = draft.legs.filter((l) => l.direction === 'return');
  if (outDrafts.length === 0) err('缺少去程大交通：legs 中要有一段 direction 为 outbound');
  if (outDrafts.length > 1) err('去程只能有一段大交通（演示数据中都是直达的车次和航班）');
  if (retDrafts.length > 1) err('返程只能有一段大交通（演示数据中都是直达的车次和航班）');
  if (request.returnDate !== undefined && retDrafts.length === 0) {
    err(`缺少返程大交通：返程日期是 ${request.returnDate}，legs 中要有一段 direction 为 return`);
  }
  if (request.returnDate === undefined && retDrafts.length > 0) err('出行信息没有返程日期，不需要返程大交通');

  const outbound = outDrafts.length === 1 ? resolveLeg(outDrafts[0]!, request.departDate, origin, destination) : undefined;
  const ret =
    retDrafts.length === 1 && request.returnDate !== undefined
      ? resolveLeg(retDrafts[0]!, request.returnDate, destination, origin)
      : undefined;
  if (outbound && ret && compareIso(ret.departAt, outbound.arriveAt) <= 0) {
    err(`返程 ${ret.productId} ${ret.departAt.slice(0, 10)} ${timeOf(ret.departAt)} 出发，早于去程到达时间`);
  }
  const legs = [outbound, ret].filter((l): l is Leg => l !== undefined);
  const legsOk = outbound !== undefined && (request.returnDate === undefined || ret !== undefined);
  const usedStations = new Set(legs.flatMap((l) => [l.fromId, l.toId]));

  // 2. 车站和机场服务 ---------------------------------------------------------
  const services: PlanService[] = [];
  for (const id of [...new Set(draft.serviceIds.map((s) => s.trim()).filter((s) => s !== ''))]) {
    const s = dataset.getService(id);
    if (!s) {
      err(`服务 ${id} 不存在，请使用 list_services 查到的服务编号`);
      continue;
    }
    if (s.type === 'car') {
      if (draft.pickup.type === 'car' && draft.pickup.serviceId === id) continue; // 已在接站安排中
      err(`接站专车 ${id} 请填在 pickup.serviceId（pickup.type 为 car），不要放在 serviceIds 中`);
      continue;
    }
    if (legsOk && !usedStations.has(s.stationId)) {
      err(`服务 ${id}（${s.name}）属于${stationName(s.stationId)}，方案中的大交通不经过这里`);
      continue;
    }
    services.push({ id: s.id, type: s.type, name: s.name, stationId: s.stationId, meetPoint: s.meetPoint, price: s.price });
  }

  // 3. 接站 ------------------------------------------------------------------
  let pickup: Plan['pickup'];
  let carService: Service | undefined;
  if (draft.pickup.type === 'car') {
    const id = draft.pickup.serviceId?.trim();
    const s = id ? dataset.getService(id) : undefined;
    if (!id) err('pickup.type 为 car 时要填 pickup.serviceId：去程到达站或机场的接站专车编号（list_services 中 type 为 car 的服务）');
    else if (!s) err(`接站专车 ${id} 不存在，请使用 list_services 查到的服务编号`);
    else if (s.type !== 'car' || !s.car) err(`服务 ${id}（${s.name}）不是接站专车`);
    else if (outbound && s.stationId !== outbound.toId) {
      err(`接站专车 ${id} 在${stationName(s.stationId)}，去程到达的是${outbound.toName}，请用 list_services 查 ${outbound.toId} 的接站专车`);
    } else if (outbound) {
      carService = s;
      pickup = {
        type: 'car',
        serviceId: s.id,
        name: s.car.driverTitle,
        phone: s.car.driverPhone,
        meetPoint: s.car.pickupPoint,
        meetAt: outbound.arriveAt,
        car: {
          vehicle: s.car.vehicle,
          driverTitle: s.car.driverTitle,
          driverPhone: s.car.driverPhone,
          plate: s.car.plate,
          pickupPoint: s.car.pickupPoint,
        },
      };
    }
  } else if (draft.pickup.type === 'family' && outbound) {
    const station = dataset.getStation(outbound.toId) as Station;
    const point = station.pickupPoints.find((p) => p.kind === 'meetPoint') ?? station.pickupPoints[0]!;
    pickup = {
      type: 'family',
      name: request.pickup.name ?? '家人',
      ...(request.pickup.phone !== undefined ? { phone: request.pickup.phone } : {}),
      meetPoint: `${point.name}（${point.location}）`,
      meetAt: outbound.arriveAt,
    };
  }

  // 4. 每日行程的日期范围（酒店退房日也要用到）---------------------------------
  const tripStart = request.departDate;
  const tripEnd =
    request.returnDate ?? (request.days !== undefined ? addDays(request.departDate, request.days - 1) : undefined);
  const dayDates = draft.days.map((d) => d.date).filter((d) => isValidDate(d));

  // 5. 酒店 ------------------------------------------------------------------
  let hotel: Plan['hotel'];
  let hotelAreaId: string | undefined;
  if (draft.hotel) {
    const { hotelId, roomTypeId } = draft.hotel;
    const h = dataset.getHotel(hotelId);
    const room = h ? dataset.getRoomType(hotelId, roomTypeId) : undefined;
    if (!h) err(`酒店 ${hotelId} 不存在，请使用 search_hotels 查到的酒店编号`);
    else if (h.city !== destination) err(`酒店 ${hotelId}（${h.name}）在${h.city}，不在目的地${destination}`);
    else if (!room) {
      err(`${h.name}没有房型 ${roomTypeId}，可选：${h.roomTypes.map((r) => `${r.id}（${r.name}${r.available ? '' : '，不可订'}）`).join('、')}`);
    } else if (!room.available) err(`${h.name}的${room.name}（${roomTypeId}）已订满，请换房型或酒店`);
    else {
      const checkIn = outbound ? dateOf(outbound.arriveAt) : request.departDate;
      const lastDay = [...dayDates].sort().at(-1) ?? tripEnd ?? checkIn;
      const checkOut = ret ? dateOf(ret.departAt) : addDays(lastDay, 1);
      const nights = Math.max(1, diffDays(checkOut, checkIn));
      const areaName = dataset.getDestination(h.city)?.hotelAreas.find((a) => a.id === h.areaId)?.name ?? h.areaId;
      hotelAreaId = h.areaId;
      hotel = {
        hotelId: h.id,
        roomTypeId: room.id,
        nights,
        rooms: Math.max(1, Math.ceil(travelers / MAX_GUESTS_PER_ROOM)),
        name: h.name,
        roomName: room.name,
        address: h.address,
        areaName,
        metro: metroText(h.metro),
        elderTagNames: h.elderTags.map((t) => HOTEL_ELDER_TAG_NAMES[t]),
        pricePerNight: room.price,
        checkIn,
        checkOut,
      };
    }
  }

  // 6. 每日行程 --------------------------------------------------------------
  const visits = new Map<string, { attraction: Attraction; date: string; aids: Map<string, MobilityAid> }>();
  const seenDates = new Set<string>();
  const days: DayPlan[] = [];
  for (const day of draft.days) {
    const date = day.date.trim();
    if (!isValidDate(date)) {
      err(`每日行程的日期应为 YYYY-MM-DD，收到“${day.date}”`);
      continue;
    }
    if (diffDays(date, tripStart) < 0 || (tripEnd !== undefined && diffDays(date, tripEnd) > 0)) {
      err(`${date} 不在行程日期内（${tripStart}${tripEnd !== undefined ? ` 至 ${tripEnd}` : ' 起'}）`);
      continue;
    }
    if (seenDates.has(date)) {
      err(`${date} 出现了多次，同一天的安排请写在一个 days 条目里`);
      continue;
    }
    seenDates.add(date);

    const slots: Slot[] = [];
    day.slots.forEach((s, j) => {
      const where = `${date} 第 ${j + 1} 项`;
      const start = s.start.trim();
      const end = s.end?.trim() || undefined;
      if (!isValidTime(start)) err(`${where}：start 应为 HH:mm，收到“${s.start}”`);
      if (end !== undefined && !isValidTime(end)) err(`${where}：end 应为 HH:mm，收到“${s.end}”`);
      else if (end !== undefined && isValidTime(start) && toMinutes(end) < toMinutes(start)) {
        err(`${where}：结束时刻 ${end} 早于开始时刻 ${start}`);
      }

      const attractionId = s.attractionId?.trim() || undefined;
      let attraction: Attraction | undefined;
      if (attractionId !== undefined) {
        const a = dataset.getAttraction(attractionId);
        if (!a) err(`${where}：景点 ${attractionId} 不存在，请使用 search_attractions 查到的景点编号`);
        else if (a.city !== destination) err(`${where}：${a.name}在${a.city}，不在目的地${destination}`);
        else {
          const closed = closedOn(a, date);
          if (closed.closed) err(`${date}：${closed.reason}，请换一天或换景点`);
          else attraction = a;
        }
      } else if (s.kind === 'attraction') {
        err(`${where}：kind 为 attraction 时要填 attractionId`);
      }

      const aidNames = [...new Set(s.aids.map((n) => n.trim()).filter((n) => n !== ''))];
      const aids: MobilityAid[] = [];
      if (aidNames.length > 0 && attractionId === undefined) err(`${where}：aids 只能用于景点，要同时填 attractionId`);
      if (attraction) {
        for (const name of aidNames) {
          const aid = attraction.mobilityAids.find((m) => m.name === name);
          if (aid) aids.push(aid);
          else {
            const choices = attraction.mobilityAids.map((m) => m.name).join('、') || '无';
            err(`${where}：${attraction.name}没有代步设施“${name}”，可选：${choices}`);
          }
        }
        const key = `${attraction.id} ${date}`;
        const visit = visits.get(key) ?? { attraction, date, aids: new Map<string, MobilityAid>() };
        for (const aid of aids) visit.aids.set(aid.name, aid);
        visits.set(key, visit);
      }

      const walkLevel = s.walkLevel ?? attraction?.walkLevel;
      const transport = attraction && hotelAreaId ? attraction.transport.find((t) => t.fromAreaId === hotelAreaId) : undefined;
      const ticketNote = attraction ? ticketNoteFor(attraction, date, elders) : undefined;
      slots.push({
        start,
        ...(end !== undefined ? { end } : {}),
        kind: s.kind,
        ...(attraction ? { attractionId: attraction.id, attractionName: attraction.name } : {}),
        text: s.text,
        ...(walkLevel ? { walkLevel } : {}),
        ...(transport ? { localTransport: { mode: transport.mode, minutes: transport.minutes, cost: transport.cost } } : {}),
        ...(aids.length > 0 ? { aids: aids.map((a) => a.name) } : {}),
        ...(ticketNote ? { ticketNote } : {}),
      });
    });
    const minutesOf = (t: string) => (isValidTime(t) ? toMinutes(t) : 0);
    slots.sort((a, b) => minutesOf(a.start) - minutesOf(b.start));
    days.push({ date, title: day.title, slots });
  }
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  // 7. 套餐 ------------------------------------------------------------------
  const pkg = dataset.getPackage(request.packageType);
  if (!pkg) err(`套餐 ${request.packageType} 不存在`);

  if (errors.length > 0 || !outbound || !pkg) {
    return { ok: false, errors: errors.length > 0 ? errors : ['方案缺少去程大交通'] };
  }

  // 8. 计价与出门时间 ----------------------------------------------------------
  const orderedVisits = [...visits.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const lineItems = priceLineItems({
    elders,
    legs,
    ...(hotel ? { hotel } : {}),
    visits: orderedVisits.map((v) => ({ attraction: v.attraction, date: v.date, aids: [...v.aids.values()] })),
    services: [...services, ...(carService ? [carService] : [])],
    aiService: { packageId: pkg.id, name: pkg.name, fee: pkg.aiServiceFee },
  });
  const total = sumLineItems(lineItems);
  const overBudget = overBudgetOf(total, request.budget);
  const leave = computeLeaveTime(outbound.departAt, outbound.mode, request.homeToStationMin);

  const plan: Plan = {
    destination,
    travelers,
    legs,
    serviceIds: services.map((s) => s.id),
    services,
    ...(pickup ? { pickup } : {}),
    ...(hotel ? { hotel } : {}),
    days,
    leaveAt: leave.leaveAt,
    leaveAtDefaulted: leave.defaulted,
    lineItems,
    total,
    ...(overBudget !== undefined ? { overBudget } : {}),
  };
  return { ok: true, plan };
}
