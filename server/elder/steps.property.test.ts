// Feature: xiaoxing-elder-travel, Property 10: 陪行步骤推进
// For any 由位置事件、手动确认和位置共享选择组成的序列，当前步骤编号只增不减，且不超过该交通方式的步骤数；
// 未同意共享位置时，位置事件不改变步骤，只有手动确认能推进。
// **Validates: Requirements 10.7, 14.1, 14.3, 14.4**
//
// 做法：在 test-fixture 的行程卡上（两段，每段随机为高铁 6 步或飞机 6 步，初始步骤随机），
// 演示时钟暂停在去程日、返程日或游玩日，随机生成一串操作并依次执行：
// - 位置事件 location（legIndex 可省略或越界，step 可能回退、等于当前或超过步骤数），走 applyEvent；
// - 长辈操作 step（legIndex 可省略或越界）、arrived（我到了）、consent（同意 / 不同意共享位置），走 applyElderAction。
// 每个操作都在 structuredClone 出来的副本上执行（与 store.update 相同）：抛出 HttpError 视为被拒绝，状态保持原样。
// 每一步对比操作前后各段的 current，检查 Property 10。
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DemoState, LegGuide, Mode } from '../../shared/types';
import { applyEvent, currentLegIndex, type DemoEvent } from '../demo/events';
import { legGuide, makeState } from '../demo/test-fixture';
import { HttpError } from '../http/router';
import { applyElderAction, type ElderAction } from './actions';
import { registerElderEventHandlers } from './progress';

const RUNS = { numRuns: 100 };

const RAIL_TITLES = ['出门', '进站', '检票', '上车', '到站', '出站'];
const FLIGHT_TITLES = ['出门', '值机托运', '安检', '登机', '落地', '取行李出站'];
const STEP_COUNT = 6;
const LEG_COUNT = 2;

/** 演示时钟暂停的时刻：去程日（现在卡片为第 0 段）、返程日（第 1 段）、游玩日（没有陪行步骤） */
const DAYS = {
  outbound: { at: '2026-10-28T09:00:00+08:00', travelLeg: 0 },
  return: { at: '2026-11-01T09:00:00+08:00', travelLeg: 1 },
  tour: { at: '2026-10-29T10:00:00+08:00', travelLeg: undefined },
} as const;
type DayKey = keyof typeof DAYS;

// ---------------------------------------------------------------------------
// 生成器
// ---------------------------------------------------------------------------

const legSpecArb = fc.record({
  mode: fc.constantFrom<Mode>('train', 'flight'),
  current: fc.integer({ min: 0, max: STEP_COUNT }),
});

/** legIndex：0、1 为有效段，2、3 越界 */
const legIndexArb = fc.integer({ min: 0, max: LEG_COUNT + 1 });

type Op = { kind: 'event'; event: DemoEvent } | { kind: 'elder'; action: ElderAction };

const locationArb: fc.Arbitrary<Op> = fc
  .record(
    { type: fc.constant('location' as const), legIndex: legIndexArb, step: fc.integer({ min: 0, max: STEP_COUNT + 3 }) },
    { requiredKeys: ['type', 'step'] },
  )
  .map((event) => ({ kind: 'event' as const, event }));

const stepArb: fc.Arbitrary<Op> = fc
  .record({ action: fc.constant('step' as const), legIndex: legIndexArb }, { requiredKeys: ['action'] })
  .map((action) => ({ kind: 'elder' as const, action }));

const consentArb: fc.Arbitrary<Op> = fc
  .boolean()
  .map((agree) => ({ kind: 'elder' as const, action: { action: 'consent' as const, agree } }));

const arrivedArb: fc.Arbitrary<Op> = fc.constant<Op>({ kind: 'elder', action: { action: 'arrived' } });

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: locationArb, weight: 5 },
  { arbitrary: stepArb, weight: 2 },
  { arbitrary: arrivedArb, weight: 2 },
  { arbitrary: consentArb, weight: 1 },
);

const scenarioArb = fc.record({
  legs: fc.tuple(legSpecArb, legSpecArb),
  day: fc.constantFrom<DayKey>('outbound', 'return', 'tour'),
  opened: fc.boolean(),
  locationConsent: fc.option(fc.boolean(), { nil: undefined }),
  ops: fc.array(opArb, { minLength: 1, maxLength: 30 }),
});
type Scenario = typeof scenarioArb extends fc.Arbitrary<infer T> ? T : never;

// ---------------------------------------------------------------------------
// 模拟
// ---------------------------------------------------------------------------

function legOf(legId: string, mode: Mode, current: number): LegGuide {
  const base = legGuide(legId, current);
  const titles = mode === 'flight' ? FLIGHT_TITLES : RAIL_TITLES;
  return {
    ...base,
    mode,
    ...(mode === 'flight' ? { productId: legId.includes('back') ? 'CZ3106' : 'CZ3105' } : {}),
    steps: titles.map((title, i) => ({ key: `s${i}`, title, mandarin: `${title}普通话`, dialect: `${title}粤语` })),
  };
}

function initialState(s: Scenario): DemoState {
  const state = makeState({
    legs: [legOf('leg-out', s.legs[0].mode, s.legs[0].current), legOf('leg-back', s.legs[1].mode, s.legs[1].current)],
    opened: s.opened,
    ...(s.locationConsent !== undefined ? { locationConsent: s.locationConsent } : {}),
  });
  state.clock = { baseDemo: DAYS[s.day].at, baseReal: 0, speed: 0 };
  return state;
}

interface Applied {
  state: DemoState;
  rejected: boolean;
}

/** 在副本上执行一个操作；抛出 HttpError 时视为被拒绝，返回原状态 */
function apply(state: DemoState, op: Op): Applied {
  const draft = structuredClone(state);
  try {
    if (op.kind === 'event') applyEvent(draft, op.event, 'demo', { realNowMs: 0 });
    else applyElderAction(draft, op.action, { realNowMs: 0 });
    return { state: draft, rejected: false };
  } catch (err) {
    if (err instanceof HttpError) return { state, rejected: true };
    throw err;
  }
}

const currents = (s: DemoState): number[] => s.tripCard!.legs.map((l) => l.current);
const stepCounts = (s: DemoState): number[] => s.tripCard!.legs.map((l) => l.steps.length);
const describeOp = (op: Op): string => JSON.stringify(op.kind === 'event' ? op.event : op.action);

beforeAll(() => {
  registerElderEventHandlers();
});

// ---------------------------------------------------------------------------
// Property 10
// ---------------------------------------------------------------------------

describe('Property 10: 陪行步骤推进', () => {
  it('步骤只增不减、不超过步骤数；未同意共享时位置事件不改变步骤，只有手动确认能推进', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        let state = initialState(scenario);
        const totals = stepCounts(state);
        // 高铁、飞机都是 6 步（需求 14.1）
        expect(totals).toEqual([STEP_COUNT, STEP_COUNT]);
        const travelLeg = DAYS[scenario.day].travelLeg;

        scenario.ops.forEach((op, n) => {
          const where = `第 ${n + 1} 步 ${describeOp(op)}`;
          const before = currents(state);
          const consented = state.tripCard!.locationConsent === true;
          const defaultLeg = currentLegIndex(state.tripCard!);
          const r = apply(state, op);
          state = r.state;
          const after = currents(state);

          // 只增不减，且在 [0, 步骤数] 之内
          after.forEach((c, i) => {
            expect(c, `${where}：第 ${i} 段回退`).toBeGreaterThanOrEqual(before[i]!);
            expect(c, `${where}：第 ${i} 段超出步骤数`).toBeLessThanOrEqual(totals[i]!);
            expect(c, `${where}：第 ${i} 段小于 0`).toBeGreaterThanOrEqual(0);
          });
          const changed = after.map((c, i) => c - before[i]!).filter((d) => d !== 0);

          if (op.kind === 'event') {
            const { legIndex, step } = op.event as Extract<DemoEvent, { type: 'location' }>;
            // 只有 legIndex 越界的位置事件被拒绝
            expect(r.rejected, `${where}：是否被拒绝`).toBe(legIndex !== undefined && legIndex >= LEG_COUNT);
            if (!consented) {
              // 未同意共享位置：位置事件不改变步骤
              expect(after, `${where}：未同意共享时不应推进`).toEqual(before);
            } else if (!r.rejected) {
              // 同意共享位置：作用段前进到 min(step, 步骤数)，回退或原地的位置不改变步骤，其他段不变
              const target = legIndex ?? defaultLeg;
              const expected = [...before];
              expected[target] = Math.max(before[target]!, Math.min(step, totals[target]!));
              expect(after, `${where}：按位置推进`).toEqual(expected);
            }
            return;
          }

          switch (op.action.action) {
            case 'consent':
              // 选择是否共享位置不改变步骤
              expect(after, `${where}：共享选择不应改变步骤`).toEqual(before);
              expect(r.state.tripCard!.locationConsent, where).toBe(op.action.agree);
              break;
            case 'step': {
              // 手动确认：最多一段前进一步（无论是否同意共享）
              const { legIndex } = op.action;
              expect(r.rejected, `${where}：是否被拒绝`).toBe(legIndex !== undefined && legIndex >= LEG_COUNT);
              expect(changed.every((d) => d === 1) && changed.length <= 1, `${where}：手动确认最多前进一步`).toBe(true);
              // 默认段：乘车日当天那段还没走完时为当天那段（现在卡片），否则为第一段还没走完的
              const onTravelCard = travelLeg !== undefined && before[travelLeg]! < totals[travelLeg]!;
              const target = legIndex ?? (onTravelCard ? travelLeg : defaultLeg);
              if (!r.rejected) {
                const expected = [...before];
                expected[target] = Math.min(before[target]! + 1, totals[target]!);
                expect(after, `${where}：手动推进一步`).toEqual(expected);
              }
              break;
            }
            case 'arrived': {
              if (travelLeg !== undefined && before[travelLeg]! < totals[travelLeg]!) {
                // 乘车日、当天那段还没走完：“我到了”推进这一段一步
                const expected = [...before];
                expected[travelLeg] = before[travelLeg]! + 1;
                expect(r.rejected, where).toBe(false);
                expect(after, `${where}：我到了推进一步`).toEqual(expected);
              } else {
                // 当天那段已走完（现在卡片为接站或回家，返回 409）或游玩日（确认当天安排）：不改变陪行步骤
                expect(after, `${where}：不应改变陪行步骤`).toEqual(before);
              }
              break;
            }
            default:
              throw new Error(`未预期的操作：${where}`);
          }
        });
      }),
      RUNS,
    );
  });
});
