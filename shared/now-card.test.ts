// 现在卡片 selectNowCard 的单元测试：用真实数据和演示方案编译的行程卡（去程 10-28 G66，游玩日 10-29～10-31，返程 11-01 CZ3106）。
import { describe, expect, it } from 'vitest';
import { loadRealDataset } from '../server/orders/test-plan';
import { compileTripCard } from '../server/tripcard/compile';
import { demoTripCardInput } from '../server/tripcard/test-card';
import { MAX_NOW_CARD_LINES, pickFaq, selectNowCard, type NowCard } from './now-card';
import type { TripCard } from './types';

const ds = loadRealDataset();
const input = demoTripCardInput(ds);
const compiled = compileTripCard(input);

/** 演示状态中的这几项；edit 修改行程卡的副本（如推进陪行步骤） */
function source(edit?: (card: TripCard) => void) {
  const tripCard = structuredClone(compiled);
  edit?.(tripCard);
  return { tripCard, plan: input.plan, request: input.request };
}

const at = (iso: string, edit?: (card: TripCard) => void): NowCard => selectNowCard(source(edit), iso);
const info = (c: NowCard, label: string) => c.keyInfo.find((k) => k.label === label)?.value;

describe('selectNowCard', () => {
  it('还没有行程卡：等待提示', () => {
    const c = selectNowCard({}, '2026-10-26T20:00:00+08:00');
    expect(c).toMatchObject({ kind: 'waiting', lines: ['孩子为您安排好行程后，会在这里收到'] });
  });

  it('行程开始前：倒计时、去程车次和出门时间', () => {
    const c = at('2026-10-26T20:00:00+08:00');
    expect(c.kind).toBe('countdown');
    expect(c.title).toBe('后天出发');
    expect(c.lines).toEqual(['10月28日周三坐 G66 去北京', '明天晚上提醒您收拾行李']);
    expect(info(c, '车次')).toBe('G66');
    expect(info(c, '出发时间')).toBe('10:00');
    expect(info(c, '出门时间')).toBe('08:10');
    expect(c.speakMandarin).toContain('后天出发');

    const eve = at('2026-10-27T20:00:00+08:00');
    expect(eve.title).toBe('明天出发');
    expect(eve.lines[1]).toBe('明天 08:10 出门，今晚早点休息');
  });

  it('出发日还没出门：第 1 步，突出出门时间和车次', () => {
    const c = at('2026-10-28T07:00:00+08:00');
    expect(c).toMatchObject({ kind: 'travel', title: '第 1 步：出门', legIndex: 0, stepIndex: 0, date: '2026-10-28' });
    expect(c.lines).toEqual(['08:10 出门', '坐 G66，10:00 开车']);
    expect(info(c, '出门时间')).toBe('08:10');
    expect(info(c, '车次')).toBe('G66');
    expect(info(c, '座位')).toBe('2 车 6C、6D');
    expect(info(c, '接站人')).toBe('张师傅');
    expect(c.speakMandarin).toBe(compiled.legs[0]!.steps[0]!.mandarin);
    // 方言改写还没完成时不给方言播报
    expect(c.speakDialect).toBeUndefined();
  });

  it('出发日按当前陪行步骤显示：检票、上车', () => {
    const gate = at('2026-10-28T09:30:00+08:00', (t) => {
      t.legs[0]!.current = 2;
    });
    expect(gate).toMatchObject({ kind: 'travel', title: '第 3 步：检票', stepIndex: 2, legIndex: 0 });
    expect(gate.lines[0]).toBe('进站后看大屏找 G66，到大屏上写的检票口附近坐着等');
    expect(info(gate, '出门时间')).toBeUndefined();

    const board = at('2026-10-28T09:50:00+08:00', (t) => {
      t.legs[0]!.current = 3;
    });
    expect(board).toMatchObject({ title: '第 4 步：上车', stepIndex: 3 });
    expect(board.lines.join('')).toContain('2 号车厢');
    expect(board.speakMandarin).toBe(compiled.legs[0]!.steps[3]!.mandarin);
  });

  it('方言改写完成后给出方言播报', () => {
    const c = at('2026-10-28T09:50:00+08:00', (t) => {
      t.legs[0]!.current = 3;
      t.legs[0]!.steps[3]!.dialect = '上车（粤语）';
      t.compiled.dialectDone = true;
    });
    expect(c.speakDialect).toBe('上车（粤语）');
  });

  it('晚点时显示新的预计到达时间', () => {
    const c = at('2026-10-28T15:00:00+08:00', (t) => {
      t.legs[0]!.current = 4;
      t.legs[0]!.delayMin = 20;
    });
    expect(c.title).toBe('第 5 步：到站');
    expect(info(c, '预计到达')).toBe('18:20');
  });

  it('去程走完：坐接站专车去酒店', () => {
    const c = at('2026-10-28T18:30:00+08:00', (t) => {
      t.legs[0]!.current = 6;
    });
    expect(c).toMatchObject({ kind: 'afterTravel', title: '去酒店', stepIndex: 6, legIndex: 0 });
    expect(c.lines[0]).toBe(`坐张师傅的车去${input.plan.hotel!.name}`);
    expect(info(c, '车牌')).toBe(input.plan.pickup!.car!.plate);
  });

  it('游玩日：出门前显示出门时间和怎么去，到了显示入园方式和入口', () => {
    const before = at('2026-10-29T08:30:00+08:00');
    expect(before).toMatchObject({ kind: 'tour', title: '今天去故宫博物院', date: '2026-10-29', slotIndex: 1 });
    expect(before.lines).toEqual(['08:45 出门', '打车，大约 15 分钟']);
    expect(info(before, '入园方式')).toBe('刷身份证入园');
    expect(info(before, '时间')).toBe('09:00～11:30');

    const leaving = at('2026-10-29T08:50:00+08:00');
    expect(leaving.lines[0]).toBe('现在出发');

    const inside = at('2026-10-29T10:00:00+08:00');
    expect(inside.lines[0]).toBe('刷身份证入园');
    expect(inside.lines[1]).toContain('午门');
  });

  it('游玩日：吃药、吃饭、午休，结束后预告明天', () => {
    const med = at('2026-10-29T08:05:00+08:00');
    expect(med).toMatchObject({ kind: 'tour', title: '吃药', slotIndex: 0 });
    expect(med.lines).toEqual(['08:00 爸爸吃降压药', '接下来：08:45 出门去故宫博物院']);

    expect(at('2026-10-29T12:30:00+08:00')).toMatchObject({ title: '吃饭', lines: ['12:00 午饭，软烂清淡', '接下来：13:30 回酒店午睡'] });
    expect(at('2026-10-29T14:00:00+08:00').title).toBe('午休');
    expect(at('2026-10-29T22:00:00+08:00')).toMatchObject({ title: '今天的安排都完成了', lines: ['好好休息', '明天去八达岭长城'] });
  });

  it('游玩日：景点出门时间早于吃药时，出门之后显示景点而不是吃药', () => {
    // 八达岭：07:30 出门（车程 90 分钟），08:00 吃药
    const c = at('2026-10-30T07:45:00+08:00');
    expect(c.title).toBe('今天去八达岭长城');
    expect(c.lines[0]).toBe('现在出发');
    expect(info(c, '代步')).toBe('八达岭北索道');
  });

  it('返程日：显示返程航班', () => {
    const c = at('2026-11-01T09:00:00+08:00');
    expect(c).toMatchObject({ kind: 'travel', title: '第 1 步：出门', legIndex: 1, stepIndex: 0, date: '2026-11-01' });
    expect(c.lines).toEqual(['10:30 出门', '坐 CZ3106，13:30 起飞']);
    expect(info(c, '航班')).toBe('CZ3106');
    expect(info(c, '座位')).toBe('32C、32D');
    expect(info(c, '接站人')).toBeUndefined();

    const home = at('2026-11-01T17:30:00+08:00', (t) => {
      t.legs[1]!.current = 6;
    });
    expect(home).toMatchObject({ kind: 'afterTravel', title: '回家' });
  });

  it('行程结束后：旅途结束，平安到家', () => {
    expect(at('2026-11-02T09:00:00+08:00')).toMatchObject({ kind: 'ended', lines: ['旅途结束，平安到家'] });
    expect(
      at('2026-10-29T10:00:00+08:00', (t) => {
        t.tripEnded = true;
      }),
    ).toMatchObject({ kind: 'ended', speakMandarin: '旅途结束，平安到家。' });
  });

  it('任何时间主要文字都不超过 2 行', () => {
    const start = Date.parse('2026-10-26T20:00:00+08:00');
    for (let ms = start; ms < Date.parse('2026-11-02T12:00:00+08:00'); ms += 37 * 60_000) {
      const iso = new Date(ms + 8 * 3600_000).toISOString().replace(/\.\d{3}Z$/, '+08:00');
      const c = at(iso);
      expect(c.lines.length, iso).toBeLessThanOrEqual(MAX_NOW_CARD_LINES);
      expect(c.lines.length, iso).toBeGreaterThan(0);
      expect(c.speakMandarin.trim(), iso).not.toBe('');
    }
  });
});

describe('pickFaq', () => {
  it('先取当天的答案，没有时取不分日期的，再取之后最近一天的', () => {
    expect(pickFaq(compiled.faq, 'faq-today', '2026-10-30')?.date).toBe('2026-10-30');
    expect(pickFaq(compiled.faq, 'faq-weather', '2026-10-26')?.date).toBeUndefined();
    expect(pickFaq(compiled.faq, 'faq-leave', '2026-10-26')?.date).toBe('2026-10-28');
    expect(pickFaq(compiled.faq, 'faq-leave', '2026-10-30')?.date).toBe('2026-11-01');
    expect(pickFaq(compiled.faq, 'faq-hotel', '2026-10-30')?.answerKey).toBe('hotel');
    expect(pickFaq(compiled.faq, 'no-such', '2026-10-30')).toBeUndefined();
  });
});
