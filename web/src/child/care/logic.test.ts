import { describe, expect, it } from 'vitest';
import type { DemoState, LegGuide, Notification, Plan, TimelineEntry, TripCard, TripRequest } from '../../../../shared/types';
import {
  careNotices,
  careSummary,
  dayProgressViews,
  delayViewOf,
  formatAt,
  groupTimeline,
  helpSessionFor,
  pendingCalls,
  pickupMessagesDesc,
  sortByTimeDesc,
  sourceLabel,
  splitDelayText,
} from './logic';

const T = (date: string, time: string) => `${date}T${time}:00+08:00`;
const D1 = '2026-10-28';

const REQUEST: TripRequest = {
  childTitle: '女儿',
  packageType: 'gift',
  elders: [
    { id: 'mom', title: '妈妈', name: '陈秀英', phone: '13800000101', dialect: 'yue', isPrimary: true },
    { id: 'dad', title: '爸爸', name: '林国强', phone: '13800000102', dialect: 'yue', isPrimary: false },
  ],
  origin: '广州',
  destination: '北京',
  aiRecommend: false,
  departDate: D1,
  returnDate: '2026-11-01',
  pickup: { type: 'car' },
  emergencyContact: { name: '林晓', phone: '13800000103' },
};

const STEP_TITLES = ['出门', '进站', '检票', '上车', '到站', '出站'];

function leg(over: Partial<LegGuide> = {}): LegGuide {
  return {
    legId: 'leg-out',
    mode: 'train',
    direction: 'outbound',
    productId: 'G66',
    fromName: '广州南站',
    toName: '北京西站',
    departAt: T(D1, '10:00'),
    arriveAt: T(D1, '18:00'),
    leaveAt: T(D1, '08:00'),
    seatText: '2 车 6C、6D',
    steps: STEP_TITLES.map((title, i) => ({ key: `s${i}`, title, mandarin: `${title}。`, dialect: `${title}。` })),
    current: 0,
    delayMin: 0,
    ...over,
  };
}

function tripCard(over: Partial<TripCard> = {}): TripCard {
  return {
    orderId: 'TC1',
    primaryElderId: 'mom',
    legs: [
      leg(),
      leg({
        legId: 'leg-ret',
        direction: 'return',
        productId: 'G79',
        fromName: '北京西站',
        toName: '广州南站',
        departAt: T('2026-11-01', '14:00'),
        arriveAt: T('2026-11-01', '22:00'),
        leaveAt: T('2026-11-01', '11:00'),
      }),
    ],
    days: [
      // 乘车日只有吃药的安排：不算游玩日
      { date: D1, title: '去北京', slots: [{ start: '20:00', kind: 'medicine', text: '爸爸吃降压药' }] },
      {
        date: '2026-10-30',
        title: '八达岭长城',
        slots: [{ start: '09:00', kind: 'attraction', attractionId: 'bj-badaling', attractionName: '八达岭长城', text: '游览长城' }],
      },
      {
        date: '2026-10-29',
        title: '故宫',
        slots: [
          { start: '09:00', end: '11:30', kind: 'attraction', attractionId: 'bj-palace', attractionName: '故宫', text: '游览故宫' },
          { start: '13:30', kind: 'rest', text: '回酒店午睡' },
        ],
      },
    ],
    reminders: [],
    faq: [],
    overview: { mandarin: '', dialect: '' },
    dayCards: [],
    compiled: { dialectDone: true, audioDone: true },
    delivered: true,
    deliveredAt: T('2026-10-26', '20:10'),
    opened: true,
    locationConsent: true,
    tripEnded: false,
    ...over,
  };
}

const PLAN = {
  destination: '北京',
  pickup: { type: 'car', name: '张师傅', meetPoint: '北京西站北出口电梯旁', meetAt: T(D1, '18:00') },
  hotel: { name: '北京新侨诺富特饭店' },
} as unknown as Plan;

function state(over: Partial<DemoState> = {}): DemoState {
  return {
    version: 1,
    clock: { baseDemo: T(D1, '09:00'), baseReal: 0, speed: 0 },
    request: REQUEST,
    chat: [],
    profile: [],
    careAsked: { answered: [], skipped: [] },
    pendingQuestions: [],
    plan: PLAN,
    tripCard: tripCard(),
    timeline: [],
    notifications: [],
    pickupMessages: [],
    modelOverrides: {},
    ...over,
  };
}

const note = (id: string, kind: string, at: string, handled = false, extra: Partial<Notification> = {}): Notification => ({
  id,
  kind,
  text: `${kind}-${id}`,
  at,
  handled,
  ...extra,
});

describe('时间和来源', () => {
  it('同一天只显示 HH:mm，跨天带上日期；不合法的原样返回', () => {
    expect(formatAt(T(D1, '18:20'), D1)).toBe('18:20');
    expect(formatAt(T(D1, '18:20'), '2026-10-29')).toBe('10月28日 18:20');
    expect(formatAt('bad', D1)).toBe('bad');
  });

  it('来源标签', () => {
    expect(sourceLabel('location')).toBe('位置事件');
    expect(sourceLabel('elder')).toBe('长辈确认');
    expect(sourceLabel('demo')).toBe('演示控制');
    expect(sourceLabel('x')).toBe('其他');
  });

  it('按时间倒序，时间相同时后写入的在前', () => {
    const list = [
      { id: 'a', at: T(D1, '10:00') },
      { id: 'b', at: T(D1, '12:00') },
      { id: 'c', at: T(D1, '10:00') },
    ];
    expect(sortByTimeDesc(list).map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('时间线分组', () => {
  const entries: TimelineEntry[] = [
    { id: 't1', at: T('2026-10-26', '20:10'), text: '行程卡已送达，等待妈妈打开', source: 'demo' },
    { id: 't2', at: T(D1, '08:30'), text: '妈妈已到第 2/6 步「进站」', source: 'location' },
    { id: 't3', at: T(D1, '09:10'), text: '妈妈已到第 3/6 步「检票」', source: 'elder' },
  ];

  it('日期新的组在前，组内最新的在前；今天的组标明“今天”', () => {
    const groups = groupTimeline(entries, D1);
    expect(groups.map((g) => g.label)).toEqual(['今天 · 10月28日 周三', '10月26日 周一']);
    expect(groups[0]!.entries.map((e) => e.id)).toEqual(['t3', 't2']);
    expect(groups[1]!.entries.map((e) => e.id)).toEqual(['t1']);
  });

  it('只取最新的几条', () => {
    const groups = groupTimeline(entries, D1, 1);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.entries.map((e) => e.id)).toEqual(['t3']);
  });
});

describe('通知', () => {
  it('未处理的置顶（要子女处理的在只等长辈确认的提醒前面），各部分按时间倒序；提醒按展示和确认推出“已提醒 / 已确认”', () => {
    const s = state({
      notifications: [
        note('n1', 'safe', T(D1, '18:30'), true),
        note('n2', 'delay', T(D1, '15:00')),
        note('n3', 'call', T(D1, '16:00')),
        note('n4', 'help', T(D1, '17:00'), true),
      ],
      tripCard: tripCard({
        reminders: [
          { id: 'r1', kind: 'eve', triggerAt: T('2026-10-27', '19:00'), mandarin: '明天 08:00 出门', dialect: '', status: 'acked' },
          { id: 'r2', kind: 'arriving', triggerAt: T(D1, '17:45'), mandarin: '快到站了', dialect: '', status: 'shown' },
          { id: 'r3', kind: 'leave', triggerAt: T(D1, '07:00'), mandarin: '一小时后出门', dialect: '', status: 'skipped' },
          { id: 'r4', kind: 'medicine', triggerAt: T(D1, '20:00'), mandarin: '吃药', dialect: '', status: 'scheduled' },
        ],
      }),
      timeline: [{ id: 't1', at: T('2026-10-27', '19:05'), text: '妈妈已确认：明天 08:00 出门', source: 'elder' }],
    });
    const list = careNotices(s);
    expect(list.map((n) => [n.key, n.pending])).toEqual([
      ['n3', true],
      ['n2', true],
      ['rem:r2', true],
      ['n1', false],
      ['n4', false],
      ['rem:r1', false],
    ]);
    expect(list[2]).toMatchObject({ kind: 'reminder', text: '已提醒妈妈：快到站了', at: T(D1, '17:45') });
    expect(list.at(-1)).toMatchObject({ text: '妈妈已确认：明天 08:00 出门', at: T('2026-10-27', '19:05') });
  });

  it('未处理的呼叫，最新的在前', () => {
    const s = state({
      notifications: [note('c1', 'call', T(D1, '10:00')), note('c2', 'call', T(D1, '11:00')), note('c3', 'call', T(D1, '12:00'), true)],
    });
    expect(pendingCalls(s).map((n) => n.id)).toEqual(['c2', 'c1']);
    expect(pendingCalls(undefined)).toEqual([]);
  });

  it('求助通知对应当前的求助卡', () => {
    const at = T(D1, '17:00');
    const help = {
      orderId: 'TC1',
      card: { id: 'h1', at, source: 'preset', text: '您好…', need: '请问出口在哪？', dialectName: '粤语', dialectNote: '', elderDialect: '' },
      replies: [],
    } as unknown as DemoState['help'];
    const s = state({ help, notifications: [note('h-old', 'help', T(D1, '12:00')), note('h-new', 'help', at)] });
    expect(helpSessionFor(s, s.notifications[1]!)).toBe(help);
    expect(helpSessionFor(s, s.notifications[0]!)).toBeUndefined();
  });

  it('发给接站人的消息最新的在前', () => {
    const s = state({
      pickupMessages: [
        { at: T('2026-10-26', '20:10'), to: '张师傅', text: '张师傅您好' },
        { at: T(D1, '15:01'), to: '张师傅', text: '更新：张师傅您好' },
      ],
    });
    expect(pickupMessagesDesc(s).map((m) => m.text)).toEqual(['更新：张师傅您好', '张师傅您好']);
  });
});

describe('晚点通知', () => {
  const TEXT =
    'G66 列车晚点约 90 分钟，预计 19:30 到北京西站（原定 18:00）。已提醒爸妈坐着休息，不用着急。' +
    '接站：张师傅现在约的是 18:00，需要推后到 19:30。当天安排：预计 20:30 到北京新侨诺富特饭店，后面的安排不受影响。' +
    '建议：先一键推后接站。改签方案（模拟）：改乘 G80。调整当天安排（模拟）：晚饭改在酒店附近简单吃，早点休息。';

  it('拆成标题和各项，改签和调整当天安排另外展示', () => {
    const { headline, items } = splitDelayText(TEXT);
    expect(headline).toBe('G66 列车晚点约 90 分钟，预计 19:30 到北京西站（原定 18:00）');
    expect(items).toEqual([
      { text: '已提醒爸妈坐着休息，不用着急' },
      { label: '接站', text: '张师傅现在约的是 18:00，需要推后到 19:30' },
      { label: '当天安排', text: '预计 20:30 到北京新侨诺富特饭店，后面的安排不受影响' },
      { label: '建议', text: '先一键推后接站' },
    ]);
  });

  it('处理情况：操作按固定顺序；推后接站后带上新的接站时间和更新消息；改签已确认', () => {
    const n = note('nd', 'delay', T(D1, '15:00'), true, { actions: ['adjustDay', 'postponePickup'] });
    const out = leg({
      current: 3,
      delayMin: 90,
      delayHandling: { notificationId: 'nd', pickupShiftMin: 90, rebookPlan: '改乘 G80', adjustDayPlan: '晚饭简单吃', rebookedAt: T(D1, '15:05') },
    });
    const s = state({
      plan: { ...PLAN, pickup: { ...PLAN.pickup!, meetAt: T(D1, '19:30') } },
      tripCard: tripCard({ legs: [out] }),
      notifications: [n],
      pickupMessages: [
        { at: T('2026-10-26', '20:10'), to: '张师傅', text: '张师傅您好' },
        { at: T(D1, '15:06'), to: '张师傅', text: '更新：张师傅您好，G66 列车晚点约 90 分钟' },
      ],
    });
    const v = delayViewOf(s, n)!;
    expect(v.actions).toEqual(['postponePickup', 'adjustDay']);
    expect(v.arriveAt).toBe(T(D1, '19:30'));
    expect(v.postponed).toMatchObject({ meetAt: T(D1, '19:30'), name: '张师傅', message: { at: T(D1, '15:06') } });
    expect(v.rebooked).toEqual({ at: T(D1, '15:05'), plan: '改乘 G80' });
    expect(v.dayAdjusted).toBeUndefined();
    expect(v.rebookPlan).toBe('改乘 G80');

    // 接站推后的分钟数与现在的晚点分钟数不同：还没按这次晚点推后
    const changed = state({ ...s, tripCard: tripCard({ legs: [{ ...out, delayMin: 120 }] }) });
    expect(delayViewOf(changed, n)!.postponed).toBeUndefined();
    // 不是这段当前的晚点通知
    expect(delayViewOf(s, note('old', 'delay', T(D1, '14:00')))).toBeUndefined();
  });
});

describe('行程状态摘要', () => {
  it('行程卡还没送出、已送达等待打开', () => {
    const notSent = state({ tripCard: tripCard({ delivered: false, opened: false }) });
    expect(careSummary(notSent, T('2026-10-26', '20:00'))).toMatchObject({ headline: '行程卡还没有送出', card: { delivered: false } });
    const sent = state({ tripCard: tripCard({ opened: false, locationConsent: undefined }) });
    expect(careSummary(sent, T('2026-10-26', '20:20'))).toMatchObject({
      headline: '行程卡已送达，等待妈妈打开',
      card: { delivered: true, opened: false, consent: 'unset' },
    });
    expect(careSummary(state({ tripCard: undefined }), T(D1, '09:00')).headline).toBe('还没有行程卡');
  });

  it('出发前一天：倒计时', () => {
    const s = careSummary(state(), T('2026-10-27', '10:00'));
    expect(s.headline).toBe('爸妈明天出发');
    expect(s.detail).toContain('G66');
    expect(s.card).toMatchObject({ opened: true, consent: 'agree' });
  });

  it('乘车日：第 n/6 步，晚点时提示新的到达时间', () => {
    const s = careSummary(state({ tripCard: tripCard({ legs: [leg({ current: 2, delayMin: 20 })] }) }), T(D1, '09:30'));
    expect(s).toMatchObject({ headline: '去程第 3/6 步「检票」', tone: 'warn' });
    expect(s.detail).toBe('G66 广州南站→北京西站，晚点 20 分钟，预计 18:20 到');
    expect(s.leg!.steps.map((x) => x.status)).toEqual(['done', 'done', 'current', 'todo', 'todo', 'todo']);

    const before = careSummary(state(), T(D1, '07:00'));
    expect(before.headline).toBe('今天去程，还没出门');
  });

  it('出站后：等待会合、已会合、已入住', () => {
    const at = T(D1, '18:40');
    expect(careSummary(state({ tripCard: tripCard({ legs: [leg({ current: 6 })] }) }), at).headline).toBe('已出站，等待和张师傅会合');
    const met = careSummary(state({ tripCard: tripCard({ legs: [leg({ current: 6, metAt: T(D1, '18:25') })] }) }), at);
    expect(met).toMatchObject({ headline: '已和张师傅会合，正在去酒店', tone: 'safe' });
    const inHotel = careSummary(
      state({ tripCard: tripCard({ legs: [leg({ current: 6, metAt: T(D1, '18:25'), checkinAt: T(D1, '19:10') })] }) }),
      T(D1, '19:30'),
    );
    expect(inHotel.headline).toBe('已入住北京新侨诺富特饭店');
  });

  it('游玩日：第 n 天的进度', () => {
    const progress = [{ date: '2026-10-29', leftAt: T('2026-10-29', '08:30'), attractions: [{ attractionId: 'bj-palace', name: '故宫', at: T('2026-10-29', '09:05') }] }];
    const s = careSummary(state({ tripCard: tripCard({ dayProgress: progress }) }), T('2026-10-29', '10:00'));
    expect(s.headline).toBe('游玩日第 1 天：已到达故宫');
    const back = careSummary(
      state({ tripCard: tripCard({ dayProgress: [{ ...progress[0]!, backHotelAt: T('2026-10-29', '13:20') }] }) }),
      T('2026-10-29', '14:00'),
    );
    expect(back).toMatchObject({ headline: '游玩日第 1 天：已返回酒店', tone: 'safe' });
    expect(careSummary(state(), T('2026-10-30', '07:00')).headline).toBe('游玩日第 2 天：还没出门');
  });

  it('游玩日进度列表：已开始或已有进度的天，景点带到达时间', () => {
    const card = tripCard({
      dayProgress: [
        {
          date: '2026-10-29',
          leftAt: T('2026-10-29', '08:30'),
          attractions: [{ attractionId: 'bj-palace', name: '故宫', at: T('2026-10-29', '09:05') }],
          backHotelAt: T('2026-10-29', '13:20'),
        },
      ],
    });
    expect(dayProgressViews(card, D1)).toEqual([
      {
        date: '2026-10-29',
        index: 1,
        title: '故宫',
        isToday: false,
        leftAt: T('2026-10-29', '08:30'),
        attractions: [{ name: '故宫', at: T('2026-10-29', '09:05') }],
        backHotelAt: T('2026-10-29', '13:20'),
      },
    ]);
    const views = dayProgressViews(card, '2026-10-30');
    expect(views.map((v) => [v.index, v.isToday])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(views[1]!.attractions).toEqual([{ name: '八达岭长城' }]);
    expect(dayProgressViews(undefined, D1)).toEqual([]);
  });
});
