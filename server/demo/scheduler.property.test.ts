// Feature: xiaoxing-elder-travel, Property 8: 提醒最多触发一次
// For any 提醒集合和任意顺序的时钟推进与跳转，每条提醒最多展示一次；正常推进时按触发时间先后展示；
// 被向后跳转越过的提醒标记为跳过，之后也不再展示。
// Feature: xiaoxing-elder-travel, Property 9: 提醒在确认前一直显示
// For any 已展示的提醒，在长辈点击知道了之前，无论时钟如何推进、发生什么事件，它都保持显示状态。
// **Validates: Requirements 13.1, 13.2, 13.3, 14.5, 14.6, 17.2, 17.3, 26.11**
//
// 做法：随机生成一组提醒（触发时间在 2026-10-27～10-29，可能相同）和一串操作：
// tick（时间向前推进若干分钟）、向后跳转、往回跳转、长辈点“知道了”（把一条 shown 的提醒改为 acked）、
// 触发一个事件（applyEvent 作用在带行程卡的演示状态上）。用 now 记录真实的演示时间轴，
// 每一步记下操作前后的提醒快照，再按两条性质逐步检查。
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fromEpochMs, toEpochMs } from '../../shared/time';
import type { Reminder, ReminderKind } from '../../shared/types';
import { applyEvent, type DemoEvent } from './events';
import { applyReminderAdvance, type AdvanceResult } from './scheduler';
import { makeState, reminder } from './test-fixture';
import type { TimelineSource } from './timeline';

const RUNS = { numRuns: 100 };

const MINUTE_MS = 60 * 1000;
/** 提醒触发时间窗口：2026-10-27 00:00 起的 3 天 */
const WINDOW_START_MS = toEpochMs('2026-10-27T00:00:00+08:00');
const WINDOW_MINUTES = 3 * 24 * 60;

const KINDS: ReminderKind[] = ['eve', 'leave', 'medicine', 'stretch', 'arriving', 'dayLeave', 'meal', 'nap', 'backHotel'];

// ---------------------------------------------------------------------------
// 生成器
// ---------------------------------------------------------------------------

/** 初始状态以 scheduled 为主，也可能已经是 shown、acked、skipped */
const statusArb: fc.Arbitrary<Reminder['status']> = fc.oneof(
  { arbitrary: fc.constant<Reminder['status']>('scheduled'), weight: 6 },
  { arbitrary: fc.constantFrom<Reminder['status']>('shown', 'acked', 'skipped'), weight: 1 },
);

/** 提醒集合：先生成少量触发时间（整分钟），每条提醒从中挑一个，因此常有相同的触发时间 */
const remindersArb: fc.Arbitrary<Reminder[]> = fc
  .tuple(
    fc.array(fc.integer({ min: 0, max: WINDOW_MINUTES - 1 }), { minLength: 1, maxLength: 5 }),
    fc.array(fc.record({ kind: fc.constantFrom(...KINDS), pick: fc.nat(), status: statusArb }), { minLength: 1, maxLength: 10 }),
  )
  .map(([times, specs]) =>
    specs.map((s, i) => reminder(`r${i}`, s.kind, fromEpochMs(WINDOW_START_MS + times[s.pick % times.length]! * MINUTE_MS), s.status)),
  );

/** 起始演示时间：10-26 20:00（下单时）到 10-30 00:00 之间的整分钟 */
const startArb = fc.integer({ min: -4 * 60, max: WINDOW_MINUTES }).map((m) => WINDOW_START_MS + m * MINUTE_MS);

const legIndexArb = fc.constantFrom(0, 1);
const eventArb: fc.Arbitrary<DemoEvent> = fc.oneof(
  fc.record(
    { type: fc.constant('location' as const), legIndex: legIndexArb, step: fc.integer({ min: 0, max: 7 }) },
    { requiredKeys: ['type', 'step'] },
  ),
  fc.record(
    { type: fc.constant('delay' as const), legIndex: legIndexArb, minutes: fc.integer({ min: 1, max: 24 * 60 }) },
    { requiredKeys: ['type', 'minutes'] },
  ),
  fc.record({ type: fc.constant('arriving' as const), legIndex: legIndexArb }, { requiredKeys: ['type'] }),
  fc.constant<DemoEvent>({ type: 'met' }),
  fc.constant<DemoEvent>({ type: 'checkin' }),
  fc.record(
    { type: fc.constant('attraction' as const), attractionId: fc.constantFrom('bj-palace-museum', 'unknown-spot') },
    { requiredKeys: ['type'] },
  ),
  fc.constant<DemoEvent>({ type: 'hotel' }),
);

type Op =
  | { type: 'tick'; minutes: number }
  | { type: 'jumpForward'; minutes: number }
  | { type: 'jumpBack'; minutes: number }
  | { type: 'ack'; pick: number }
  | { type: 'event'; event: DemoEvent; source: TimelineSource };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  // tick 有短有长：同一分钟内再检查一次（0 分钟）、几分钟、半天
  {
    arbitrary: fc.record({
      type: fc.constant('tick' as const),
      minutes: fc.oneof(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 30, max: 12 * 60 })),
    }),
    weight: 4,
  },
  { arbitrary: fc.record({ type: fc.constant('jumpForward' as const), minutes: fc.integer({ min: 1, max: 2 * 24 * 60 }) }), weight: 2 },
  { arbitrary: fc.record({ type: fc.constant('jumpBack' as const), minutes: fc.integer({ min: 1, max: 2 * 24 * 60 }) }), weight: 2 },
  { arbitrary: fc.record({ type: fc.constant('ack' as const), pick: fc.nat() }), weight: 2 },
  {
    arbitrary: fc.record({ type: fc.constant('event' as const), event: eventArb, source: fc.constantFrom<TimelineSource>('demo', 'elder') }),
    weight: 3,
  },
);

const scenarioArb = fc.record({
  reminders: remindersArb,
  start: startArb,
  locationConsent: fc.option(fc.boolean(), { nil: undefined }),
  ops: fc.array(opArb, { minLength: 3, maxLength: 40, size: 'medium' }),
});
type Scenario = typeof scenarioArb extends fc.Arbitrary<infer T> ? T : never;

// ---------------------------------------------------------------------------
// 模拟：在带行程卡的演示状态上依次执行操作，记录每一步前后的提醒
// ---------------------------------------------------------------------------

interface Step {
  op: Op;
  prevNow: number;
  now: number;
  before: Reminder[];
  after: Reminder[];
  /** tick 和 jump 的返回值 */
  result?: AdvanceResult;
  /** ack 实际确认的提醒（没有 shown 的提醒时为 undefined） */
  acked?: string;
}

const snapshot = (list: readonly Reminder[]): Reminder[] => list.map((r) => ({ ...r }));
const triggerMs = (r: Pick<Reminder, 'triggerAt'>): number => toEpochMs(r.triggerAt);

function simulate(s: Scenario): Step[] {
  const draft = makeState({
    reminders: snapshot(s.reminders),
    ...(s.locationConsent !== undefined ? { locationConsent: s.locationConsent } : {}),
  });
  let now = s.start;
  const steps: Step[] = [];
  for (const op of s.ops) {
    const card = draft.tripCard!;
    const before = snapshot(card.reminders);
    const prevNow = now;
    let result: AdvanceResult | undefined;
    let acked: string | undefined;
    switch (op.type) {
      case 'tick':
        now = prevNow + op.minutes * MINUTE_MS;
        result = applyReminderAdvance(draft, prevNow, now, 'tick');
        break;
      case 'jumpForward':
        now = prevNow + op.minutes * MINUTE_MS;
        result = applyReminderAdvance(draft, prevNow, now, 'jump');
        break;
      case 'jumpBack':
        now = prevNow - op.minutes * MINUTE_MS;
        result = applyReminderAdvance(draft, prevNow, now, 'jump');
        break;
      case 'ack': {
        // 模拟长辈点“知道了”：在当前显示的提醒中挑一条改为 acked
        const shown = card.reminders.filter((r) => r.status === 'shown');
        if (shown.length > 0) {
          acked = shown[op.pick % shown.length]!.id;
          card.reminders = card.reminders.map((r) => (r.id === acked ? { ...r, status: 'acked' as const } : r));
        }
        break;
      }
      case 'event':
        // 演示时钟对齐到模型的时间轴，事件的时间线时间即为 now
        draft.clock = { baseDemo: fromEpochMs(now), baseReal: 0, speed: 1 };
        applyEvent(draft, op.event, op.source, { realNowMs: 0 });
        break;
    }
    steps.push({ op, prevNow, now, before, after: snapshot(draft.tripCard!.reminders), result, acked });
  }
  return steps;
}

const ids = (list: readonly Pick<Reminder, 'id'>[]): string[] => list.map((r) => r.id).sort();

// ---------------------------------------------------------------------------
// Property 8
// ---------------------------------------------------------------------------

describe('Property 8: 提醒最多触发一次', () => {
  it('每条提醒最多 shown 一次；tick 按触发时间先后展示、到点的不遗漏；向后跳转越过的标为 skipped 且之后不再展示', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const steps = simulate(scenario);
        // 每条提醒展示的次数（初始就是 shown 的算已展示过一次）
        const shownCount = new Map(scenario.reminders.map((r) => [r.id, r.status === 'shown' ? 1 : 0]));
        const skippedByJump = new Set<string>();
        // 整个序列中新展示的提醒的触发时间，按展示先后
        const shownTimeline: number[] = [];

        steps.forEach((s, n) => {
          const where = `第 ${n + 1} 步 ${s.op.type}`;
          const beforeById = new Map(s.before.map((r) => [r.id, r]));
          const changed = s.after.filter((r) => r.status !== beforeById.get(r.id)!.status);
          const newlyShown = changed.filter((r) => r.status === 'shown');
          for (const r of newlyShown) shownCount.set(r.id, shownCount.get(r.id)! + 1);

          // 每条提醒最多展示一次
          for (const [id, count] of shownCount) expect(count, `${where}：${id} 的展示次数`).toBeLessThanOrEqual(1);
          // 被向后跳转越过的提醒保持 skipped，之后不会展示
          for (const r of s.after) if (skippedByJump.has(r.id)) expect(r.status, `${where}：${r.id} 已被跳过`).toBe('skipped');

          switch (s.op.type) {
            case 'tick': {
              const result = s.result!;
              // 只有 scheduled → shown 的变化，返回的 shown 与实际变化一致
              for (const r of changed) {
                expect(beforeById.get(r.id)!.status, `${where}：${r.id} 原状态`).toBe('scheduled');
                expect(r.status, `${where}：${r.id} 新状态`).toBe('shown');
              }
              expect(ids(result.shown), where).toEqual(ids(newlyShown));
              expect(result.skipped, where).toEqual([]);
              // 同一次 tick 新展示的提醒按触发时间非降序，且都已到点
              const times = result.shown.map(triggerMs);
              for (let i = 1; i < times.length; i++) expect(times[i]!, `${where}：展示顺序`).toBeGreaterThanOrEqual(times[i - 1]!);
              for (const t of times) expect(t, `${where}：未到点就展示`).toBeLessThanOrEqual(s.now);
              shownTimeline.push(...times);
              // tick 之后不存在已到点仍为 scheduled 的提醒
              const overdue = s.after.filter((r) => r.status === 'scheduled' && triggerMs(r) <= s.now);
              expect(ids(overdue), `${where}：已到点仍未展示`).toEqual([]);
              break;
            }
            case 'jumpForward': {
              // 触发时间落在 (prevNow, now] 的 scheduled 提醒标为 skipped，其他不变，不会弹出提醒
              const crossed = s.before.filter((r) => r.status === 'scheduled' && triggerMs(r) > s.prevNow && triggerMs(r) <= s.now);
              expect(newlyShown, where).toEqual([]);
              expect(ids(changed), `${where}：状态变化的提醒`).toEqual(ids(crossed));
              for (const r of changed) expect(r.status, `${where}：${r.id}`).toBe('skipped');
              expect(ids(s.result!.skipped), where).toEqual(ids(crossed));
              for (const r of crossed) skippedByJump.add(r.id);
              break;
            }
            case 'jumpBack':
              // 往回跳转不改变任何提醒
              expect(s.after, where).toEqual(s.before);
              expect(s.result!.changed, where).toBe(false);
              break;
            case 'ack':
              // 只有被确认的那条从 shown 变为 acked
              expect(ids(changed), where).toEqual(s.acked ? [s.acked] : []);
              break;
            case 'event':
              // 事件不改变提醒状态
              expect(s.after, where).toEqual(s.before);
              break;
          }
        });

        // 整个序列中，提醒按触发时间先后展示（后一次 tick 展示的不早于前一次展示的）
        for (let i = 1; i < shownTimeline.length; i++) {
          expect(shownTimeline[i]!, '跨 tick 的展示顺序').toBeGreaterThanOrEqual(shownTimeline[i - 1]!);
        }
      }),
      RUNS,
    );
  });
});

// ---------------------------------------------------------------------------
// Property 9
// ---------------------------------------------------------------------------

describe('Property 9: 提醒在确认前一直显示', () => {
  it('提醒变成 shown 后，直到长辈点击“知道了”之前，任何 tick、跳转和事件之后都保持 shown', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const steps = simulate(scenario);
        // 正在显示、还没确认的提醒（初始就是 shown 的也算）
        const pending = new Set(scenario.reminders.filter((r) => r.status === 'shown').map((r) => r.id));

        steps.forEach((s, n) => {
          const where = `第 ${n + 1} 步 ${s.op.type}`;
          const after = new Map(s.after.map((r) => [r.id, r]));
          for (const id of pending) {
            if (s.acked === id) continue;
            expect(after.get(id)?.status, `${where}：${id} 未确认前应保持显示`).toBe('shown');
          }
          if (s.acked) {
            expect(pending.has(s.acked), `${where}：确认的提醒应是正在显示的`).toBe(true);
            expect(after.get(s.acked)?.status, where).toBe('acked');
            pending.delete(s.acked);
          }
          for (const r of s.after) if (r.status === 'shown') pending.add(r.id);
        });
      }),
      RUNS,
    );
  });
});
