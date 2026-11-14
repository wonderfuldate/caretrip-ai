// Feature: xiaoxing-elder-travel, Property 5: 关怀追问过滤
// For any 模型给出的追问列表和已答、已跳过记录，过滤后的追问不超过 3 个，全部属于 13 个关怀维度，
// 不包含已答或已跳过的维度；方案不含住宿或游玩时，不包含住宿和游玩强度维度。
// **Validates: Requirements 4.1, 4.2, 4.5, 4.8**
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CARE_DIMENSIONS, type CareDimension, type CareQuestion, type Plan } from '../../shared/types';
import { careKey, filterCareQuestions, MAX_CARE_QUESTIONS, toPendingQuestions, type CareFilterContext } from './care';
import type { CareQuestionDraft } from './submit-plan';

const RUNS = { numRuns: 100 };

const ELDERS = [{ id: 'mom' }, { id: 'dad' }];
const DIMENSION_SET: ReadonlySet<string> = new Set(CARE_DIMENSIONS);

// ---------------------------------------------------------------------------
// 生成器
// ---------------------------------------------------------------------------

const validDimArb = fc.constantFrom(...CARE_DIMENSIONS);
/** 不在 13 个维度内的写法：大小写不同、空字符串、编造的维度 */
const invalidDimArb = fc.constantFrom('zodiac', 'Mobility', 'budget', '', 'all', 'lodging ');
/** 模型给出的维度：多数合法，少数不合法 */
const dimArb = fc.oneof({ arbitrary: validDimArb, weight: 6 }, { arbitrary: invalidDimArb, weight: 1 }) as fc.Arbitrary<CareDimension>;

/** 问某位长辈或全体（null、不填） */
const elderIdArb = fc.constantFrom<string | null | undefined>('mom', 'dad', null, undefined);

/** 问题文字：多数正常，少数为空白（含全角空格） */
const textArb = fc.oneof(
  { arbitrary: fc.constantFrom('膝盖怎么样？', '平时吃什么药？', '午睡吗？'), weight: 6 },
  { arbitrary: fc.constantFrom('', ' ', '\u3000', '\n\t'), weight: 1 },
  { arbitrary: fc.string({ maxLength: 6 }), weight: 1 },
);

interface TestQuestion {
  seq: number;
  elderId?: string | null;
  dimension: CareDimension;
  text: string;
  options: string[];
}

/** 模型给出的追问列表（可能重复、可能不合法）；seq 记录在输入中的位置 */
const questionsArb: fc.Arbitrary<TestQuestion[]> = fc
  .array(fc.record({ elderId: elderIdArb, dimension: dimArb, text: textArb }), { maxLength: 10 })
  .map((qs) => qs.map((q, seq) => ({ seq, ...q, options: [] })));

/** 已答、已跳过记录的键：mom/dad/all 加维度，偶尔有不合法的维度 */
const askedKeyArb = fc
  .tuple(fc.constantFrom('mom', 'dad', 'all'), fc.oneof({ arbitrary: validDimArb, weight: 6 }, { arbitrary: invalidDimArb, weight: 1 }))
  .map(([e, d]) => `${e}:${d}`);
const careAskedArb: fc.Arbitrary<CareFilterContext['careAsked']> = fc.record({
  answered: fc.array(askedKeyArb, { maxLength: 8 }),
  skipped: fc.array(askedKeyArb, { maxLength: 8 }),
});

/** 一个时间段：有时带景点，有时不带（不带时没有 attractionId 键） */
const slotArb = fc.record(
  {
    start: fc.constantFrom('09:00', '12:00', '14:30'),
    kind: fc.constantFrom('attraction', 'meal', 'rest', 'medicine', 'transit', 'hotel', 'free'),
    text: fc.constant(''),
    attractionId: fc.constantFrom('a1', 'a2'),
  },
  { requiredKeys: ['start', 'kind', 'text'] },
);
const dayArb = fc.record({
  date: fc.constantFrom('2026-10-29', '2026-10-30'),
  title: fc.constant(''),
  slots: fc.array(slotArb, { maxLength: 4 }),
});
/** 只含过滤需要的字段的方案：有或没有酒店，0～3 天 */
const planObjArb: fc.Arbitrary<Plan> = fc
  .record(
    { hotel: fc.constant({ hotelId: 'h1', roomTypeId: 'r1' }), days: fc.array(dayArb, { maxLength: 3 }) },
    { requiredKeys: ['days'] },
  )
  .map((p) => p as unknown as Plan);
/** 还没有方案（null、undefined）或者有方案 */
const planArb: fc.Arbitrary<Plan | null | undefined> = fc.oneof(
  { arbitrary: fc.constantFrom(null, undefined), weight: 1 },
  { arbitrary: planObjArb, weight: 4 },
);

/** 还没回答的追问：0～4 个（超过 3 个时不能再加新的） */
const pendingArb: fc.Arbitrary<Pick<CareQuestion, 'elderId' | 'dimension'>[]> = fc.array(
  fc.record({ elderId: fc.constantFrom('mom', 'dad'), dimension: validDimArb }, { requiredKeys: ['dimension'] }),
  { maxLength: 4 },
);

const ctxArb: fc.Arbitrary<CareFilterContext> = fc.record(
  { careAsked: careAskedArb, plan: planArb, pending: pendingArb },
  { requiredKeys: ['careAsked', 'plan'] },
);

// ---------------------------------------------------------------------------
// 判断条件（与源码语义一致）
// ---------------------------------------------------------------------------

const hasHotel = (plan: Plan | null | undefined) => plan?.hotel !== undefined;
const hasAttraction = (plan: Plan | null | undefined) =>
  plan?.days.some((d) => d.slots.some((s) => s.attractionId !== undefined)) ?? false;

function askedSet(ctx: CareFilterContext): Set<string> {
  return new Set([...ctx.careAsked.answered, ...ctx.careAsked.skipped]);
}

/** 这个追问是否被已答或已跳过的记录覆盖（问某位长辈时，all:维度 也算） */
function isAsked(q: { elderId?: string | null; dimension: CareDimension }, asked: Set<string>): boolean {
  return asked.has(careKey(q.elderId, q.dimension)) || (q.elderId != null && asked.has(careKey(null, q.dimension)));
}

/** 不看去重和数量上限时，这个追问本身能否保留 */
function isEligible(q: TestQuestion, ctx: CareFilterContext): boolean {
  if (!DIMENSION_SET.has(q.dimension)) return false;
  if (q.text.trim() === '') return false;
  if (q.dimension === 'lodging' && !hasHotel(ctx.plan)) return false;
  if (q.dimension === 'intensity' && !hasAttraction(ctx.plan)) return false;
  return !isAsked(q, askedSet(ctx));
}

// ---------------------------------------------------------------------------
// 属性
// ---------------------------------------------------------------------------

describe('Property 5: 关怀追问过滤', () => {
  it('数量：不超过 3 个；连同还没回答的追问不超过 3 个', () => {
    fc.assert(
      fc.property(questionsArb, ctxArb, (questions, ctx) => {
        const out = filterCareQuestions(questions, ctx);
        const pendingCount = ctx.pending?.length ?? 0;
        expect(MAX_CARE_QUESTIONS).toBe(3);
        expect(out.length).toBeLessThanOrEqual(MAX_CARE_QUESTIONS);
        expect(out.length).toBeLessThanOrEqual(Math.max(0, MAX_CARE_QUESTIONS - pendingCount));
        if (pendingCount <= MAX_CARE_QUESTIONS) expect(out.length + pendingCount).toBeLessThanOrEqual(MAX_CARE_QUESTIONS);
      }),
      RUNS,
    );
  });

  it('内容：维度都合法、文字不为空，不含已答或已跳过的，无酒店不问住宿、无景点不问游玩强度', () => {
    fc.assert(
      fc.property(questionsArb, ctxArb, (questions, ctx) => {
        const out = filterCareQuestions(questions, ctx);
        const asked = askedSet(ctx);
        for (const q of out) {
          expect(DIMENSION_SET.has(q.dimension)).toBe(true);
          expect(q.text.trim()).not.toBe('');
          expect(asked.has(careKey(q.elderId, q.dimension))).toBe(false);
          if (q.elderId != null) expect(asked.has(careKey(null, q.dimension))).toBe(false);
          if (!hasHotel(ctx.plan)) expect(q.dimension).not.toBe('lodging');
          if (!hasAttraction(ctx.plan)) expect(q.dimension).not.toBe('intensity');
        }
      }),
      RUNS,
    );
  });

  it('去重和顺序：同一长辈同一维度不重复，也不与还没回答的追问重复；结果是输入的子序列', () => {
    fc.assert(
      fc.property(questionsArb, ctxArb, (questions, ctx) => {
        const out = filterCareQuestions(questions, ctx);
        const keys = out.map((q) => careKey(q.elderId, q.dimension));
        expect(new Set(keys).size).toBe(keys.length);
        const pendingKeys = new Set((ctx.pending ?? []).map((p) => careKey(p.elderId, p.dimension)));
        for (const k of keys) expect(pendingKeys.has(k)).toBe(false);
        // 保留的是输入中的原对象，位置严格递增
        let last = -1;
        for (const q of out) {
          expect(questions[q.seq]).toBe(q);
          expect(q.seq).toBeGreaterThan(last);
          last = q.seq;
        }
      }),
      RUNS,
    );
  });

  it('不多删：被去掉的追问要么不合规、要么重复，要么已到数量上限', () => {
    fc.assert(
      fc.property(questionsArb, ctxArb, (questions, ctx) => {
        const out = filterCareQuestions(questions, ctx);
        const limit = Math.max(0, MAX_CARE_QUESTIONS - (ctx.pending?.length ?? 0));
        const keptSeq = new Set(out.map((q) => q.seq));
        const lastKept = out.length > 0 ? out[out.length - 1]!.seq : -1;
        const pendingKeys = new Set((ctx.pending ?? []).map((p) => careKey(p.elderId, p.dimension)));
        for (const q of questions) {
          if (keptSeq.has(q.seq)) continue;
          const key = careKey(q.elderId, q.dimension);
          const duplicate = pendingKeys.has(key) || out.some((k) => k.seq < q.seq && careKey(k.elderId, k.dimension) === key);
          const full = out.length === limit && q.seq > lastKept;
          expect(!isEligible(q, ctx) || duplicate || full).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it('多轮：保留上一轮还没回答的追问，再加本轮新的，合起来不超过 3 个、不重复，且都符合过滤规则', () => {
    // 与 loop.ts 的用法一致：先过滤上一轮的待答追问，再把本轮草稿转成待答追问并带上 pending 过滤
    const draftsArb: fc.Arbitrary<CareQuestionDraft[]> = fc.array(
      fc.record({ elderId: fc.constantFrom<string | null>('mom', 'dad', 'grandma', null), dimension: validDimArb, text: textArb }),
      { maxLength: 8 },
    ).map((ds) => ds.map((d) => ({ ...d, options: [] })));
    fc.assert(
      fc.property(draftsArb, draftsArb, careAskedArb, planArb, (prevDrafts, drafts, careAsked, plan) => {
        let n = 0;
        const newId = () => `q${++n}`;
        // 上一轮留下的待答追问（未经过滤，可能已被回答或已超过 3 个）
        const prevPending = toPendingQuestions(prevDrafts, ELDERS, newId);
        const kept = filterCareQuestions(prevPending, { careAsked, plan });
        const fresh = filterCareQuestions(toPendingQuestions(drafts, ELDERS, newId), { careAsked, plan, pending: kept });
        const all = [...kept, ...fresh];

        expect(all.length).toBeLessThanOrEqual(MAX_CARE_QUESTIONS);
        const keys = all.map((q) => careKey(q.elderId, q.dimension));
        expect(new Set(keys).size).toBe(keys.length);
        const asked = new Set([...careAsked.answered, ...careAsked.skipped]);
        for (const q of all) {
          expect(DIMENSION_SET.has(q.dimension)).toBe(true);
          expect(q.text).not.toBe('');
          expect(q.elderId === undefined || q.elderId === 'mom' || q.elderId === 'dad').toBe(true);
          expect(isAsked(q, asked)).toBe(false);
          if (!hasHotel(plan)) expect(q.dimension).not.toBe('lodging');
          if (!hasAttraction(plan)) expect(q.dimension).not.toBe('intensity');
        }
      }),
      RUNS,
    );
  });
});
