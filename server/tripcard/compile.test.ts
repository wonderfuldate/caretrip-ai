// 行程卡编译器的单元测试：server/data 的真实数据 + 演示方案（去程 G66 一等座、返程 CZ3106 经济舱、北京西站接站专车、
// 新侨诺富特 4 晚、故宫/八达岭/颐和园/天坛，爸爸每天早晚 8 点吃降压药），编译时间为下单时 2026-10-26 20:00。
import { describe, expect, it } from 'vitest';
import { addMinutes, compareIso, timeOf, toIso } from '../../shared/time';
import { tidyText } from '../../shared/text';
import type { Plan, Reminder, Slot } from '../../shared/types';
import { FLIGHT_STEP_KEYS, RAIL_STEP_KEYS } from '../dataset';
import { loadRealDataset } from '../orders/test-plan';
import { STATION_BUFFER_MIN } from '../planner/assemble';
import { assignSeats, compileTripCard, fillTemplate } from './compile';
import { demoTripCardInput } from './test-card';

const ds = loadRealDataset();
const input = demoTripCardInput(ds);
const card = compileTripCard(input);
const [outbound, ret] = card.legs;
const TRIP_DATES = ['2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01'];
const TOUR_DATES = ['2026-10-29', '2026-10-30', '2026-10-31'];

const byKind = (kind: string, reminders: readonly Reminder[] = card.reminders) => reminders.filter((r) => r.kind === kind);
const triggers = (kind: string, reminders?: readonly Reminder[]) => byKind(kind, reminders).map((r) => r.triggerAt);

/** 模板中最长的一段固定文字（不含占位符），用来确认步骤文字来自哪个站点的模板 */
function longestFixedPart(template: string): string {
  return template
    .split(/\{[^{}]*\}/)
    .map((s) => tidyText(s))
    .sort((a, b) => b.length - a.length)[0]!;
}

/** 行程卡中所有给长辈看和听的普通话文字 */
function allTexts(): string[] {
  return [
    ...card.legs.flatMap((l) => l.steps.map((s) => s.mandarin)),
    ...card.reminders.map((r) => r.mandarin),
    ...card.dayCards.map((d) => d.mandarin),
    ...card.faq.map((f) => f.answerMandarin),
    card.overview.mandarin,
    card.pickupMessage?.text ?? '',
  ];
}

describe('compileTripCard：整体结构', () => {
  it('订单号、主联系人、状态标记和方言占位', () => {
    expect(card.orderId).toBe('TC202610260001');
    expect(card.primaryElderId).toBe('mom');
    expect(card).toMatchObject({ delivered: false, opened: false, tripEnded: false, compiled: { dialectDone: false, audioDone: false } });
    expect(card.message).toBeUndefined();
    expect(card.locationConsent).toBeUndefined();
    // dialect 先填普通话原文
    for (const s of card.legs.flatMap((l) => l.steps)) expect(s.dialect).toBe(s.mandarin);
    for (const r of card.reminders) expect(r.dialect).toBe(r.mandarin);
    for (const d of card.dayCards) expect(d.dialect).toBe(d.mandarin);
    for (const f of card.faq) expect(f.answerDialect).toBe(f.answerMandarin);
    expect(card.overview.dialect).toBe(card.overview.mandarin);
  });

  it('所有文字非空，占位符都已替换（不含“{”）', () => {
    for (const t of allTexts()) {
      expect(t.trim()).not.toBe('');
      expect(t).not.toContain('{');
      expect(t).not.toContain('}');
      expect(t).not.toContain('undefined');
    }
  });

  it('纯函数：同样的输入得到同样的结果，不修改输入', () => {
    const before = structuredClone({ plan: input.plan, request: input.request, profile: input.profile });
    expect(compileTripCard(input)).toEqual(card);
    expect({ plan: input.plan, request: input.request, profile: input.profile }).toEqual(before);
  });

  it('每日行程的景点时间段补充了入园方式和入口', () => {
    const palace = card.days.find((d) => d.date === '2026-10-29')!.slots.find((s) => s.kind === 'attraction')!;
    expect(palace).toMatchObject({ attractionId: 'bj-palace-museum', entryMethod: '刷身份证入园' });
    expect(palace.entrance).toContain('午门');
    // 方案本身不变
    expect(input.plan.days.find((d) => d.date === '2026-10-29')!.slots.find((s) => s.kind === 'attraction')!.entryMethod).toBeUndefined();
  });
});

describe('座位', () => {
  it('高铁：一等座 2 车、二等座 5 车、商务座 1 车，第 6 排靠过道', () => {
    expect(assignSeats({ mode: 'train', productId: 'G66', seatClass: 'first' }, 2, ds)).toEqual({
      coach: '2',
      seats: ['6C', '6D'],
      seatText: '2 车 6C、6D',
      aisle: true,
    });
    expect(assignSeats({ mode: 'train', productId: 'G66', seatClass: 'second' }, 2, ds).seatText).toBe('5 车 6C、6D');
    expect(assignSeats({ mode: 'train', productId: 'G66', seatClass: 'business' }, 2, ds).seatText).toBe('1 车 6A、6C');
    expect(assignSeats({ mode: 'train', productId: 'G66', seatClass: 'first' }, 1, ds).seatText).toBe('2 车 6C');
  });

  it('飞机：经济舱 32C、32D，公务舱 3A、3C', () => {
    expect(assignSeats({ mode: 'flight', productId: 'CZ3106', seatClass: 'economy' }, 2, ds)).toEqual({
      seats: ['32C', '32D'],
      seatText: '32C、32D',
      aisle: true,
    });
    expect(assignSeats({ mode: 'flight', productId: 'CZ3106', seatClass: 'business' }, 2, ds).seatText).toBe('3A、3C');
  });

  it('行程卡上的座位与分配结果一致，同样的方案每次相同', () => {
    expect(outbound!.seatText).toBe('2 车 6C、6D');
    expect(ret!.seatText).toBe('32C、32D');
  });
});

describe('fillTemplate', () => {
  it('替换占位符，汉字与数字之间保留空格', () => {
    expect(fillTemplate('到 {coach} 号车厢，座位是 {seat}。', { coach: '2', seat: '6C、6D' })).toBe('到 2 号车厢，座位是 6C、6D。');
  });

  it('没有检票口或登机口时改成看大屏', () => {
    expect(fillTemplate('到 {gate} 检票口等。', {})).toBe('到大屏上写的检票口等。');
    expect(fillTemplate('去 {gate} 登机口。', {})).toBe('去登机牌上写的登机口。');
    expect(fillTemplate('检票口：{gate}。', {})).toBe('检票口：看大屏。');
  });

  it('含有没有值的占位符的句子整句去掉', () => {
    expect(fillTemplate('出站。{pickupName} 在 {pickupPoint} 等你们。', { pickupPoint: '北广场' })).toBe('出站。');
  });
});

describe('陪行步骤（去程和返程各 6 步）', () => {
  it('去程高铁、返程飞机，按出发时间排序', () => {
    expect(card.legs).toHaveLength(2);
    expect(outbound).toMatchObject({
      legId: 'leg-outbound',
      mode: 'train',
      direction: 'outbound',
      productId: 'G66',
      fromName: '广州南站',
      toName: '北京西站',
      departAt: '2026-10-28T10:00:00+08:00',
      arriveAt: '2026-10-28T18:00:00+08:00',
      current: 0,
      delayMin: 0,
    });
    expect(ret).toMatchObject({
      mode: 'flight',
      direction: 'return',
      productId: 'CZ3106',
      fromName: '北京大兴国际机场',
      toName: '广州白云国际机场',
      departAt: '2026-11-01T13:30:00+08:00',
    });
  });

  it('步骤和名称：高铁 出门→出站，飞机 出门→取行李出站', () => {
    expect(outbound!.steps.map((s) => s.key)).toEqual([...RAIL_STEP_KEYS]);
    expect(outbound!.steps.map((s) => s.title)).toEqual(['出门', '进站', '检票', '上车', '到站', '出站']);
    expect(ret!.steps.map((s) => s.key)).toEqual([...FLIGHT_STEP_KEYS]);
    expect(ret!.steps.map((s) => s.title)).toEqual(['出门', '值机托运', '安检', '登机', '落地', '取行李出站']);
  });

  it('出发站的前 4 步、到达站的后 2 步用各自的模板', () => {
    for (const [i, leg] of input.plan.legs.entries()) {
      const guide = card.legs[i]!;
      const from = ds.getStation(leg.fromId)!;
      const to = ds.getStation(leg.toId)!;
      guide.steps.forEach((step, j) => {
        const station = j < 4 ? from : to;
        const template = station.stepHints[step.key as keyof typeof station.stepHints]!;
        expect(step.mandarin, `${guide.productId} 第 ${j + 1} 步`).toContain(longestFixedPart(template));
      });
    }
  });

  it('去程：出门时间、车次、车厢座位、接站人都填进去了', () => {
    const [leave, enter, , board, , exit] = outbound!.steps;
    expect(outbound!.leaveAt).toBe(input.plan.leaveAt);
    expect(outbound!.leaveAt).toBe('2026-10-28T08:10:00+08:00');
    expect(leave!.mandarin).toContain('08:10');
    expect(leave!.mandarin).toContain('广州南站');
    expect(leave!.mandarin).toContain('G66');
    // 预约的进站引导在进站这一步说明
    expect(enter!.mandarin).toContain('重点旅客进站引导');
    expect(board!.mandarin).toContain('2 号车厢');
    expect(board!.mandarin).toContain('6C、6D');
    expect(exit!.mandarin).toContain('张师傅');
    expect(exit!.mandarin).toContain(input.plan.pickup!.meetPoint);
  });

  it('返程：从酒店出发，出门时间 = 起飞 − 酒店到机场车程 − 120 分钟', () => {
    const hotel = ds.getHotel(input.plan.hotel!.hotelId)!;
    const transfer = hotel.transfers.find((t) => t.toStationId === input.plan.legs[1]!.fromId)!;
    expect(ret!.leaveAt).toBe(addMinutes(ret!.departAt, -(transfer.minutes + STATION_BUFFER_MIN.flight)));
    expect(ret!.leaveAt).toBe('2026-11-01T10:30:00+08:00');
    expect(ret!.steps[0]!.mandarin).toContain(`10:30 从${input.plan.hotel!.name}出发`);
    expect(ret!.steps[0]!.mandarin).toContain('CZ3106');
    // 到达白云机场预约了轮椅；没有接站人时出站后回家
    expect(ret!.steps[4]!.mandarin).toContain('轮椅');
    expect(ret!.steps[5]!.mandarin).toContain('回家');
    expect(ret!.steps[5]!.mandarin).not.toContain('张师傅');
  });
});

describe('提醒', () => {
  it('按触发时间排序，编号不重复；编译时间之后的都是 scheduled', () => {
    const times = card.reminders.map((r) => r.triggerAt);
    expect([...times].sort(compareIso)).toEqual(times);
    expect(new Set(card.reminders.map((r) => r.id)).size).toBe(card.reminders.length);
    expect(card.reminders.every((r) => r.status === 'scheduled')).toBe(true);
  });

  it('eve：去程前一天 19:00，含出门时间、车次、身份证、药、充电和目的地天气衣物', () => {
    const [eve, ...more] = byKind('eve');
    expect(more).toHaveLength(0);
    expect(eve!.triggerAt).toBe('2026-10-27T19:00:00+08:00');
    const w = ds.getWeather('北京', '2026-10-28')!;
    for (const part of ['08:10', 'G66', '10:00', '身份证', '爸爸的降压药', '充', '北京', `${w.tempLow} 到 ${w.tempHigh} 度`, w.clothing]) {
      expect(eve!.mandarin).toContain(part);
    }
  });

  it('leave：去程和返程出门前 1 小时', () => {
    expect(triggers('leave')).toEqual([addMinutes(outbound!.leaveAt, -60), addMinutes(ret!.leaveAt, -60)]);
    expect(triggers('leave')).toEqual(['2026-10-28T07:10:00+08:00', '2026-11-01T09:30:00+08:00']);
    const [out, back] = byKind('leave');
    expect(out!.mandarin).toContain('08:10');
    expect(out!.mandarin).toContain('身份证');
    expect(back!.mandarin).toContain(input.plan.hotel!.name);
  });

  it('arriving：高铁到站前 15 分钟，飞机落地前 20 分钟', () => {
    expect(triggers('arriving')).toEqual([addMinutes(outbound!.arriveAt, -15), addMinutes(ret!.arriveAt, -20)]);
    expect(triggers('arriving')).toEqual(['2026-10-28T17:45:00+08:00', '2026-11-01T16:20:00+08:00']);
    expect(byKind('arriving')[0]!.mandarin).toContain('准备下车');
  });

  it('stretch：车程超过 2 小时每 2 小时一次，到达前 30 分钟内不再提醒', () => {
    // G66 10:00～18:00；CZ3106 13:30～16:40
    expect(triggers('stretch')).toEqual([
      '2026-10-28T12:00:00+08:00',
      '2026-10-28T14:00:00+08:00',
      '2026-10-28T16:00:00+08:00',
      '2026-11-01T15:30:00+08:00',
    ]);
  });

  it('medicine：方案每日行程中的每个吃药时间段各一条', () => {
    const expected = TRIP_DATES.flatMap((d) => [toIso(d, '08:00'), toIso(d, '20:00')]);
    expect(triggers('medicine')).toEqual(expected);
    expect(byKind('medicine')[0]!.mandarin).toContain('爸爸吃降压药');
  });

  it('dayLeave：游玩日第一个景点的出门时间（开始 − 车程）前 30 分钟；乘车日没有', () => {
    const expected = TOUR_DATES.map((date) => {
      const slot = input.plan.days.find((d) => d.date === date)!.slots.find((s) => s.kind === 'attraction')!;
      return addMinutes(toIso(date, slot.start), -(slot.localTransport!.minutes + 30));
    });
    expect(triggers('dayLeave')).toEqual(expected);
    expect(triggers('dayLeave')).toEqual(['2026-10-29T08:15:00+08:00', '2026-10-30T07:00:00+08:00', '2026-10-31T07:40:00+08:00']);
    const palace = byKind('dayLeave')[0]!.mandarin;
    expect(palace).toContain('08:45 出门去故宫博物院');
    expect(palace).toContain('打车，大约 15 分钟');
    expect(palace).toContain('身份证');
    expect(byKind('dayLeave')[1]!.mandarin).toContain('八达岭北索道');
  });

  it('meal、nap：只在游玩日', () => {
    expect(triggers('meal')).toEqual(TOUR_DATES.map((d) => toIso(d, '12:00')));
    expect(triggers('nap')).toEqual(TOUR_DATES.map((d) => toIso(d, '13:30')));
  });

  it('backHotel 和午休后的第二次出门（傍晚看降旗）', () => {
    const plan: Plan = structuredClone(input.plan);
    const day = plan.days.find((d) => d.date === '2026-10-29')!;
    const flag: Slot = {
      start: '16:30',
      end: '17:30',
      kind: 'attraction',
      attractionId: 'bj-tiananmen',
      attractionName: '天安门广场',
      text: '看降旗',
      localTransport: { mode: '打车', minutes: 10, cost: 13 },
    };
    day.slots.splice(day.slots.length - 1, 0, flag, { start: '18:00', kind: 'hotel', text: '回酒店休息' });
    const c = compileTripCard({ ...input, plan });
    expect(triggers('dayLeave', c.reminders).filter((t) => t.startsWith('2026-10-29'))).toEqual([
      '2026-10-29T08:15:00+08:00',
      '2026-10-29T15:50:00+08:00',
    ]);
    expect(triggers('backHotel', c.reminders)).toEqual(['2026-10-29T18:00:00+08:00']);
    expect(byKind('backHotel', c.reminders)[0]!.mandarin).toContain('回酒店');
  });

  it('触发时间早于编译时间的提醒标为 skipped', () => {
    const now = '2026-10-28T12:30:00+08:00';
    const c = compileTripCard({ ...input, now });
    for (const r of c.reminders) expect(r.status, r.id).toBe(compareIso(r.triggerAt, now) < 0 ? 'skipped' : 'scheduled');
    expect(byKind('eve', c.reminders)[0]!.status).toBe('skipped');
    expect(byKind('leave', c.reminders).map((r) => r.status)).toEqual(['skipped', 'scheduled']);
    expect(byKind('stretch', c.reminders).map((r) => r.status)).toEqual(['skipped', 'scheduled', 'scheduled', 'scheduled']);
    expect(byKind('arriving', c.reminders).every((r) => r.status === 'scheduled')).toBe(true);
  });
});

describe('每日卡片和行程概要', () => {
  it('从去程出发到返程，每天一张', () => {
    expect(card.dayCards.map((d) => d.date)).toEqual(TRIP_DATES);
    expect(card.dayCards.map((d) => d.title)).toEqual([
      '10月28日 周三 去北京',
      '10月29日 周四 故宫',
      '10月30日 周五 八达岭长城',
      '10月31日 周六 颐和园',
      '11月1日 周日 回广州',
    ]);
  });

  it('乘车日：车次、出门和发车时间、座位、到达和接站', () => {
    const d = card.dayCards[0]!.mandarin;
    for (const part of ['G66', '08:10', '10:00', '2 车 6C、6D', '18:00', '张师傅', input.plan.hotel!.name]) expect(d).toContain(part);
  });

  it('游玩日：出门时间、怎么去、入园方式、入口和天气', () => {
    const d = card.dayCards[1]!.mandarin;
    const w = ds.getWeather('北京', '2026-10-29')!;
    for (const part of ['故宫博物院', '08:45 出门', '打车，大约 15 分钟', '刷身份证入园', '午门', '12:00', '13:30', w.clothing]) {
      expect(d).toContain(part);
    }
  });

  it('概要：几天、去哪、哪天坐什么去和回、每天去哪、住哪', () => {
    const o = card.overview.mandarin;
    for (const part of ['女儿', '爸妈', '5 天', '北京', '10月28日', 'G66', '张师傅', '故宫', '八达岭长城', '颐和园', '天坛', '11月1日', 'CZ3106', input.plan.hotel!.name]) {
      expect(o).toContain(part);
    }
  });
});

describe('常见问题', () => {
  it('faq.json 的每个问题都有答案，答案来源与 answerKey 一致', () => {
    for (const f of ds.listFaq()) {
      const entries = card.faq.filter((x) => x.id === f.id);
      expect(entries.length, f.id).toBeGreaterThan(0);
      for (const e of entries) {
        expect(e).toMatchObject({ label: f.label, question: f.question, answerKey: f.answerKey });
        expect(e.answerMandarin.length).toBeGreaterThan(0);
      }
    }
    expect(new Set(card.faq.map((f) => f.answerKey))).toEqual(new Set(ds.listFaq().map((f) => f.answerKey)));
  });

  it('weather 和 today 按日期各一条（weather 另有一条不分日期的）', () => {
    const weather = card.faq.filter((f) => f.answerKey === 'weather');
    expect(weather.filter((f) => f.date === undefined)).toHaveLength(1);
    expect(weather.filter((f) => f.date !== undefined).map((f) => f.date)).toEqual(TRIP_DATES);
    const today = card.faq.filter((f) => f.answerKey === 'today');
    expect(today.map((f) => f.date)).toEqual(TRIP_DATES);
    today.forEach((f, i) => expect(f.answerMandarin).toBe(card.dayCards[i]!.mandarin));
  });

  it('出门时间、座位和接站的答案来自订单', () => {
    const leave = card.faq.filter((f) => f.answerKey === 'leaveTime');
    expect(leave.map((f) => f.date)).toEqual(['2026-10-28', '2026-11-01']);
    expect(leave[0]!.answerMandarin).toContain('08:10 出门');
    expect(leave[0]!.answerMandarin).toContain('G66');
    expect(leave[1]!.answerMandarin).toContain(`10:30 从${input.plan.hotel!.name}出发`);
    const seat = card.faq.find((f) => f.answerKey === 'seat' && f.date === '2026-10-28')!;
    expect(seat.answerMandarin).toContain('妈妈坐 6C，爸爸坐 6D');
    const pickup = card.faq.find((f) => f.answerKey === 'pickup')!;
    expect(pickup.answerMandarin).toContain('张师傅');
    expect(pickup.answerMandarin).toContain(input.plan.pickup!.car!.plate);
    const medicine = card.faq.find((f) => f.answerKey === 'medicine')!;
    expect(medicine.answerMandarin).toContain('降压药');
  });
});

describe('接站消息（需求 9.3）', () => {
  it('包含长辈称呼、车次、预计到达时间、接站点、照顾要点和主联系人电话', () => {
    const pickup = input.plan.pickup!;
    expect(card.pickupMessage?.to).toBe(pickup.name);
    const text = card.pickupMessage!.text;
    const primary = input.request.elders.find((e) => e.isPrimary)!;
    for (const part of ['妈妈', '爸爸', 'G66', `预计 ${timeOf(pickup.meetAt)}`, pickup.meetPoint, '膝盖不好', '电梯出口', primary.phone]) {
      expect(text).toContain(part);
    }
    expect(timeOf(pickup.meetAt)).toBe('18:00');
  });

  it('方案没有接站安排时没有接站消息', () => {
    const plan: Plan = structuredClone(input.plan);
    delete plan.pickup;
    const c = compileTripCard({ ...input, plan });
    expect(c.pickupMessage).toBeUndefined();
    expect(c.legs[0]!.steps[5]!.mandarin).toContain(`打车去${plan.hotel!.name}`);
    expect(c.faq.find((f) => f.answerKey === 'pickup')!.answerMandarin).toContain('没有安排接站');
  });
});
