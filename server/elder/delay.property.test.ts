// Feature: xiaoxing-elder-travel, Property 11: 晚点后的时间计算
// For any 原到达时间和晚点分钟数，新的预计到达时间等于原到达时间加上晚点分钟数；子女确认推后接站后，
// 接站时间后移同样的分钟数；只有晚点不少于 60 分钟时才提供改签或调整当天安排的方案。
// **Validates: Requirements 15.1, 15.3, 15.4**
//
// 做法：
// 1. 纯函数：任意 +08:00 的到达时间（秒级任意时刻，以及晚上 20 点后、月末年末等容易跨天的整分钟）和 0～600 分钟的晚点，
//    检查 delayedArrival 的差值和跨天后的日期；postponedMeetAt 连续重算后仍是原接站时间 + 最后一次的晚点分钟数；
//    delayActionsFor 的操作与晚点分钟数、是否已确认一一对应。
// 2. 演示状态（真实数据编译的行程卡：去程 G66 18:00 到北京西站，张师傅接站，有酒店）：经 applyEvent 施加同一段的
//    晚点事件序列（分钟数从一小组值里挑，常有重复，偏向 60 分钟上下），穿插子女的确认操作，
//    用一个简单模型（当前分钟数、接站已推后的分钟数、是否已确认改签和调整安排）逐步核对状态。
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, dateOf, diffMinutes, fromEpochMs, fromMinutes, isValidIso, toEpochMs, toIso, type IsoStr } from '../../shared/time';
import type { DemoState, Notification } from '../../shared/types';
import { applyEvent } from '../demo/events';
import { HttpError } from '../http/router';
import { loadRealDataset } from '../orders/test-plan';
import {
  applyDelayAction,
  computeDelayImpact,
  DELAY_ACTIONS,
  DELAY_NOTIFICATION_KIND,
  delayActionsFor,
  delayedArrival,
  isLongDelay,
  LONG_DELAY_MIN,
  postponedMeetAt,
  registerDelayEventHandlers,
  type DelayAction,
  type DelayActionResult,
} from './delay';
import { demoQaState } from './test-qa-fixture';

const RUNS = { numRuns: 100 };
const MAX_DELAY_MIN = 600;

const ds = loadRealDataset();
/** 还没出发（可能找得到更早到的改签班次）和已经在车上两个时刻 */
const BEFORE_DEPART = '2026-10-28T08:00:00+08:00';
const ON_TRAIN = '2026-10-28T15:00:00+08:00';
const BASE: Readonly<Record<string, DemoState>> = {
  [BEFORE_DEPART]: demoQaState(ds, BEFORE_DEPART),
  [ON_TRAIN]: demoQaState(ds, ON_TRAIN),
};
const freshState = (at: string): DemoState => structuredClone(BASE[at]!);

const opts = { realNowMs: 0 };
const delay = (d: DemoState, minutes: number) => applyEvent(d, { type: 'delay', legIndex: 0, minutes }, 'demo', opts);
const act = (d: DemoState, action: DelayAction): DelayActionResult => applyDelayAction(d, { action }, opts);

/** 期望抛出 HttpError(409)，且状态不变 */
function expectConflictUnchanged(d: DemoState, action: DelayAction, where: string): void {
  const before = structuredClone(d);
  let error: unknown;
  try {
    act(d, action);
  } catch (err) {
    error = err;
  }
  expect(error, `${where}：${action} 应被拒绝`).toBeInstanceOf(HttpError);
  expect((error as HttpError).status, `${where}：${action} 的状态码`).toBe(409);
  expect(d, `${where}：被拒绝后状态不变`).toEqual(before);
}

let off: () => void;
beforeAll(() => {
  off = registerDelayEventHandlers(ds);
  // 演示方案：去程有接站安排，接站时间合法
  for (const s of Object.values(BASE)) {
    expect(s.tripCard!.legs[0]!.direction).toBe('outbound');
    expect(isValidIso(s.plan!.pickup!.meetAt)).toBe(true);
  }
});
afterAll(() => off());

// ---------------------------------------------------------------------------
// 生成器
// ---------------------------------------------------------------------------

const RANGE_START_DATE = '2026-01-01';
const RANGE_START_S = toEpochMs(`${RANGE_START_DATE}T00:00:00+08:00`) / 1000;
const RANGE_DAYS = 2 * 365;

/** 到达时间：两年内秒级的任意时刻；晚上 20:00 后的整分钟；月末、年末、二月末的晚上（加上晚点就跨月跨年） */
const arriveAtArb: fc.Arbitrary<IsoStr> = fc.oneof(
  fc.integer({ min: 0, max: RANGE_DAYS * 86400 - 1 }).map((s) => fromEpochMs((RANGE_START_S + s) * 1000)),
  fc
    .record({ day: fc.integer({ min: 0, max: RANGE_DAYS - 1 }), minute: fc.integer({ min: 20 * 60, max: 24 * 60 - 1 }) })
    .map(({ day, minute }) => toIso(addDays(RANGE_START_DATE, day), fromMinutes(minute))),
  fc
    .record({
      date: fc.constantFrom('2026-01-31', '2026-02-28', '2026-10-28', '2026-12-31', '2027-02-28'),
      minute: fc.integer({ min: 14 * 60, max: 24 * 60 - 1 }),
    })
    .map(({ date, minute }) => toIso(date, fromMinutes(minute))),
);

/** 晚点分钟数：1～600，偏向 60 分钟上下（长短晚点的分界） */
const eventMinutesArb = fc.oneof(
  { arbitrary: fc.integer({ min: 1, max: MAX_DELAY_MIN }), weight: 3 },
  { arbitrary: fc.integer({ min: LONG_DELAY_MIN - 5, max: LONG_DELAY_MIN + 5 }), weight: 2 },
);
const delayMinArb = fc.oneof(fc.constant(0), eventMinutesArb);

type Op = { type: 'delay'; pick: number } | { type: 'act'; action: DelayAction };
const delayOpArb: fc.Arbitrary<Op> = fc.record({ type: fc.constant('delay' as const), pick: fc.nat() });
const actOpArb = (actions: readonly DelayAction[]): fc.Arbitrary<Op> =>
  fc.record({ type: fc.constant('act' as const), action: fc.constantFrom(...actions) });
const opsArb = (actions: readonly DelayAction[], maxLength: number) =>
  fc.array(fc.oneof({ arbitrary: delayOpArb, weight: 3 }, { arbitrary: actOpArb(actions), weight: 2 }), { maxLength });

/** 同一段的晚点分钟数从 1～4 个值里挑，序列中常有重复的分钟数（通知不重复叠加的路径） */
const minutesPoolArb = fc.uniqueArray(eventMinutesArb, { minLength: 1, maxLength: 4 });
const startArb = fc.constantFrom(BEFORE_DEPART, ON_TRAIN);

// ---------------------------------------------------------------------------
// 1. 新的预计到达时间
// ---------------------------------------------------------------------------

describe('Property 11: 新的预计到达时间 = 原到达时间 + 晚点分钟数', () => {
  it('delayedArrival 与原到达时间相差晚点分钟数，结果为 +08:00 的合法时间，跨天时日期正确', () => {
    fc.assert(
      fc.property(arriveAtArb, fc.integer({ min: 0, max: MAX_DELAY_MIN }), (arriveAt, delayMin) => {
        const at = delayedArrival(arriveAt, delayMin);
        expect(isValidIso(at)).toBe(true);
        expect(at.endsWith('+08:00')).toBe(true);
        expect(diffMinutes(at, arriveAt)).toBe(delayMin);
        // 当天零点起的分钟数（可带秒）加上晚点分钟数，满 1440 就是第二天
        const minuteOfDay = diffMinutes(arriveAt, toIso(dateOf(arriveAt), '00:00'));
        expect(dateOf(at)).toBe(addDays(dateOf(arriveAt), Math.floor((minuteOfDay + delayMin) / (24 * 60))));
      }),
      RUNS,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. 推后接站
// ---------------------------------------------------------------------------

describe('Property 11: 推后接站后，接站时间 = 原接站时间 + 晚点分钟数', () => {
  it('postponedMeetAt 按已推后的分钟数重算：连续多次推后，结果总是原接站时间 + 最后一次的晚点分钟数', () => {
    fc.assert(
      fc.property(arriveAtArb, fc.array(delayMinArb, { minLength: 1, maxLength: 8 }), (original, delays) => {
        let meetAt = original;
        let shifted = 0;
        for (const d of delays) {
          meetAt = postponedMeetAt(meetAt, shifted, d);
          shifted = d;
          expect(diffMinutes(meetAt, original)).toBe(d);
        }
      }),
      RUNS,
    );
  });

  it('演示状态上任意的晚点事件序列（穿插推后接站）后推后接站：接站时间后移最后一次的晚点分钟数，重复执行 changed 为 false', () => {
    fc.assert(
      fc.property(startArb, minutesPoolArb, delayOpArb, opsArb(['postponePickup'], 12), (start, pool, first, rest) => {
        const d = freshState(start);
        const leg = () => d.tripCard!.legs[0]!;
        const original = d.plan!.pickup!.meetAt;
        // 模型：接站已推后的分钟数
        let shift = 0;

        const postpone = (where: string) => {
          const r = act(d, 'postponePickup');
          const delayMin = leg().delayMin;
          expect(r.changed, `${where}：接站时间需要更新时才有变化`).toBe(shift !== delayMin);
          shift = delayMin;
          const meetAt = d.plan!.pickup!.meetAt;
          expect(diffMinutes(meetAt, original), `${where}：接站时间后移的分钟数`).toBe(delayMin);
          expect(r.pickup?.meetAt, where).toBe(meetAt);
          expect(leg().delayHandling!.pickupShiftMin, where).toBe(delayMin);
          if (r.changed) {
            // 长辈端：接站人会在新的时间等候
            expect(d.tripCard!.delayNotice, where).toMatchObject({ kind: 'pickup', meetAt, delayMin });
            expect(r.pickupMessage?.to, where).toBe(d.plan!.pickup!.name);
          }
          return r;
        };

        [first, ...rest].forEach((op, n) => {
          const where = `第 ${n + 1} 步 ${op.type}`;
          if (op.type === 'act') {
            postpone(where);
            return;
          }
          const minutes = pool[op.pick % pool.length]!;
          const meetBefore = d.plan!.pickup!.meetAt;
          delay(d, minutes);
          // 晚点分钟数是覆盖不是叠加；新的预计到达时间在两端一致
          expect(leg().delayMin, where).toBe(minutes);
          const impact = computeDelayImpact(d, leg());
          expect(diffMinutes(impact.arriveAt, leg().arriveAt), `${where}：看护面板的预计到达时间`).toBe(minutes);
          const notice = d.tripCard!.delayNotice!;
          expect(notice.delayMin, where).toBe(minutes);
          expect(diffMinutes(notice.arriveAt, leg().arriveAt), `${where}：长辈端的预计到达时间`).toBe(minutes);
          // 晚点事件本身不改接站时间，要子女确认
          expect(d.plan!.pickup!.meetAt, `${where}：未确认前接站时间不变`).toBe(meetBefore);
          expect(diffMinutes(meetBefore, original), where).toBe(shift);
          expect(impact.pickup?.needsUpdate, where).toBe(shift !== minutes);
        });

        const last = leg().delayMin;
        postpone('最后一次推后接站');
        expect(diffMinutes(d.plan!.pickup!.meetAt, original)).toBe(last);
        const before = structuredClone(d);
        expect(act(d, 'postponePickup').changed, '重复推后接站').toBe(false);
        expect(d, '重复推后接站不改状态').toEqual(before);
      }),
      RUNS,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. 改签方案和调整当天安排
// ---------------------------------------------------------------------------

describe('Property 11: 只有晚点不少于 60 分钟时才提供改签或调整当天安排', () => {
  it('delayActionsFor：改签、调整当天安排当且仅当晚点不少于 60 分钟且尚未确认；推后接站当且仅当接站需要更新', () => {
    fc.assert(
      fc.property(
        delayMinArb,
        fc.record(
          { pickupNeedsUpdate: fc.boolean(), rebooked: fc.boolean(), dayAdjusted: fc.boolean() },
          { requiredKeys: ['pickupNeedsUpdate'] },
        ),
        (delayMin, flags) => {
          const long = delayMin >= LONG_DELAY_MIN;
          expect(isLongDelay(delayMin)).toBe(long);
          const actions = delayActionsFor(delayMin, flags);
          expect(actions.includes('rebook')).toBe(long && !flags.rebooked);
          expect(actions.includes('adjustDay')).toBe(long && !flags.dayAdjusted);
          expect(actions.includes('postponePickup')).toBe(flags.pickupNeedsUpdate);
          expect(new Set(actions).size).toBe(actions.length);
        },
      ),
      RUNS,
    );
  });

  it('演示状态：晚点通知的操作随分钟数变化；晚点不到 60 分钟时确认改签或调整安排返回 409 且状态不变', () => {
    fc.assert(
      fc.property(startArb, minutesPoolArb, opsArb(DELAY_ACTIONS, 16), (start, pool, ops) => {
        const d = freshState(start);
        const leg = () => d.tripCard!.legs[0]!;
        const original = d.plan!.pickup!.meetAt;
        // 模型
        let delayMin = 0;
        let shift = 0;
        let rebooked = false;
        let dayAdjusted = false;

        ops.forEach((op, n) => {
          const where = `第 ${n + 1} 步 ${op.type === 'act' ? op.action : 'delay'}`;
          if (op.type === 'delay') {
            delayMin = pool[op.pick % pool.length]!;
            delay(d, delayMin);
          } else if (delayMin === 0 || (op.action !== 'postponePickup' && delayMin < LONG_DELAY_MIN)) {
            // 还没有晚点，或晚点不到 60 分钟时的改签和调整安排
            expectConflictUnchanged(d, op.action, where);
          } else {
            const before = structuredClone(d);
            const r = act(d, op.action);
            const expected = op.action === 'postponePickup' ? shift !== delayMin : op.action === 'rebook' ? !rebooked : !dayAdjusted;
            expect(r.changed, `${where}：changed`).toBe(expected);
            if (!r.changed) expect(d, `${where}：没有变化时状态不变`).toEqual(before);
            if (op.action === 'postponePickup') shift = delayMin;
            else if (op.action === 'rebook') rebooked = true;
            else dayAdjusted = true;
            if (op.action !== 'postponePickup') expect(r.plan, `${where}：确认的方案`).toBeTruthy();
          }

          // 每一步之后
          expect(diffMinutes(d.plan!.pickup!.meetAt, original), `${where}：接站时间`).toBe(shift);
          if (delayMin === 0) {
            expect(d.notifications.filter((x) => x.kind === DELAY_NOTIFICATION_KIND), where).toEqual([]);
            return;
          }
          const long = delayMin >= LONG_DELAY_MIN;
          const h = leg().delayHandling!;
          const impact = computeDelayImpact(d, leg());
          expect(impact.long, where).toBe(long);
          expect(impact.actions.includes('rebook'), `${where}：影响分析的改签`).toBe(long && !rebooked);
          expect(impact.actions.includes('adjustDay'), `${where}：影响分析的调整安排`).toBe(long && !dayAdjusted);

          // 当前这条晚点通知上的操作按钮
          const delayNotifications = d.notifications.filter((x) => x.kind === DELAY_NOTIFICATION_KIND);
          const current: Notification | undefined = delayNotifications.find((x) => x.id === h.notificationId);
          expect(current, `${where}：当前的晚点通知`).toBeDefined();
          const actions = current!.actions ?? [];
          expect(actions.includes('rebook'), `${where}：通知上的改签方案`).toBe(long && !rebooked);
          expect(actions.includes('adjustDay'), `${where}：通知上的调整当天安排`).toBe(long && !dayAdjusted);
          // 过时的晚点通知不再带操作按钮
          for (const x of delayNotifications) if (x.id !== h.notificationId) expect(x.actions, `${where}：过时的通知 ${x.id}`).toBeUndefined();
          // 还没确认时，方案只在晚点不少于 60 分钟时提供
          if (!rebooked) expect(h.rebookPlan !== undefined, `${where}：改签方案`).toBe(long);
          if (!dayAdjusted) expect(h.adjustDayPlan !== undefined, `${where}：调整当天安排的方案`).toBe(long);
        });
      }),
      RUNS,
    );
  });
});
