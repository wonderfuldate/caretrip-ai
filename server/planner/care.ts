// 关怀追问过滤和画像更新（需求 4、7；design.md 组件 7 的 CareQuestionFilter，Property 5）。都是纯函数。
import { CARE_DIMENSIONS, type CareDimension, type CareQuestion, type Elder, type Plan, type ProfileItem } from '../../shared/types';
import type { CareQuestionDraft, ProfileUpdateDraft } from './submit-plan';

/** 每轮最多保留的追问数（需求 4.2） */
export const MAX_CARE_QUESTIONS = 3;

/** 问全体长辈时记录键中的 elderId */
export const ALL_ELDERS = 'all';

/** 追问记录的键：elderId:dimension，elderId 为空时用 all */
export function careKey(elderId: string | null | undefined, dimension: CareDimension): string {
  return `${elderId ?? ALL_ELDERS}:${dimension}`;
}

const DIMENSION_SET: ReadonlySet<string> = new Set(CARE_DIMENSIONS);

/** 方案不含酒店或没有景点时不问的维度（需求 4.8） */
function excludedDimensions(plan: Plan | null | undefined): Set<CareDimension> {
  const out = new Set<CareDimension>();
  const hasHotel = plan?.hotel !== undefined;
  const hasAttraction = plan?.days.some((d) => d.slots.some((s) => s.attractionId !== undefined)) ?? false;
  if (!hasHotel) out.add('lodging');
  if (!hasAttraction) out.add('intensity');
  return out;
}

export interface CareFilterContext {
  /** 已回答和已跳过的键（elderId:dimension） */
  careAsked: { answered: readonly string[]; skipped: readonly string[] };
  /** 当前方案（还没有方案时为 null 或 undefined：此时不问住宿和游玩强度） */
  plan: Plan | null | undefined;
  /** 还没回答的追问：与它们重复的去掉，并且总数（含它们）不超过 3 个 */
  pending?: readonly Pick<CareQuestion, 'elderId' | 'dimension'>[];
}

/**
 * 过滤模型给出的关怀追问（Property 5）：
 * - 只保留 13 个关怀维度内、问题文字不为空的；
 * - 去掉已回答或已跳过的（键 elderId:dimension；问某位长辈时，all:dimension 已答或已跳过也算）；
 * - 方案不含酒店时去掉住宿，没有景点时去掉游玩强度；
 * - 同一维度同一长辈只保留第一个，也不与还没回答的追问重复；
 * - 保持模型给出的顺序（按影响大小），连同还没回答的追问最多 3 个。
 */
export function filterCareQuestions<Q extends { elderId?: string | null; dimension: CareDimension; text: string }>(
  questions: readonly Q[],
  ctx: CareFilterContext,
): Q[] {
  const asked = new Set([...ctx.careAsked.answered, ...ctx.careAsked.skipped]);
  const excluded = excludedDimensions(ctx.plan);
  const seen = new Set<string>((ctx.pending ?? []).map((q) => careKey(q.elderId, q.dimension)));
  const limit = Math.max(0, MAX_CARE_QUESTIONS - (ctx.pending?.length ?? 0));
  const out: Q[] = [];
  for (const q of questions) {
    if (out.length >= limit) break;
    if (!DIMENSION_SET.has(q.dimension)) continue;
    if (typeof q.text !== 'string' || q.text.trim() === '') continue;
    if (excluded.has(q.dimension)) continue;
    const key = careKey(q.elderId, q.dimension);
    if (asked.has(key)) continue;
    if (q.elderId != null && asked.has(careKey(null, q.dimension))) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
  }
  return out;
}

/** 规范化模型给出的长辈编号：不认识的编号在只有一位长辈时归到这位，否则视为全体（null） */
export function normalizeElderId(elderId: string | null | undefined, elders: readonly Pick<Elder, 'id'>[]): string | null {
  if (elderId != null && elders.some((e) => e.id === elderId)) return elderId;
  if (elders.length === 1) return elders[0]!.id;
  return null;
}

/** 把模型给出的追问变成待回答的追问（生成编号，快捷选项去空去重，最多 4 个） */
export function toPendingQuestions(
  drafts: readonly CareQuestionDraft[],
  elders: readonly Pick<Elder, 'id'>[],
  newId: () => string,
): CareQuestion[] {
  return drafts.map((q) => {
    const elderId = normalizeElderId(q.elderId, elders);
    const options = [...new Set(q.options.map((o) => o.trim()).filter((o) => o !== ''))].slice(0, 4);
    return { id: newId(), ...(elderId !== null ? { elderId } : {}), dimension: q.dimension, text: q.text.trim(), options };
  });
}

/**
 * 把 submit_plan 的 profileUpdates 应用到画像，返回新的画像列表（不修改输入）：
 * - add：生成新编号；elderId 为空时（如“两人都要午睡”）给每位长辈各加一条；同一长辈同一维度已有相同文字时跳过；
 * - update：按编号修改文字和维度，来源改为本轮的来源；找不到就忽略；
 * - remove：按编号删除；找不到就忽略。
 */
export function applyProfileUpdates(
  profile: readonly ProfileItem[],
  updates: readonly ProfileUpdateDraft[],
  options: { elders: readonly Pick<Elder, 'id'>[]; source: ProfileItem['source']; newId: () => string },
): ProfileItem[] {
  let items = profile.map((p) => ({ ...p }));
  for (const u of updates) {
    const text = u.text.trim();
    if (u.op === 'add') {
      if (text === '' || !DIMENSION_SET.has(u.dimension)) continue;
      const elderId = normalizeElderId(u.elderId, options.elders);
      const targets = elderId !== null ? [elderId] : options.elders.map((e) => e.id);
      for (const target of targets) {
        if (items.some((p) => p.elderId === target && p.dimension === u.dimension && p.text === text)) continue;
        items.push({ id: options.newId(), elderId: target, dimension: u.dimension, text, source: options.source });
      }
    } else if (u.op === 'update') {
      const item = u.id != null ? items.find((p) => p.id === u.id) : undefined;
      if (!item || text === '') continue;
      item.text = text;
      if (DIMENSION_SET.has(u.dimension)) item.dimension = u.dimension;
      item.source = options.source;
      delete item.saved;
    } else if (u.op === 'remove') {
      if (u.id == null) continue;
      items = items.filter((p) => p.id !== u.id);
    }
  }
  return items;
}
