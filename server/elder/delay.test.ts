// 晚点处理（server/elder/delay.ts）的单元测试：真实演示数据编译的行程卡（去程 G66 10-28 10:00 广州南站 → 18:00 北京西站，
// 张师傅接站专车，10-28 晚上 20:00 爸爸吃降压药），演示时钟暂停在车上（15:00）。不调用模型和语音。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { selectNowCard } from '../../shared/now-card';
import type { DemoState, Notification } from '../../shared/types';
import { applyEvent } from '../demo/events';
import { HttpError } from '../http/router';
import { loadRealDataset } from '../orders/test-plan';
import { createInitialState } from '../state/store';
import { compileTripCard } from '../tripcard/compile';
import { demoTripCardInput } from '../tripcard/test-card';
import {
  applyDelayAction,
  computeDelayImpact,
  delayActionsFor,
  delayedArrival,
  findRebookOption,
  postponedMeetAt,
  registerDelayEventHandlers,
  roundUpTo5,
  type DelayActionBody,
} from './delay';

const ds = loadRealDataset();
const input = demoTripCardInput(ds);
const card = compileTripCard(input);
const ON_TRAIN = '2026-10-28T15:00:00+08:00';
const opts = { realNowMs: 0 };
const pickup = input.plan.pickup!;
const hotelName = input.plan.hotel!.name;

/** 演示状态：出行信息、方案和已打开的行程卡，去程已上车；时钟暂停在 at */
function makeDemoState(at = ON_TRAIN): DemoState {
  const s = createInitialState({ baseDemo: at, now: 0 });
  s.clock = { baseDemo: at, baseReal: 0, speed: 0 };
  s.request = structuredClone(input.request);
  s.plan = structuredClone(input.plan);
  s.tripCard = { ...structuredClone(card), delivered: true, opened: true, locationConsent: true };
  s.tripCard.legs[0]!.current = 3;
  return s;
}

const delay = (d: DemoState, minutes: number, legIndex?: number) =>
  applyEvent(d, { type: 'delay', minutes, ...(legIndex !== undefined ? { legIndex } : {}) }, 'demo', opts);
const act = (d: DemoState, body: DelayActionBody) => applyDelayAction(d, body, opts);
const delayNotifications = (d: DemoState): Notification[] => d.notifications.filter((n) => n.kind === 'delay');

function httpStatus(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof HttpError) return err.status;
    throw err;
  }
  return undefined;
}

let off: () => void;
beforeAll(() => {
  off = registerDelayEventHandlers(ds);
});
afterAll(() => off());

describe('晚点后的时间计算', () => {
  it('新的预计到达时间 = 原到达时间 + 晚点分钟数（可跨天）', () => {
    expect(delayedArrival('2026-10-28T18:00:00+08:00', 20)).toBe('2026-10-28T18:20:00+08:00');
    expect(delayedArrival('2026-10-28T23:50:00+08:00', 30)).toBe('2026-10-29T00:20:00+08:00');
  });

  it('推后接站：按原接站时间加晚点分钟数，已推后过的重算', () => {
    expect(postponedMeetAt('2026-10-28T18:00:00+08:00', 0, 20)).toBe('2026-10-28T18:20:00+08:00');
    expect(postponedMeetAt('2026-10-28T18:20:00+08:00', 20, 50)).toBe('2026-10-28T18:50:00+08:00');
    expect(postponedMeetAt('2026-10-28T18:50:00+08:00', 50, 30)).toBe('2026-10-28T18:30:00+08:00');
  });

  it('只有晚点不少于 60 分钟时才提供改签和调整当天安排', () => {
    expect(delayActionsFor(59, { pickupNeedsUpdate: true })).toEqual(['postponePickup']);
    expect(delayActionsFor(60, { pickupNeedsUpdate: true })).toEqual(['postponePickup', 'rebook', 'adjustDay']);
    expect(delayActionsFor(90, { pickupNeedsUpdate: false, rebooked: true })).toEqual(['adjustDay']);
    expect(delayActionsFor(30, { pickupNeedsUpdate: false })).toEqual([]);
  });

  it('向上取整到 5 分钟', () => {
    expect(roundUpTo5('2026-10-28T19:31:00+08:00')).toBe('2026-10-28T19:35:00+08:00');
    expect(roundUpTo5('2026-10-28T19:35:00+08:00')).toBe('2026-10-28T19:35:00+08:00');
  });
});

describe('晚点事件：通知两端', () => {
  it('30 分钟：长辈端安抚，看护面板只给推后接站', () => {
    const d = makeDemoState();
    const r = delay(d, 30);
    // 时间线保持事件模块的默认文字
    expect(r.entry).toMatchObject({ text: 'G66 列车晚点 30 分钟', source: 'demo' });
    const leg = d.tripCard!.legs[0]!;
    expect(leg.delayMin).toBe(30);
    // 到站提醒随新的到达时间后移（到站前 15 分钟）
    expect(d.tripCard!.reminders.find((x) => x.id === `rem-arriving-${leg.legId}`)!.triggerAt).toBe('2026-10-28T18:15:00+08:00');

    const [n, ...rest] = delayNotifications(d);
    expect(rest).toEqual([]);
    expect(n).toMatchObject({ kind: 'delay', handled: false, at: ON_TRAIN, actions: ['postponePickup'] });
    expect(n!.text).toContain('G66 列车晚点约 30 分钟，预计 18:30 到北京西站（原定 18:00）');
    expect(n!.text).toContain('接站：张师傅现在约的是 18:00，需要推后到 18:30');
    expect(n!.text).toContain(`当天安排：预计 19:30 到${hotelName}，后面的安排不受影响`);
    expect(n!.text).toContain('建议：一键推后接站');
    expect(n!.text).not.toContain('改签');

    expect(d.tripCard!.delayNotice).toMatchObject({
      kind: 'comfort',
      legId: leg.legId,
      delayMin: 30,
      arriveAt: '2026-10-28T18:30:00+08:00',
      mandarin: '列车晚点约 30 分钟，预计 18:30 到北京西站。坐着休息，不用着急，张师傅会等你们。',
      ready: false,
    });

    // 现在卡片：新的预计到达时间和安抚内容
    const now = selectNowCard(d, ON_TRAIN);
    expect(now.keyInfo.find((k) => k.label === '预计到达')?.value).toBe('18:30');
    expect(now.notice).toEqual({ id: d.tripCard!.delayNotice!.id, kind: 'comfort', text: d.tripCard!.delayNotice!.mandarin });
  });

  it('90 分钟：三个操作，写明受影响的安排、改签方案和调整方案', () => {
    const d = makeDemoState();
    delay(d, 90);
    const n = delayNotifications(d)[0]!;
    expect(n.actions).toEqual(['postponePickup', 'rebook', 'adjustDay']);
    expect(n.text).toContain('预计 19:30 到北京西站');
    expect(n.text).toContain(`当天安排：预计 20:30 到${hotelName}，20:00 爸爸吃降压药会受影响`);
    // 已经在车上：没有更早到的车次
    expect(n.text).toContain('改签方案（模拟）：今天没有能更早到北京西站的车次，建议不改签，继续坐 G66');
    expect(n.text).toContain('调整当天安排（模拟）：预计 20:30 到');
    expect(n.text).toContain('20:00 爸爸吃降压药照常吃');
    expect(n.text).toContain('晚饭改在酒店附近简单吃');
    const impact = computeDelayImpact(d, d.tripCard!.legs[0]!);
    expect(impact).toMatchObject({ long: true, arriveAt: '2026-10-28T19:30:00+08:00', settle: { kind: 'hotel', at: '2026-10-28T20:30:00+08:00' } });
    expect(impact.affectedSlots.map((s) => s.start)).toEqual(['20:00']);
  });

  it('还没出发时的改签方案：同线路、赶得上、比晚点后更早到的班次', () => {
    const d = makeDemoState('2026-10-28T08:00:00+08:00');
    d.tripCard!.legs[0]!.current = 0;
    const leg = d.tripCard!.legs[0]!;
    const newArrive = delayedArrival(leg.arriveAt, 90);
    const option = findRebookOption(ds, d.plan!.legs[0], leg, newArrive, '2026-10-28T08:00:00+08:00');
    expect(option).toBeDefined();
    expect(option!.productId).not.toBe('G66');
    expect(option!.departAt >= '2026-10-28T08:30:00+08:00').toBe(true);
    expect(option!.arriveAt < newArrive).toBe(true);
    delay(d, 90);
    expect(d.tripCard!.legs[0]!.delayHandling!.rebookPlan).toContain(`改乘 ${option!.productId}`);
    expect(findRebookOption(undefined, d.plan!.legs[0], leg, newArrive, '2026-10-28T08:00:00+08:00')).toBeUndefined();
  });

  it('同一段重复的晚点：没处理的通知原地更新；处理后分钟数不变不再通知，变了才追加新的', () => {
    const d = makeDemoState();
    delay(d, 20);
    const first = delayNotifications(d)[0]!;
    const notice20 = d.tripCard!.delayNotice!.id;
    delay(d, 40);
    expect(delayNotifications(d)).toHaveLength(1);
    expect(delayNotifications(d)[0]).toMatchObject({ id: first.id, handled: false, actions: ['postponePickup'] });
    expect(delayNotifications(d)[0]!.text).toContain('约 40 分钟');
    const notice40 = d.tripCard!.delayNotice!;
    expect(notice40.id).not.toBe(notice20);
    expect(notice40.mandarin).toContain('约 40 分钟');
    // 同样的分钟数再报一次：通知原地更新，长辈端的提示不换
    delay(d, 40);
    expect(delayNotifications(d)).toHaveLength(1);
    expect(d.tripCard!.delayNotice!.id).toBe(notice40.id);

    act(d, { action: 'postponePickup' });
    delay(d, 40);
    expect(delayNotifications(d)).toHaveLength(1);

    delay(d, 50);
    const list = delayNotifications(d);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ id: first.id, handled: true });
    expect(list[0]!.actions).toBeUndefined();
    expect(list[1]).toMatchObject({ handled: false, actions: ['postponePickup'] });
    expect(list[1]!.text).toContain('接站：张师傅现在约的是 18:40，需要推后到 18:50');
    expect(d.tripCard!.legs[0]!.delayHandling!.notificationId).toBe(list[1]!.id);
  });

  it('返程没有接站：不提供推后接站，安抚里说已经告诉子女', () => {
    const d = makeDemoState('2026-11-01T14:00:00+08:00');
    d.tripCard!.legs[0]!.current = 6;
    d.tripCard!.legs[1]!.current = 3;
    delay(d, 20, 1);
    const n = delayNotifications(d)[0]!;
    expect(n.actions).toBeUndefined();
    expect(n.text).toContain('航班延误约 20 分钟');
    expect(n.text).toContain('到家');
    expect(n.text).not.toContain('接站');
    expect(d.tripCard!.delayNotice!.mandarin).toMatch(/^航班延误约 20 分钟，预计 \d\d:\d\d 落地.+。坐着休息，不用着急，已经告诉女儿了。$/);
  });

  it('没有行程卡时只写时间线', () => {
    const d = makeDemoState();
    delete d.tripCard;
    expect(delay(d, 20).entry.text).toBe('列车晚点 20 分钟');
    expect(d.notifications).toEqual([]);
  });
});

describe('applyDelayAction：子女处理晚点', () => {
  it('推后接站：接站时间后移晚点分钟数，消息同步给接站人，长辈端告诉新的等候时间；重复处理 changed 为 false', () => {
    const d = makeDemoState();
    delay(d, 30);
    const messages = d.pickupMessages.length;
    const r = act(d, { action: 'postponePickup' });
    expect(r).toMatchObject({ action: 'postponePickup', changed: true, legIndex: 0, delayMin: 30, arriveAt: '2026-10-28T18:30:00+08:00' });
    expect(d.plan!.pickup!.meetAt).toBe('2026-10-28T18:30:00+08:00');
    expect(r.pickup?.meetAt).toBe('2026-10-28T18:30:00+08:00');

    expect(d.pickupMessages).toHaveLength(messages + 1);
    const msg = d.pickupMessages.at(-1)!;
    expect(msg).toEqual(r.pickupMessage);
    expect(msg).toMatchObject({ at: ON_TRAIN, to: '张师傅' });
    expect(msg.text).toMatch(/^更新：张师傅您好，G66 列车晚点约 30 分钟，预计 18:30 到北京西站，出站大约还要 15 分钟。/);
    expect(msg.text).toContain(`接站时间改到 18:30，接站点不变：${pickup.meetPoint}`);
    expect(d.tripCard!.pickupMessage!.text).toContain('预计 18:30');
    expect(d.tripCard!.pickupMessage!.text).not.toContain('预计 18:00');
    // “谁来接我们”的预生成答案也换成新的接站时间，旧的语音作废
    const pickupFaqs = () => d.tripCard!.faq.filter((f) => f.answerKey === 'pickup');
    expect(pickupFaqs().length).toBeGreaterThan(0);
    for (const f of pickupFaqs()) {
      expect(f.answerMandarin).toContain('18:30 到北京西站后');
      expect(f.answerMandarin).not.toContain('18:00');
      expect(f.answerDialect).toContain('18:30');
      expect(f.audioUrl).toBeUndefined();
    }

    expect(d.timeline.at(-1)).toMatchObject({ text: '已推后接站到 18:30，已通知张师傅', source: 'demo' });
    const n = delayNotifications(d)[0]!;
    expect(n.handled).toBe(true);
    expect(n.actions).toBeUndefined();
    expect(r.notification).toEqual(n);

    const point = pickup.meetPoint.replace(/（[^）]*）/g, '');
    expect(d.tripCard!.delayNotice).toMatchObject({
      kind: 'pickup',
      meetAt: '2026-10-28T18:30:00+08:00',
      mandarin: `已经跟张师傅说好了。张师傅会在 18:30，在${point}等你们。不用着急。`,
      ready: false,
    });
    expect(selectNowCard(d, ON_TRAIN).notice?.kind).toBe('pickup');

    const again = act(d, { action: 'postponePickup' });
    expect(again.changed).toBe(false);
    expect(d.pickupMessages).toHaveLength(messages + 1);

    // 晚点又变成 50 分钟：再推后一次，仍是原接站时间 + 50 分钟
    delay(d, 50);
    expect(act(d, { action: 'postponePickup' }).changed).toBe(true);
    expect(d.plan!.pickup!.meetAt).toBe('2026-10-28T18:50:00+08:00');
    expect(d.tripCard!.pickupMessage!.text).toContain('预计 18:50');
    expect(pickupFaqs().every((f) => f.answerMandarin.includes('18:50 到北京西站后'))).toBe(true);
  });

  it('90 分钟：改签方案和调整当天安排确认后执行，重复确认 changed 为 false', () => {
    const d = makeDemoState();
    d.tripCard!.days.find((x) => x.date === '2026-10-28')!.slots.push({ start: '19:00', end: '20:00', kind: 'meal', text: '晚饭' });
    delay(d, 90);

    const rebook = act(d, { action: 'rebook' });
    expect(rebook.changed).toBe(true);
    expect(rebook.plan).toBe(d.tripCard!.legs[0]!.delayHandling!.rebookPlan);
    expect(d.timeline.at(-1)!.text).toBe(`已确认改签方案（模拟）：${rebook.plan}`);
    expect(delayNotifications(d)[0]).toMatchObject({ handled: true, actions: ['postponePickup', 'adjustDay'] });
    expect(act(d, { action: 'rebook' }).changed).toBe(false);
    // 不改订单和车次
    expect(d.tripCard!.legs[0]!.productId).toBe('G66');

    const adjust = act(d, { action: 'adjustDay' });
    expect(adjust.changed).toBe(true);
    expect(adjust.plan).toContain('19:00 晚饭推后到 20:30');
    expect(adjust.plan).toContain('20:00 爸爸吃降压药照常吃');
    const slots = d.tripCard!.days.find((x) => x.date === '2026-10-28')!.slots;
    expect(slots.find((s) => s.text === '晚饭')).toMatchObject({ start: '20:30', end: '21:30' });
    expect(slots.find((s) => s.start === '20:00')?.kind).toBe('medicine');
    expect(act(d, { action: 'adjustDay' }).changed).toBe(false);

    expect(act(d, { action: 'postponePickup' }).changed).toBe(true);
    expect(d.plan!.pickup!.meetAt).toBe('2026-10-28T19:30:00+08:00');
    expect(delayNotifications(d)[0]!.actions).toBeUndefined();
  });

  it('不可用时 409，通知不存在 404', () => {
    const d = makeDemoState();
    // 没有晚点
    expect(httpStatus(() => act(d, { action: 'postponePickup' }))).toBe(409);
    delay(d, 30);
    // 晚点不到 60 分钟
    expect(httpStatus(() => act(d, { action: 'rebook' }))).toBe(409);
    expect(httpStatus(() => act(d, { action: 'adjustDay' }))).toBe(409);
    expect(httpStatus(() => act(d, { action: 'postponePickup', notificationId: 'nt-none' }))).toBe(404);
    d.notifications.push({ id: 'nt-call', kind: 'call', text: '妈妈正在呼叫你', at: ON_TRAIN, handled: false });
    expect(httpStatus(() => act(d, { action: 'postponePickup', notificationId: 'nt-call' }))).toBe(409);
    const id = delayNotifications(d)[0]!.id;
    expect(act(structuredClone(d), { action: 'postponePickup', notificationId: id }).changed).toBe(true);

    const noPickup = structuredClone(d);
    delete noPickup.plan!.pickup;
    expect(httpStatus(() => act(noPickup, { action: 'postponePickup' }))).toBe(409);

    const noCard = structuredClone(d);
    delete noCard.tripCard;
    expect(httpStatus(() => act(noCard, { action: 'postponePickup' }))).toBe(409);
  });
});
