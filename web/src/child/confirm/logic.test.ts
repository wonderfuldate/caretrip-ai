import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildSubOrders, SUB_ORDER_CATEGORIES, SUB_ORDER_CATEGORY_NAMES } from '../../../../shared/order';
import { monthDayText } from '../../../../shared/text';
import type { SubOrder, SubOrderCategory } from '../../../../shared/types';
import { assembleDemoPlan, loadRealDataset } from '../../../../server/orders/test-plan';
import {
  charCount,
  checkMessage,
  compareBudget,
  dateTimeText,
  groupSubOrders,
  legTimeText,
  MESSAGE_MAX_CHARS,
  messageExamples,
  messageSummary,
  payErrorText,
  planPriceGroups,
  sendBodyOf,
  sendErrorText,
  sortedPickupMessages,
  subOrderQtyText,
  subOrderWhen,
  tripCardProgress,
  tripDatesText,
} from './logic';

const ds = loadRealDataset();
const plan = assembleDemoPlan(ds);
const request = ds.getDemoStory().request;

describe('留言字数和请求体', () => {
  it('按码点计数，表情算 1 个字，首尾空白不计', () => {
    expect(charCount('爸妈😀')).toBe(3);
    expect(checkMessage('  路上小心  ')).toEqual({ count: 4, empty: false, over: false });
    expect(checkMessage('   ').empty).toBe(true);
    expect(checkMessage('好'.repeat(MESSAGE_MAX_CHARS)).over).toBe(false);
    expect(checkMessage('😀'.repeat(MESSAGE_MAX_CHARS + 1)).over).toBe(true);
  });

  it('只按当前 Tab 带一种留言，没有内容时不留言', () => {
    expect(sendBodyOf('text', '  玩得开心 ', '/media/voice-a.wav')).toEqual({ text: '玩得开心' });
    expect(sendBodyOf('text', '   ')).toEqual({});
    expect(sendBodyOf('voice', '玩得开心', '/media/voice-a.wav')).toEqual({ audioUrl: '/media/voice-a.wav' });
    expect(sendBodyOf('voice', '玩得开心')).toEqual({});
  });

  it('说明这次会附上哪种留言', () => {
    expect(messageSummary('text', '')).toContain('不留言');
    expect(messageSummary('text', '玩得开心')).toBe('将附上文字留言（4 字）');
    expect(messageSummary('text', '好'.repeat(101))).toContain('超过 100 字');
    expect(messageSummary('voice', '', 7.4)).toBe('将附上语音留言（7 秒）');
  });

  it('示例句：演示故事的留言在前，最多 2 句、去重、不超过 100 字', () => {
    const sample = ds.getDemoStory().voiceMessageText;
    const list = messageExamples('爸妈', sample);
    expect(list).toHaveLength(2);
    expect(list[0]).toBe(sample);
    expect(new Set(list).size).toBe(2);
    expect(list.every((s) => !checkMessage(s).over)).toBe(true);
    expect(messageExamples('妈妈')[0]).toMatch(/^妈妈，/);
  });
});

describe('演示方案的分项价格（确认页预览）', () => {
  const groups = planPriceGroups(plan);

  it('各品类小计之和等于方案合计，品类按固定顺序', () => {
    const sum = Math.round(groups.groups.reduce((s, g) => s + g.amount, 0) * 100) / 100;
    expect(sum).toBe(plan.total);
    expect(groups.total).toBe(plan.total);
    const order = groups.groups.map((g) => SUB_ORDER_CATEGORIES.indexOf(g.category));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(groups.groups.map((g) => g.category)).toEqual(
      expect.arrayContaining(['train', 'flight', 'hotel', 'ticket', 'aid', 'service', 'car', 'aiService']),
    );
  });

  it('票数等于长辈人数，门票为景点数 × 人数，酒店带晚数和间数', () => {
    const byCat = (c: SubOrderCategory) => groups.groups.find((g) => g.category === c)!;
    expect(byCat('train').qty).toBe(plan.travelers);
    expect(byCat('flight').countText).toBe(`${plan.travelers} 张`);
    const attractions = plan.days.flatMap((d) => d.slots.filter((s) => s.kind === 'attraction')).length;
    expect(byCat('ticket').items).toHaveLength(attractions * plan.travelers);
    expect(byCat('hotel').countText).toBe(`1 个订单（${plan.hotel!.nights} 晚 × ${plan.hotel!.rooms} 间）`);
    expect(subOrderQtyText(byCat('hotel').items[0]!)).toBe(`${plan.hotel!.nights} 晚 × ${plan.hotel!.rooms} 间`);
    expect(byCat('aiService').items).toHaveLength(1);
  });

  it('确认页的预览与支付后订单详情的分组一致', () => {
    expect(groupSubOrders(buildSubOrders(plan))).toEqual(groups);
  });

  it('每项的使用日期：大交通出发时间、酒店入住退房、门票游玩日、接站时间、AI 陪行为全程', () => {
    const subs = buildSubOrders(plan);
    const train = subs.find((s) => s.category === 'train')!;
    const leg = plan.legs.find((l) => l.productId === train.refId)!;
    expect(subOrderWhen(train, plan)).toBe(`${dateTimeText(leg.departAt)} 出发`);
    expect(subOrderWhen(subs.find((s) => s.category === 'hotel')!, plan)).toBe(
      `${monthDayText(plan.hotel!.checkIn)} 入住 – ${monthDayText(plan.hotel!.checkOut)} 退房`,
    );
    expect(subOrderWhen(subs.find((s) => s.category === 'ticket')!, plan)).toMatch(/^\d+月\d+日 周./);
    expect(subOrderWhen(subs.find((s) => s.category === 'car')!, plan)).toBe(`${dateTimeText(plan.pickup!.meetAt)} 接站`);
    expect(subOrderWhen(subs.find((s) => s.category === 'service')!, plan)).toMatch(/^\d+月\d+日 周./);
    expect(subOrderWhen(subs.find((s) => s.category === 'aiService')!, plan)).toBe('全程');
  });

  it('行程日期和大交通时间', () => {
    expect(tripDatesText(plan, request)).toBe('10月28日 周三 – 11月1日 周日 · 共 5 天');
    expect(dateTimeText('2026-10-28T08:10:00+08:00')).toBe('10月28日 08:10');
    expect(legTimeText({ departAt: '2026-10-28T22:10:00+08:00', arriveAt: '2026-10-29T06:30:00+08:00' })).toBe(
      '10月28日 22:10 → 06:30 +1',
    );
  });
});

describe('预算、进度、接站消息和错误提示', () => {
  it('预算对比', () => {
    expect(compareBudget(9031, undefined)).toEqual({ kind: 'none' });
    expect(compareBudget(7800.5, 8000)).toEqual({ kind: 'within', budget: 8000, left: 199.5 });
    expect(compareBudget(9031, 8000)).toEqual({ kind: 'over', budget: 8000, over: 1031 });
  });

  it('行程卡进度：改写中 → 合成中 → 完成', () => {
    const [d0, a0] = tripCardProgress({ dialectDone: false, audioDone: false });
    expect(d0!.status).toBe('running');
    expect(d0!.label).toBe('粤语改写');
    expect(a0!.status).toBe('waiting');
    const [d1, a1] = tripCardProgress({ dialectDone: true, audioDone: false, dialectTotal: 40, dialectReady: 38, audioTotal: 40, audioReady: 10 });
    expect(d1).toMatchObject({ status: 'done', text: '已完成 38/40 条，2 条先用普通话' });
    expect(a1).toMatchObject({ status: 'running', text: '正在合成 10/40 条', ratio: 0.25 });
    const [, a2] = tripCardProgress({ dialectDone: true, audioDone: true, audioTotal: 40, audioReady: 39, audioFailed: 1 });
    expect(a2).toMatchObject({ status: 'done', text: '已完成 39/40 条，1 条播放时再合成' });
    // 模型不可用时改写全部失败：保留普通话原文，也算完成
    const [d3] = tripCardProgress({ dialectDone: true, audioDone: false, dialectTotal: 50, dialectReady: 0 });
    expect(d3).toMatchObject({ status: 'done', text: '暂时没能改写成粤语，先用普通话原文' });
  });

  it('接站消息最新的在前', () => {
    const list = sortedPickupMessages([
      { at: '2026-10-26T20:30:00+08:00', to: '张师傅', text: '第一条' },
      { at: '2026-10-28T15:20:00+08:00', to: '张师傅', text: '晚点更新' },
    ]);
    expect(list.map((m) => m.text)).toEqual(['晚点更新', '第一条']);
  });

  it('重复支付和重复送出给出友好提示', () => {
    expect(payErrorText(409, '已经下过单了')).toEqual({
      text: '这份套餐已经支付过了，不会重复扣款，正在为你打开送出页…',
      alreadyPaid: true,
    });
    expect(payErrorText(409, 'AI 正在调整方案，请稍后再付款')).toEqual({ text: 'AI 正在调整方案，请稍后再付款', alreadyPaid: false });
    expect(sendErrorText(409, '行程卡已经送出了').alreadySent).toBe(true);
    expect(sendErrorText(400, '文字留言最多 100 字，现在有 120 字').text).toBe('文字留言最多 100 字，现在有 120 字');
  });
});

// Feature: xiaoxing-elder-travel, Property 7: 子订单与方案一致（订单详情的按品类分组不丢项、不改数量和金额）
describe('Property 7: 子订单按品类分组', () => {
  const categoryArb = fc.constantFrom(...SUB_ORDER_CATEGORIES);
  const subOrderArb: fc.Arbitrary<SubOrder> = fc
    .record({
      category: categoryArb,
      refId: fc.constantFrom('a', 'b', 'c'),
      unitPrice: fc.integer({ min: 0, max: 500_000 }).map((n) => n / 100),
      qty: fc.integer({ min: 1, max: 8 }),
    })
    .map(({ category, refId, unitPrice, qty }) => ({
      category,
      categoryName: SUB_ORDER_CATEGORY_NAMES[category],
      refId,
      name: `${SUB_ORDER_CATEGORY_NAMES[category]} ${refId}`,
      unitPrice,
      qty,
      amount: Math.round(unitPrice * qty * 100) / 100,
    }));

  it('每个子订单恰好出现在它的品类组中一次，数量和金额之和不变（**Validates: Requirements 8.4**）', () => {
    fc.assert(
      fc.property(fc.array(subOrderArb, { maxLength: 30 }), (subs) => {
        const g = groupSubOrders(subs);
        const items = g.groups.flatMap((x) => x.items);
        expect(items).toHaveLength(subs.length);
        expect(g.orders).toBe(subs.length);
        for (const group of g.groups) {
          expect(group.items.length).toBeGreaterThan(0);
          expect(group.items.every((s) => s.category === group.category)).toBe(true);
          expect(group.qty).toBe(group.items.reduce((n, s) => n + s.qty, 0));
        }
        for (const s of subs) expect(items.filter((x) => x === s)).toHaveLength(1);
        const cents = (n: number) => Math.round(n * 100);
        expect(cents(g.total)).toBe(subs.reduce((n, s) => n + cents(s.amount), 0));
        expect(g.groups.reduce((n, x) => n + cents(x.amount), 0)).toBe(cents(g.total));
      }),
      { numRuns: 100 },
    );
  });
});
