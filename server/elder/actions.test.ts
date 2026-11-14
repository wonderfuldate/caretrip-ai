// 长辈操作的单元测试：真实演示数据编译的行程卡（去程 G66 + 返程 CZ3106、张师傅接站、新侨诺富特 4 晚、4 个游玩日），
// 演示时钟暂停在指定时刻。会合、入住、到达景点和返回酒店分别用长辈操作和演示事件各走一遍，效果应相同。
import { beforeAll, describe, expect, it } from 'vitest';
import { selectNowCard } from '../../shared/now-card';
import type { DemoState } from '../../shared/types';
import { applyEvent, type DemoEvent } from '../demo/events';
import { HttpError } from '../http/router';
import { loadRealDataset } from '../orders/test-plan';
import { createInitialState, StateStore } from '../state/store';
import { compileTripCard } from '../tripcard/compile';
import { demoTripCardInput } from '../tripcard/test-card';
import { applyElderAction, ElderActionSchema, type ElderAction } from './actions';
import { registerElderEventHandlers } from './progress';

const ds = loadRealDataset();
const TOUR_DAY_10 = '2026-10-29T10:00:00+08:00';
const TOUR_DAY_14 = '2026-10-29T14:00:00+08:00';

/** 演示状态：出行信息、方案和已送出的行程卡；时钟暂停在 now */
function demoState(now: string, patch: (s: DemoState) => void = () => {}): DemoState {
  const input = demoTripCardInput(ds);
  const s = createInitialState({ baseDemo: now, now: 0 });
  s.clock.speed = 0;
  s.request = input.request;
  s.plan = input.plan;
  s.profile = [...input.profile];
  s.tripCard = { ...compileTripCard(input), delivered: true };
  patch(s);
  return s;
}

/** 去程出门时间（乘车日，现在卡片为陪行步骤） */
function travelNow(): string {
  return demoState(TOUR_DAY_10).tripCard!.legs[0]!.leaveAt;
}

const act = (s: DemoState, action: ElderAction) => applyElderAction(s, action, { realNowMs: 0 });
const event = (s: DemoState, e: DemoEvent) => applyEvent(s, e, 'demo', { realNowMs: 0 });

function httpStatus(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof HttpError) return err.status;
    throw err;
  }
  return undefined;
}

beforeAll(() => {
  registerElderEventHandlers();
});

describe('打开行程卡和位置共享', () => {
  it('open：第一次打开写时间线和位置共享状态，重复打开不变；未送出时 409', () => {
    const s = demoState(travelNow(), (d) => {
      d.tripCard!.opened = false;
    });
    const r = act(s, { action: 'open' });
    expect(r).toMatchObject({ action: 'open', changed: true });
    expect(s.tripCard!.opened).toBe(true);
    expect(r.entry).toMatchObject({ text: '妈妈已打开行程卡，还没有选择是否共享位置', source: 'elder' });
    expect(act(s, { action: 'open' }).changed).toBe(false);
    expect(s.timeline).toHaveLength(1);

    const unsent = demoState(travelNow(), (d) => {
      d.tripCard!.delivered = false;
      d.tripCard!.opened = false;
    });
    expect(httpStatus(() => act(unsent, { action: 'open' }))).toBe(409);
  });

  it('consent：同意时位置事件推进步骤，不同意时只记录；时间线写明位置共享状态', () => {
    const yes = demoState(travelNow(), (d) => {
      d.tripCard!.opened = true;
    });
    expect(act(yes, { action: 'consent', agree: true }).entry?.text).toBe('妈妈同意共享位置，陪行步骤会按位置自动前进');
    expect(yes.tripCard!.locationConsent).toBe(true);
    expect(event(yes, { type: 'location', step: 2 }).advanced).toBe(true);
    expect(act(yes, { action: 'consent', agree: true }).changed).toBe(false);

    const no = demoState(travelNow(), (d) => {
      d.tripCard!.opened = false;
    });
    const r = act(no, { action: 'consent', agree: false });
    expect(no.tripCard).toMatchObject({ opened: true, locationConsent: false });
    expect(r.entry?.text).toBe('妈妈已打开行程卡，不共享位置，每到一步由妈妈点“我到了”确认');
    expect(event(no, { type: 'location', step: 2 }).advanced).toBe(false);
    expect(no.tripCard!.legs[0]!.current).toBe(0);
  });
});

describe('陪行步骤', () => {
  it('step 每次推进一步，时间线来源为长辈确认；最后一步之后不再推进', () => {
    const s = demoState(travelNow(), (d) => {
      d.tripCard!.locationConsent = false;
    });
    const r = act(s, { action: 'step' });
    expect(r).toMatchObject({ changed: true, legIndex: 0, step: 1 });
    expect(r.entry).toMatchObject({ text: '妈妈已到第 2/6 步「进站」', source: 'elder' });
    for (let i = 2; i <= 6; i += 1) expect(act(s, { action: 'step' }).step).toBe(i);
    expect(s.timeline.at(-1)!.text).toBe('妈妈本段行程已完成');
    const over = act(s, { action: 'step', legIndex: 0 });
    expect(over).toMatchObject({ changed: false, step: 6 });
    expect(s.tripCard!.legs[0]!.current).toBe(6);
    expect(httpStatus(() => act(s, { action: 'step', legIndex: 5 }))).toBe(400);
  });

  it('乘车日的“我到了”等同于 step', () => {
    const s = demoState(travelNow());
    const r = act(s, { action: 'arrived' });
    expect(r).toMatchObject({ resolved: 'step', changed: true, legIndex: 0, step: 1 });
  });
});

describe('提醒和呼叫', () => {
  it('ack：已展示的提醒改为 acked 并写“已确认”；未展示 409，不存在 404，重复确认不变', () => {
    const s = demoState(travelNow());
    const [shown, scheduled] = s.tripCard!.reminders;
    shown!.status = 'shown';
    const r = act(s, { action: 'ack', reminderId: shown!.id });
    expect(r.changed).toBe(true);
    expect(s.tripCard!.reminders[0]!.status).toBe('acked');
    expect(r.entry).toMatchObject({ text: `妈妈已确认：${shown!.mandarin}`, source: 'elder' });
    expect(act(s, { action: 'ack', reminderId: shown!.id }).changed).toBe(false);
    expect(httpStatus(() => act(s, { action: 'ack', reminderId: scheduled!.id }))).toBe(409);
    expect(httpStatus(() => act(s, { action: 'ack', reminderId: 'no-such' }))).toBe(404);
  });

  it('call：写一条未处理的呼叫通知', () => {
    const s = demoState(travelNow());
    const r = act(s, { action: 'call' });
    expect(r.notification).toMatchObject({ kind: 'call', text: '妈妈正在呼叫你', handled: false });
    expect(s.notifications).toEqual([r.notification]);
  });

  it('没有行程卡时 409；未知操作校验不通过', () => {
    const s = createInitialState({ now: 0 });
    for (const a of ['open', 'call', 'met', 'hotel', 'arrived', 'step'] as const) {
      expect(httpStatus(() => act(s, { action: a }))).toBe(409);
    }
    expect(httpStatus(() => act(s, { action: 'ack', reminderId: 'x' }))).toBe(409);
    expect(ElderActionSchema.safeParse({ action: 'fly' }).success).toBe(false);
    expect(ElderActionSchema.safeParse({ action: 'consent' }).success).toBe(false);
    expect(ElderActionSchema.safeParse({ action: 'ack' }).success).toBe(false);
  });
});

describe('会合、入住和本程结束', () => {
  it('met：报平安含接站人姓名，陪行步骤到本段完成；重复点击不变', () => {
    const s = demoState(travelNow());
    const r = act(s, { action: 'met' });
    expect(r).toMatchObject({ resolved: 'met', changed: true, legEnded: false, tripEnded: false });
    expect(r.entry).toMatchObject({ text: '爸妈已和张师傅会合，正在去酒店', source: 'elder' });
    expect(r.notification).toMatchObject({ kind: 'safe', text: '爸妈已和张师傅会合，正在去酒店', handled: false });
    const leg = s.tripCard!.legs[0]!;
    expect(leg.metAt).toBe(travelNow());
    expect(leg.current).toBe(6);
    expect(leg.endedAt).toBeUndefined();
    expect(act(s, { action: 'met' }).changed).toBe(false);
  });

  it('到酒店了：去程入住，报平安“已入住{酒店名}”，本程结束并给长辈留一句话；还有返程时行程没有结束', () => {
    const s = demoState(travelNow());
    act(s, { action: 'met' });
    const r = act(s, { action: 'hotel' });
    const hotelName = s.plan!.hotel!.name;
    expect(r).toMatchObject({ resolved: 'checkin', changed: true, legEnded: true, tripEnded: false });
    expect(r.notification).toMatchObject({ kind: 'safe', text: `爸妈已入住${hotelName}` });
    expect(s.tripCard!.legs[0]!.endedAt).toBe(travelNow());
    expect(s.tripCard!.endNotice).toMatchObject({
      legId: s.tripCard!.legs[0]!.legId,
      mandarin: '已经通知了女儿，你们到酒店了，好好休息。',
      dialect: '已经通知了女儿，你们到酒店了，好好休息。',
      ready: false,
    });
    // 重复点击不再报平安；第二天的现在卡片仍是游玩日安排
    expect(act(s, { action: 'hotel' }).changed).toBe(false);
    expect(selectNowCard(s, TOUR_DAY_10).kind).toBe('tour');
  });

  it('只有去程时入住即整趟行程结束 tripEnded', () => {
    const s = demoState(travelNow(), (d) => {
      d.tripCard!.legs = d.tripCard!.legs.slice(0, 1);
    });
    expect(act(s, { action: 'hotel' })).toMatchObject({ resolved: 'checkin', legEnded: true, tripEnded: true });
    expect(s.tripCard!.tripEnded).toBe(true);
  });

  it('方案不含酒店时会合即本程结束', () => {
    const s = demoState(travelNow(), (d) => {
      delete d.plan!.hotel;
      d.tripCard!.legs = d.tripCard!.legs.slice(0, 1);
    });
    const r = act(s, { action: 'met' });
    expect(r).toMatchObject({ legEnded: true, tripEnded: true });
    expect(r.notification!.text).toBe('爸妈已和张师傅会合，平安到达北京');
    expect(s.tripCard!.endNotice!.mandarin).toBe('已经通知了女儿，你们和张师傅会合了，路上慢慢来。');
  });

  it('演示控制触发的会合和入住与长辈操作效果相同（只有来源不同）', () => {
    const byElder = demoState(travelNow());
    act(byElder, { action: 'met' });
    act(byElder, { action: 'hotel' });
    const byDemo = demoState(travelNow());
    event(byDemo, { type: 'met' });
    event(byDemo, { type: 'checkin' });

    const view = (s: DemoState) => ({
      timeline: s.timeline.map((t) => t.text),
      notifications: s.notifications.map(({ kind, text, handled }) => ({ kind, text, handled })),
      leg: s.tripCard!.legs[0],
      tripEnded: s.tripCard!.tripEnded,
      endNotice: { ...s.tripCard!.endNotice!, id: '' },
    });
    expect(view(byDemo)).toEqual(view(byElder));
    expect(byElder.timeline.map((t) => t.source)).toEqual(['elder', 'elder']);
    expect(byDemo.timeline.map((t) => t.source)).toEqual(['demo', 'demo']);
  });

  it('store.update 中出错时状态不变', () => {
    const store = new StateStore({ state: demoState(travelNow()) });
    expect(() => store.update((d) => act(d, { action: 'step', legIndex: 9 }))).toThrow(HttpError);
    expect(() => store.update((d) => act(d, { action: 'ack', reminderId: 'no-such' }))).toThrow(HttpError);
    expect(store.version).toBe(0);
    expect(store.get().timeline).toEqual([]);
  });
});

describe('游玩日进度', () => {
  it('“我到了”依次标记到达景点和返回酒店，返回酒店后报平安；都确认过后 409', () => {
    const s = demoState(TOUR_DAY_10);
    const a = act(s, { action: 'arrived' });
    expect(a).toMatchObject({ resolved: 'attraction', changed: true });
    expect(a.entry).toMatchObject({ text: '爸妈已到达故宫博物院', source: 'elder' });
    expect(s.tripCard!.dayProgress).toEqual([
      { date: '2026-10-29', leftAt: TOUR_DAY_10, attractions: [{ attractionId: 'bj-palace-museum', name: '故宫博物院', at: TOUR_DAY_10 }] },
    ]);

    const b = act(s, { action: 'arrived' });
    expect(b).toMatchObject({ resolved: 'hotel', changed: true });
    expect(b.notification).toMatchObject({ kind: 'safe', text: '爸妈已回到酒店休息' });
    expect(s.tripCard!.dayProgress![0]!.backHotelAt).toBe(TOUR_DAY_10);
    expect(httpStatus(() => act(s, { action: 'arrived' }))).toBe(409);
  });

  it('午休时段点“我到了”或“到酒店了”都是返回酒店', () => {
    const s = demoState(TOUR_DAY_14);
    expect(act(s, { action: 'arrived' }).resolved).toBe('hotel');
    const t = demoState(TOUR_DAY_14);
    const r = act(t, { action: 'hotel' });
    expect(r).toMatchObject({ resolved: 'hotel', changed: true, tripEnded: false });
    expect(t.tripCard!.dayProgress![0]).toMatchObject({ date: '2026-10-29', backHotelAt: TOUR_DAY_14, attractions: [] });
  });

  it('演示控制的到达景点、返回酒店与长辈操作效果相同', () => {
    const byElder = demoState(TOUR_DAY_10);
    act(byElder, { action: 'arrived' });
    act(byElder, { action: 'hotel' });
    const byDemo = demoState(TOUR_DAY_10);
    event(byDemo, { type: 'attraction', attractionId: 'bj-palace-museum' });
    event(byDemo, { type: 'hotel' });
    expect(byDemo.tripCard!.dayProgress).toEqual(byElder.tripCard!.dayProgress);
    expect(byDemo.timeline.map((t) => t.text)).toEqual(byElder.timeline.map((t) => t.text));
    expect(byDemo.notifications.map((n) => n.text)).toEqual(['爸妈已回到酒店休息']);
    // 没给景点编号时取当天第一个还没到达的景点
    const auto = demoState(TOUR_DAY_10);
    expect(event(auto, { type: 'attraction' }).entry.text).toBe('爸妈已到达故宫博物院');
  });
});
