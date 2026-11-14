// 子订单与订单汇总的单元测试：用真实演示数据组装的方案（需求 8.3、8.4）。
import { describe, expect, it } from 'vitest';
import type { LineItem } from '../../shared/types';
import { buildSubOrders, createOrder, formatOrderId, formatYuan, orderSummary, sumSubOrders } from '.';
import { assembleDemoPlan, demoRequestOf, loadRealDataset } from './test-plan';

const ds = loadRealDataset();

describe('buildSubOrders：演示方案（2 位长辈）', () => {
  const plan = assembleDemoPlan(ds);
  const subs = buildSubOrders(plan);

  it('子订单与方案分项一一对应', () => {
    expect(subs.map((s) => [s.category, s.categoryName, s.name, s.unitPrice, s.qty, s.amount])).toEqual([
      ['train', '高铁票', '高铁票 G66 广州南站→北京西站 一等座', 1380, 2, 2760],
      ['flight', '机票', '机票 CZ3106 北京大兴国际机场→广州白云国际机场 经济舱', 1100, 2, 2200],
      ['hotel', '酒店', '北京新侨诺富特饭店 适老双床房（4 晚 × 1 间）', 818, 4, 3272],
      ['ticket', '景点门票', '故宫博物院门票（妈妈，60 周岁以上半价）', 30, 1, 30],
      ['ticket', '景点门票', '故宫博物院门票（爸爸，60 周岁以上半价）', 30, 1, 30],
      ['ticket', '景点门票', '八达岭长城门票（妈妈，60 周岁以上免票）', 0, 1, 0],
      ['ticket', '景点门票', '八达岭长城门票（爸爸，60 周岁以上免票）', 0, 1, 0],
      ['aid', '代步设施', '八达岭北索道（往返 140 元、单程 100 元，60 周岁以上不打折）', 140, 2, 280],
      ['ticket', '景点门票', '颐和园门票（妈妈，65 周岁以上免票）', 0, 1, 0],
      ['ticket', '景点门票', '颐和园门票（爸爸，65 周岁以上免票）', 0, 1, 0],
      ['ticket', '景点门票', '天坛公园门票（妈妈，65 周岁以上免票）', 0, 1, 0],
      ['ticket', '景点门票', '天坛公园门票（爸爸，65 周岁以上免票）', 0, 1, 0],
      ['service', '车站和机场服务', '重点旅客进站引导', 0, 1, 0],
      ['service', '车站和机场服务', '南航机场轮椅服务', 0, 1, 0],
      ['service', '车站和机场服务', '爱心通道', 0, 1, 0],
      ['service', '车站和机场服务', '到达轮椅接机', 0, 1, 0],
      ['car', '接站专车', '北京西站接站专车', 260, 1, 260],
      ['aiService', 'AI 陪行服务', '孝心旅行 AI 陪行服务费', 199, 1, 199],
    ]);
    expect(subs.map((s) => s.refId)).toEqual(plan.lineItems.map((i) => i.refId));
    expect(subs.find((s) => s.category === 'ticket')).toMatchObject({ refId: 'bj-palace-museum', date: '2026-10-29' });
  });

  it('去程、返程各 2 张票；门票 = 景点数 × 2；酒店 4 晚 × 1 间；金额之和 = 方案合计', () => {
    const legs = subs.filter((s) => s.category === 'train' || s.category === 'flight');
    expect(legs.map((s) => [s.refId, s.qty])).toEqual([
      ['G66', 2],
      ['CZ3106', 2],
    ]);
    const attractions = new Set(plan.days.flatMap((d) => d.slots.map((s) => s.attractionId).filter(Boolean)));
    expect(attractions.size).toBe(4);
    expect(subs.filter((s) => s.category === 'ticket').reduce((n, s) => n + s.qty, 0)).toBe(attractions.size * 2);
    const hotel = subs.filter((s) => s.category === 'hotel');
    expect(hotel).toHaveLength(1);
    expect(hotel[0]).toMatchObject({ refId: 'bj-hotel-xinqiao-novotel', nights: 4, rooms: 1, qty: 4 });
    expect(hotel[0]!.nights).toBe(plan.hotel!.nights);
    expect(sumSubOrders(subs)).toBe(plan.total);
    expect(plan.total).toBe(9031);
  });

  it('orderSummary 按品类汇总数量和金额', () => {
    const summary = orderSummary(subs);
    expect(summary.rows.map((r) => [r.categoryName, r.orders, r.qty, r.countText, r.amount])).toEqual([
      ['高铁票', 1, 2, '2 张', 2760],
      ['机票', 1, 2, '2 张', 2200],
      ['酒店', 1, 4, '1 个订单（4 晚 × 1 间）', 3272],
      ['景点门票', 8, 8, '8 张', 60],
      ['代步设施', 1, 2, '2 张', 280],
      ['车站和机场服务', 4, 4, '4 项', 0],
      ['接站专车', 1, 1, '1 个订单', 260],
      ['AI 陪行服务', 1, 1, '1 项', 199],
    ]);
    expect(summary.orders).toBe(18);
    expect(summary.total).toBe(9031);
    expect(orderSummary([])).toEqual({ rows: [], orders: 0, total: 0 });
  });
});

describe('buildSubOrders：其他情况', () => {
  it('3 位长辈：每段 3 张票，门票 = 景点数 × 3，酒店 4 晚 × 2 间', () => {
    const request = demoRequestOf(ds);
    request.elders.push({ id: 'aunt', title: '姨妈', name: '陈秀兰', phone: '13800000104', dialect: 'yue', isPrimary: false });
    const plan = assembleDemoPlan(ds, request);
    const subs = buildSubOrders(plan);
    expect(subs.filter((s) => s.category === 'train' || s.category === 'flight').map((s) => s.qty)).toEqual([3, 3]);
    expect(subs.filter((s) => s.category === 'ticket')).toHaveLength(12);
    expect(subs.find((s) => s.category === 'hotel')).toMatchObject({ nights: 4, rooms: 2, qty: 8 });
    expect(sumSubOrders(subs)).toBe(plan.total);
    expect(orderSummary(subs).rows.find((r) => r.category === 'hotel')!.countText).toBe('1 个订单（4 晚 × 2 间）');
  });

  it('金额有小数时，子订单金额之和按两位小数等于合计', () => {
    const item = (category: LineItem['category'], unitPrice: number, qty: number): LineItem => ({
      category,
      refId: category,
      name: category,
      unitPrice,
      qty,
      amount: Math.round(unitPrice * qty * 100) / 100,
    });
    const lineItems = [item('hotel', 333.33, 3), item('service', 0.1, 1), item('car', 0.2, 1), item('train', 862.5, 1)];
    const subs = buildSubOrders({ legs: [], lineItems });
    expect(sumSubOrders(subs)).toBe(1862.79);
    // 找不到对应的大交通时，名称去掉方向前缀后加上品类名称
    expect(buildSubOrders({ legs: [], lineItems: [{ ...item('train', 100, 1), name: '去程 G1 A→B 二等座' }] })[0]!.name).toBe(
      '高铁票 G1 A→B 二等座',
    );
    expect(formatYuan(1862.79)).toBe('1862.79');
    expect(formatYuan(9031)).toBe('9031');
    expect(formatYuan(0.5)).toBe('0.50');
  });
});

describe('createOrder、formatOrderId', () => {
  it('订单号为 TC + 演示日期 + 4 位序号', () => {
    expect(formatOrderId('2026-10-26T20:00:00+08:00', 42)).toBe('TC202610260042');
    // 按北京时间取日期
    expect(formatOrderId('2026-10-26T16:30:00Z', 12345)).toBe('TC202610272345');
  });

  it('生成已支付的订单，合计取方案合计', () => {
    const plan = assembleDemoPlan(ds);
    const order = createOrder({ plan, packageType: 'gift', packageName: '孝心旅行', paidAt: '2026-10-26T20:00:00+08:00', serial: 7 });
    expect(order).toMatchObject({
      id: 'TC202610260007',
      status: 'paid',
      paidAt: '2026-10-26T20:00:00+08:00',
      total: 9031,
      packageType: 'gift',
      packageName: '孝心旅行',
    });
    expect(order.subOrders).toEqual(buildSubOrders(plan));
    expect(createOrder({ plan, packageType: 'gift', packageName: '孝心旅行', paidAt: '2026-10-26T20:00:00+08:00' }).id).toMatch(
      /^TC20261026\d{4}$/,
    );
  });
});
