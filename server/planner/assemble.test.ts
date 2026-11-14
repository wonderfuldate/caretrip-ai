// 方案组装与计价的单元测试：用 server/data 的真实演示数据和演示故事的出行信息。
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadDatasetFromDir } from '../dataset';
import type { TripRequest } from '../../shared/types';
import { assemblePlan, computeLeaveTime, overBudgetOf, priceLineItems, sumLineItems } from './assemble';
import type { PlanDraft, SlotDraft } from './submit-plan';

const DATA_DIR = fileURLToPath(new URL('../data', import.meta.url));
const ds = loadDatasetFromDir(DATA_DIR);
const demoRequest = (): TripRequest => structuredClone(ds.getDemoStory().request) as TripRequest;

const slot = (start: string, kind: SlotDraft['kind'], text: string, extra: Partial<SlotDraft> = {}): SlotDraft => ({
  start,
  end: null,
  kind,
  attractionId: null,
  text,
  walkLevel: null,
  aids: [],
  ...extra,
});

const tourDay = (date: string, title: string, attractionId: string, aids: string[] = []) => ({
  date,
  title,
  slots: [
    slot('09:00', 'attraction', `游览${title}`, { end: '11:30', attractionId, aids }),
    slot('12:00', 'meal', '午饭，软烂清淡'),
    slot('13:30', 'rest', '回酒店午睡'),
  ],
});

/** 演示主线：去程 G66 一等座、返程 CZ3106 经济舱、北京西站接站专车、新侨诺富特适老双床房、4 个游玩日 */
const demoDraft = (): PlanDraft => ({
  legs: [
    { direction: 'outbound', mode: 'train', productId: 'G66', seatClass: 'first', seatPref: '靠过道' },
    { direction: 'return', mode: 'flight', productId: 'CZ3106', seatClass: 'economy', seatPref: null },
  ],
  serviceIds: ['gzs-guide', 'pkx-wheelchair', 'pkx-priority', 'can-wheelchair'],
  pickup: { type: 'car', serviceId: 'bjw-car' },
  hotel: { hotelId: 'bj-hotel-xinqiao-novotel', roomTypeId: 'elder-twin' },
  days: [
    tourDay('2026-10-29', '故宫', 'bj-palace-museum'),
    tourDay('2026-10-30', '八达岭长城', 'bj-badaling', ['八达岭北索道']),
    tourDay('2026-10-31', '颐和园', 'bj-summer-palace'),
    tourDay('2026-11-01', '天坛', 'bj-temple-of-heaven'),
  ],
});

function assembleOk(draft: PlanDraft, request = demoRequest()) {
  const r = assemblePlan(draft, request, ds);
  if (!r.ok) throw new Error(`组装失败：${r.errors.join('；')}`);
  return r.plan;
}

function assembleErrors(draft: PlanDraft, request = demoRequest()): string[] {
  const r = assemblePlan(draft, request, ds);
  if (r.ok) throw new Error('应当组装失败');
  return r.errors;
}

describe('assemblePlan：演示主线', () => {
  it('合计 9031 元，超出预算 1031 元，08:10 出门', () => {
    const plan = assembleOk(demoDraft());
    expect(plan.lineItems.map((i) => [i.category, i.name, i.unitPrice, i.qty, i.amount])).toEqual([
      ['train', '去程 G66 广州南站→北京西站 一等座', 1380, 2, 2760],
      ['flight', '返程 CZ3106 北京大兴国际机场→广州白云国际机场 经济舱', 1100, 2, 2200],
      ['hotel', '北京新侨诺富特饭店 适老双床房（4 晚 × 1 间）', 818, 4, 3272],
      ['ticket', '故宫博物院门票（妈妈，60 周岁以上半价）', 30, 1, 30],
      ['ticket', '故宫博物院门票（爸爸，60 周岁以上半价）', 30, 1, 30],
      ['ticket', '八达岭长城门票（妈妈，60 周岁以上免票）', 0, 1, 0],
      ['ticket', '八达岭长城门票（爸爸，60 周岁以上免票）', 0, 1, 0],
      ['aid', '八达岭北索道（往返 140 元、单程 100 元，60 周岁以上不打折）', 140, 2, 280],
      ['ticket', '颐和园门票（妈妈，65 周岁以上免票）', 0, 1, 0],
      ['ticket', '颐和园门票（爸爸，65 周岁以上免票）', 0, 1, 0],
      ['ticket', '天坛公园门票（妈妈，65 周岁以上免票）', 0, 1, 0],
      ['ticket', '天坛公园门票（爸爸，65 周岁以上免票）', 0, 1, 0],
      ['service', '重点旅客进站引导', 0, 1, 0],
      ['service', '南航机场轮椅服务', 0, 1, 0],
      ['service', '爱心通道', 0, 1, 0],
      ['service', '到达轮椅接机', 0, 1, 0],
      ['car', '北京西站接站专车', 260, 1, 260],
      ['aiService', '孝心旅行 AI 陪行服务费', 199, 1, 199],
    ]);
    expect(plan.total).toBe(9031);
    expect(plan.total).toBe(sumLineItems(plan.lineItems));
    expect(plan.overBudget).toBe(1031);
    // 10:00 发车 − 从家到站 50 分钟 − 高铁预留 60 分钟
    expect(plan.leaveAt).toBe('2026-10-28T08:10:00+08:00');
    expect(plan.leaveAtDefaulted).toBe(false);
    expect(plan.destination).toBe('北京');
    expect(plan.travelers).toBe(2);
  });

  it('大交通、接站、酒店和每日行程带上展示信息', () => {
    const plan = assembleOk(demoDraft());
    const [out, ret] = plan.legs;
    expect(out).toMatchObject({
      id: 'leg-outbound',
      productId: 'G66',
      fromId: 'gz-south',
      toId: 'bj-west',
      fromName: '广州南站',
      toName: '北京西站',
      departAt: '2026-10-28T10:00:00+08:00',
      arriveAt: '2026-10-28T18:00:00+08:00',
      seatClass: 'first',
      seatClassName: '一等座',
      seatPref: '靠过道',
      durationMin: 480,
      price: 1380,
    });
    expect(out!.carrier).toContain('复兴号');
    expect(ret).toMatchObject({
      mode: 'flight',
      productId: 'CZ3106',
      fromTerminal: '主航站楼',
      toTerminal: 'T2',
      carrier: '中国南方航空',
      departAt: '2026-11-01T13:30:00+08:00',
      seatClassName: '经济舱',
      price: 1100,
    });
    expect(ret!.seatPref).toBeUndefined();

    expect(plan.pickup).toMatchObject({
      type: 'car',
      serviceId: 'bjw-car',
      name: '张师傅',
      meetAt: '2026-10-28T18:00:00+08:00',
      car: { vehicle: '别克 GL8 商务车', plate: '京A·F3K29' },
    });
    expect(plan.pickup!.meetPoint).toContain('B2');
    expect(plan.serviceIds).toEqual(['gzs-guide', 'pkx-wheelchair', 'pkx-priority', 'can-wheelchair']);
    expect(plan.services[0]).toMatchObject({ id: 'gzs-guide', type: 'guide', stationId: 'gz-south' });

    expect(plan.hotel).toMatchObject({
      hotelId: 'bj-hotel-xinqiao-novotel',
      roomTypeId: 'elder-twin',
      nights: 4,
      rooms: 1,
      name: '北京新侨诺富特饭店',
      roomName: '适老双床房',
      areaName: '前门·天安门',
      metro: '地铁 2 号线、5 号线崇文门站 A 口，步行 5 分钟',
      pricePerNight: 818,
      checkIn: '2026-10-28',
      checkOut: '2026-11-01',
    });
    expect(plan.hotel!.elderTagNames).toContain('浴室有扶手');

    expect(plan.days.map((d) => d.date)).toEqual(['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01']);
    const palace = plan.days[0]!.slots[0]!;
    expect(palace).toMatchObject({
      attractionId: 'bj-palace-museum',
      attractionName: '故宫博物院',
      walkLevel: 'mid',
      ticketNote: '60 周岁以上半价',
      localTransport: { mode: '打车', minutes: 15 },
    });
    expect(plan.days[1]!.slots[0]!.aids).toEqual(['八达岭北索道']);
    expect(plan.days[0]!.slots[1]).toEqual({ start: '12:00', kind: 'meal', text: '午饭，软烂清淡' });
  });

  it('换成天坛东门亚朵后合计 7991 元，不超预算', () => {
    const draft = demoDraft();
    draft.hotel = { hotelId: 'bj-hotel-tiantan-atour', roomTypeId: 'elder-twin' };
    const plan = assembleOk(draft);
    expect(plan.total).toBe(7991);
    expect(plan.overBudget).toBeUndefined();
    expect(plan.hotel).toMatchObject({ pricePerNight: 558, nights: 4 });
  });
});

describe('assemblePlan：错误交还模型', () => {
  it('车次不存在', () => {
    const draft = demoDraft();
    draft.legs[0] = { ...draft.legs[0]!, productId: 'G9999' };
    expect(assembleErrors(draft)).toContainEqual(expect.stringContaining('去程车次 G9999 不存在'));
  });

  it('航班号写成了车次时提示 mode', () => {
    const draft = demoDraft();
    draft.legs[1] = { ...draft.legs[1]!, mode: 'train' };
    expect(assembleErrors(draft)).toContainEqual(expect.stringContaining('mode 应为 flight'));
  });

  it('席别无票', () => {
    const draft = demoDraft();
    draft.legs[0] = { ...draft.legs[0]!, productId: 'G80', seatClass: 'business' };
    expect(assembleErrors(draft)).toContainEqual('去程车次 G80 的商务座已无票，请换席别或车次');
  });

  it('景点当天闭馆', () => {
    const request = { ...demoRequest(), departDate: '2026-10-25', returnDate: '2026-11-01' };
    const draft = demoDraft();
    draft.days = [tourDay('2026-10-26', '故宫', 'bj-palace-museum')];
    const errors = assembleErrors(draft, request);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^2026-10-26：故宫博物院周一闭馆/);
  });

  it('代步设施名称不对', () => {
    const draft = demoDraft();
    draft.days[1] = tourDay('2026-10-30', '八达岭长城', 'bj-badaling', ['八达岭南索道']);
    expect(assembleErrors(draft)).toContainEqual(expect.stringMatching(/八达岭长城没有代步设施“八达岭南索道”，可选：.*八达岭北索道/));
  });

  it('接站专车不在去程到达站', () => {
    const draft = demoDraft();
    draft.legs[0] = { direction: 'outbound', mode: 'flight', productId: 'CZ3101', seatClass: 'economy', seatPref: null };
    draft.serviceIds = [];
    expect(assembleErrors(draft)).toEqual([
      '接站专车 bjw-car 在北京西站，去程到达的是北京大兴国际机场，请用 list_services 查 pkx 的接站专车',
    ]);
  });

  it('日期超出行程范围', () => {
    const draft = demoDraft();
    draft.days.push(tourDay('2026-11-02', '颐和园', 'bj-summer-palace'));
    expect(assembleErrors(draft)).toEqual(['2026-11-02 不在行程日期内（2026-10-28 至 2026-11-01）']);
  });

  it('服务不属于方案用到的车站，接站专车不能放在 serviceIds', () => {
    const draft = demoDraft();
    draft.serviceIds = ['hze-guide', 'hze-car'];
    const errors = assembleErrors(draft);
    expect(errors).toContainEqual(expect.stringContaining('服务 hze-guide（重点旅客进站引导）属于杭州东站'));
    expect(errors).toContainEqual(expect.stringContaining('接站专车 hze-car 请填在 pickup.serviceId'));
  });
});

describe('assemblePlan：其他规则', () => {
  it('家人接站用出行信息中的接站人和到达站的接站点；未填从家到站时间按默认值', () => {
    const request = { ...demoRequest(), pickup: { type: 'family' as const, name: '小林', phone: '13800000103' } };
    delete request.homeToStationMin;
    const draft = demoDraft();
    draft.pickup = { type: 'family', serviceId: null };
    const plan = assembleOk(draft, request);
    expect(plan.pickup).toMatchObject({ type: 'family', name: '小林', phone: '13800000103', meetAt: '2026-10-28T18:00:00+08:00' });
    expect(plan.pickup!.meetPoint.length).toBeGreaterThan(0);
    expect(plan.pickup!.car).toBeUndefined();
    expect(plan.leaveAt).toBe('2026-10-28T08:00:00+08:00');
    expect(plan.leaveAtDefaulted).toBe(true);
    // 没有接站专车，合计少 260 元
    expect(plan.total).toBe(9031 - 260);
  });

  it('3 位以上长辈按每间 2 人向上取整订房；没有年龄按全价', () => {
    const request = demoRequest();
    request.elders.push({ id: 'aunt', title: '姨妈', name: '陈秀兰', phone: '13800000104', dialect: 'yue', isPrimary: false });
    const plan = assembleOk(demoDraft(), request);
    expect(plan.hotel).toMatchObject({ rooms: 2, nights: 4 });
    expect(plan.lineItems.find((i) => i.category === 'hotel')).toMatchObject({ qty: 8, amount: 818 * 8 });
    expect(plan.lineItems).toContainEqual(
      expect.objectContaining({ name: '故宫博物院门票（姨妈，全价）', unitPrice: 60, date: '2026-10-29' }),
    );
    expect(plan.days[0]!.slots[0]!.ticketNote).toBe('妈妈：60 周岁以上半价；爸爸：60 周岁以上半价；姨妈：全价');
  });
});

describe('computeLeaveTime', () => {
  it('未填从家到站时间按 60 分钟，并标记为默认值', () => {
    expect(computeLeaveTime('2026-10-28T10:00:00+08:00', 'train')).toEqual({
      leaveAt: '2026-10-28T08:00:00+08:00',
      defaulted: true,
    });
    expect(computeLeaveTime('2026-10-28T10:00:00+08:00', 'train', 60).defaulted).toBe(false);
  });

  it('飞机预留 120 分钟', () => {
    expect(computeLeaveTime('2026-11-01T13:30:00+08:00', 'flight', 40)).toEqual({
      leaveAt: '2026-11-01T10:50:00+08:00',
      defaulted: false,
    });
  });

  it('可以跨到前一天', () => {
    expect(computeLeaveTime('2026-10-28T00:30:00+08:00', 'flight')).toEqual({
      leaveAt: '2026-10-27T21:30:00+08:00',
      defaulted: true,
    });
  });
});

describe('priceLineItems、overBudgetOf', () => {
  it('金额为单价 × 数量，保留两位小数', () => {
    const items = priceLineItems({
      elders: [{ title: '妈妈', age: 66 }],
      legs: [
        { direction: 'outbound', mode: 'train', productId: 'G1', fromName: 'A', toName: 'B', seatClassName: '二等座', price: 862.5 },
      ],
      hotel: { hotelId: 'h', name: '酒店', roomName: '双床房', pricePerNight: 333.33, nights: 3, rooms: 1 },
      visits: [],
      services: [{ id: 's', type: 'guide', name: '进站引导', price: 0 }],
    });
    expect(items.map((i) => i.amount)).toEqual([862.5, 999.99, 0]);
    expect(sumLineItems(items)).toBe(1862.49);
  });

  it('只有合计大于预算时才有超出金额', () => {
    expect(overBudgetOf(9031, 8000)).toBe(1031);
    expect(overBudgetOf(8000, 8000)).toBeUndefined();
    expect(overBudgetOf(7991, 8000)).toBeUndefined();
    expect(overBudgetOf(9031)).toBeUndefined();
  });
});
