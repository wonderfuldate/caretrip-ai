// 对话规划页的纯逻辑（任务 9.2；需求 3.1、3.7、4.3、5.11、6.1、6.7、7.1～7.4）。
// 只做展示用的整理和文字拼写，不调用接口、不依赖 DOM，便于单测：
// - 规划进度：进度步骤、本轮标题、已等待秒数；
// - 对话：AI 回复里合计和预算句子的高亮、快捷短语；
// - 追问：称呼 · 关怀维度；
// - 方案：大交通、每日行程、预算状态、按品类的分项明细、前后两版方案的变化；
// - 画像：按长辈、再按关怀维度分组，来源名称。
import { formatYuan, SUB_ORDER_CATEGORIES, SUB_ORDER_CATEGORY_NAMES } from '../../../../shared/order';
import { dateLabel } from '../../../../shared/text';
import { dateOf, diffDays, formatDuration, isValidIso, timeOf, toEpochMs } from '../../../../shared/time';
import { eldersTitle } from '../../../../shared/trip-request';
import {
  CARE_DIMENSION_NAMES,
  CARE_DIMENSIONS,
  type CareDimension,
  type CareQuestion,
  type ChatMessage,
  type Elder,
  type Leg,
  type LineItem,
  type Plan,
  type PlanningKind,
  type PlanningState,
  type ProfileItem,
  type Slot,
  type SubOrderCategory,
} from '../../../../shared/types';

const round2 = (n: number): number => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// 规划进度（需求 3.1）
// ---------------------------------------------------------------------------

/** 还没有进度文字时显示的话（一轮要 30～40 秒） */
export const DEFAULT_PROGRESS_TEXT = 'AI 正在查车次、酒店和景点…';

/** 进度卡片的标题（按本轮的类型；重试时 kind 是被重试那一轮的类型） */
export const PLANNING_TITLES: Readonly<Record<PlanningKind, string>> = {
  initial: '正在生成初版方案',
  chat: '正在按你的意思调整方案',
  careAnswers: '正在根据你的回答调整方案',
  profile: '正在根据画像重新评估方案',
  destination: '正在为选定的目的地生成方案',
  retry: '正在重新规划',
};

export interface ProgressStep {
  text: string;
  /** done：已经做完；active：正在做（最后一条） */
  state: 'done' | 'active';
}

/** 进度步骤：按出现顺序去重，最后一条是正在做的，之前的都已做完 */
export function progressSteps(progress: readonly string[]): ProgressStep[] {
  const texts = [...new Set(progress.map((t) => t.trim()).filter((t) => t !== ''))];
  return texts.map((text, i) => ({ text, state: i === texts.length - 1 ? 'active' : 'done' }));
}

/**
 * 本轮开始的真实时间（毫秒），用来显示“已等待 N 秒”。
 * planning.startedAt 是演示时钟的时间：真实已过时间 = 演示时间差 ÷ 倍速。
 * 推算结果为负或超过 maxSec（时钟在本轮中被跳转过、时间格式不对）时取 realNowMs，即从现在开始计时。
 */
export function turnRealStartMs(
  startedAt: string,
  demoNowMs: number,
  speed: number,
  realNowMs: number,
  maxSec = 600,
): number {
  if (!isValidIso(startedAt) || !Number.isFinite(demoNowMs) || !(speed > 0)) return realNowMs;
  const elapsedMs = (demoNowMs - toEpochMs(startedAt)) / speed;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > maxSec * 1000) return realNowMs;
  return realNowMs - elapsedMs;
}

/** 已等待的整秒数（不小于 0） */
export function elapsedSec(startMs: number, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - startMs) / 1000));
}

// ---------------------------------------------------------------------------
// 对话
// ---------------------------------------------------------------------------

/** total：现在合计；over：超出预算；within：在预算内 */
export type MarkKind = 'total' | 'over' | 'within';

export interface TextSegment {
  text: string;
  mark?: MarkKind;
}

const NUM = '[\\d,.]+';
const MARK_RE = new RegExp(
  [
    `现在合计\\s*${NUM}\\s*元`,
    `比预算\\s*${NUM}\\s*元多\\s*${NUM}\\s*元`,
    `超出(?:预算)?\\s*${NUM}\\s*元`,
    `在\\s*${NUM}\\s*元预算内`,
  ].join('|'),
  'g',
);

function markOf(match: string): MarkKind {
  if (match.startsWith('现在合计')) return 'total';
  if (match.endsWith('预算内')) return 'within';
  return 'over';
}

/**
 * 把 AI 回复拆成几段，标出“现在合计 … 元”“比预算 … 元多 … 元”“超出 … 元”“在 … 元预算内”，
 * 其余文字原样保留（各段按顺序拼起来就是原文）。
 */
export function highlightSegments(text: string): TextSegment[] {
  const out: TextSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(MARK_RE)) {
    const start = m.index ?? 0;
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: m[0], mark: markOf(m[0]) });
    last = start + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** 没有演示故事时的快捷短语（需求 6.1 的例子，和目的地无关） */
export const DEFAULT_QUICK_PHRASES: readonly string[] = ['酒店便宜一点', '第三天让他们歇一歇', '返程也坐高铁'];

/** 快捷短语：按候选顺序去重，去掉子女已经说过的，最多 max 条 */
export function quickPhrases(
  candidates: readonly string[],
  chat: readonly Pick<ChatMessage, 'role' | 'text'>[],
  max = 3,
): string[] {
  const said = new Set(chat.filter((m) => m.role === 'child').map((m) => m.text.trim()));
  const out: string[] = [];
  for (const c of candidates) {
    const t = c.trim();
    if (t === '' || said.has(t) || out.includes(t)) continue;
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** 最后一条出错提示的位置（显示重试按钮）；没有时为 -1 */
export function lastErrorIndex(chat: readonly Pick<ChatMessage, 'error'>[]): number {
  for (let i = chat.length - 1; i >= 0; i -= 1) if (chat[i]!.error) return i;
  return -1;
}

// ---------------------------------------------------------------------------
// 追问（需求 4.3、4.4）
// ---------------------------------------------------------------------------

/** 问的是谁：指明长辈时为其称呼，否则为全部长辈的合称（如 爸妈） */
export function careSubjectOf(elderId: string | undefined, elders: readonly Pick<Elder, 'id' | 'title'>[]): string {
  const elder = elderId !== undefined ? elders.find((e) => e.id === elderId) : undefined;
  return elder?.title ?? eldersTitle(elders);
}

/** 追问卡片的抬头，如 妈妈 · 行动能力 */
export function questionLabel(
  q: Pick<CareQuestion, 'elderId' | 'dimension'>,
  elders: readonly Pick<Elder, 'id' | 'title'>[],
): string {
  return `${careSubjectOf(q.elderId, elders)} · ${CARE_DIMENSION_NAMES[q.dimension] ?? q.dimension}`;
}

// ---------------------------------------------------------------------------
// 画像（需求 7.1、7.2）
// ---------------------------------------------------------------------------

export interface ProfileNotice {
  text: string;
  /** 修改或删除后服务端开始的那一轮（202 响应的 turnId） */
  turnId: string | undefined;
}

export interface ProfileStatus {
  text: string;
  tone: 'info' | 'error' | 'ok';
}

/**
 * 画像抽屉顶部的提示（需求 7.4：修改或删除后 AI 重新评估方案）：
 * - 刚修改或删除、这一轮还在进行（或快照还没到）：显示提交时的提示；
 * - 这一轮出错：请子女回到对话点重试；
 * - 这一轮已经结束（看到过它、现在已不是它）：说明已重新评估；
 * - 其他时候规划进行中：说明这一轮结束后才能修改。
 * seen 表示已经在快照里看到过 notice 对应的那一轮。
 */
export function profileStatusOf(
  notice: ProfileNotice | undefined,
  seen: boolean,
  planning: Pick<PlanningState, 'busy' | 'turnId' | 'error'> | undefined,
): ProfileStatus | undefined {
  if (notice) {
    const current = notice.turnId !== undefined && planning?.turnId === notice.turnId;
    if (current && !planning!.busy && planning!.error !== undefined) {
      return { text: 'AI 暂时没有响应。关掉画像后，在对话里点“重试”。', tone: 'error' };
    }
    if (current || !seen) return { text: notice.text, tone: 'info' };
    if (!planning?.busy) return { text: 'AI 已重新评估方案，说明见对话。', tone: 'ok' };
  }
  if (planning?.busy) return { text: 'AI 正在规划，这一轮结束后才能修改。', tone: 'info' };
  return undefined;
}

export const PROFILE_SOURCE_NAMES: Readonly<Record<ProfileItem['source'], string>> = {
  form: '子女填写',
  answer: '子女回答',
  inferred: 'AI 推断',
};

/** 来自上次保存的画像（ProfileItem.saved，需求 24.2）的标签 */
export const PROFILE_SAVED_LABEL = '上次保存';

export interface ProfileDimensionGroup {
  dimension: CareDimension;
  name: string;
  items: ProfileItem[];
}

export interface ProfileElderGroup {
  elderId: string;
  /** 长辈称呼；不是出行长辈的条目归到“其他” */
  title: string;
  groups: ProfileDimensionGroup[];
  count: number;
}

/**
 * 画像按出行长辈分组（按出行信息中的顺序，没有条目的长辈也列出），每位长辈再按关怀维度分组（按 13 个维度的顺序），
 * 同一维度内保持原顺序。elderId 不是出行长辈的条目放在最后的“其他”组。
 */
export function groupProfile(
  profile: readonly ProfileItem[],
  elders: readonly Pick<Elder, 'id' | 'title'>[],
): ProfileElderGroup[] {
  const known = new Set(elders.map((e) => e.id));
  const byDimension = (items: readonly ProfileItem[]): ProfileDimensionGroup[] => {
    const order = [...CARE_DIMENSIONS, ...new Set(items.map((i) => i.dimension).filter((d) => !CARE_DIMENSIONS.includes(d)))];
    return order
      .map((dimension) => ({
        dimension,
        name: CARE_DIMENSION_NAMES[dimension] ?? dimension,
        items: items.filter((i) => i.dimension === dimension),
      }))
      .filter((g) => g.items.length > 0);
  };
  const groups: ProfileElderGroup[] = elders.map((e) => {
    const items = profile.filter((p) => p.elderId === e.id);
    return { elderId: e.id, title: e.title, groups: byDimension(items), count: items.length };
  });
  const others = profile.filter((p) => !known.has(p.elderId));
  if (others.length > 0) groups.push({ elderId: '', title: '其他', groups: byDimension(others), count: others.length });
  return groups;
}

// ---------------------------------------------------------------------------
// 方案：大交通、每日行程（需求 3.2、3.3、3.7）
// ---------------------------------------------------------------------------

export const DIRECTION_NAMES: Readonly<Record<Leg['direction'], string>> = { outbound: '去程', return: '返程' };
export const MODE_NAMES: Readonly<Record<Leg['mode'], string>> = { train: '高铁', flight: '飞机' };

export interface LegSchedule {
  /** 出发日期，如 10月28日 周三 */
  date: string;
  depart: string;
  arrive: string;
  /** 到达比出发晚几天（0 为当天到） */
  dayOffset: number;
  /** 历时，如 7小时38分 */
  duration: string;
  /** 出发和到达的站（飞机带航站楼），如 北京大兴国际机场 主航站楼 */
  from: string;
  to: string;
}

const placeOf = (name: string, terminal?: string) => (terminal && !name.includes(terminal) ? `${name} ${terminal}` : name);

export function legSchedule(leg: Leg): LegSchedule {
  return {
    date: dateLabel(dateOf(leg.departAt)),
    depart: timeOf(leg.departAt),
    arrive: timeOf(leg.arriveAt),
    dayOffset: diffDays(dateOf(leg.arriveAt), dateOf(leg.departAt)),
    duration: formatDuration(leg.durationMin),
    from: placeOf(leg.fromName, leg.fromTerminal),
    to: placeOf(leg.toName, leg.toTerminal),
  };
}

/** 建议出门时间，如 10月28日 周三 07:50 */
export function leaveAtText(plan: Pick<Plan, 'leaveAt'>): string {
  return `${dateLabel(dateOf(plan.leaveAt))} ${timeOf(plan.leaveAt)}`;
}

/** 行程天数：去程出发到返程到达（没有返程时到最后一个游玩日），有酒店时带上晚数，如 5 天 4 晚 */
export function tripLengthText(plan: Pick<Plan, 'legs' | 'days' | 'hotel'>): string | undefined {
  const out = plan.legs.find((l) => l.direction === 'outbound');
  if (!out) return undefined;
  const start = dateOf(out.departAt);
  const ret = plan.legs.find((l) => l.direction === 'return');
  const lastDay = [...plan.days.map((d) => d.date)].sort().at(-1);
  const candidates = [dateOf(out.arriveAt), ...(ret ? [dateOf(ret.arriveAt)] : []), ...(lastDay ? [lastDay] : [])];
  const end = candidates.sort().at(-1)!;
  const days = diffDays(end, start) + 1;
  return `${days} 天${plan.hotel ? ` ${plan.hotel.nights} 晚` : ''}`;
}

export const SLOT_KIND_NAMES: Readonly<Record<Slot['kind'], string>> = {
  attraction: '景点',
  meal: '用餐',
  rest: '休息',
  medicine: '吃药',
  transit: '交通',
  hotel: '酒店',
  free: '自由',
};

export const WALK_LEVEL_NAMES: Readonly<Record<NonNullable<Slot['walkLevel']>, string>> = {
  low: '步行少',
  mid: '步行适中',
  high: '步行较多',
};

/** 时间段，如 09:00–11:30；没有结束时刻时只写开始 */
export function slotTimeText(slot: Pick<Slot, 'start' | 'end'>): string {
  return slot.end ? `${slot.start}–${slot.end}` : slot.start;
}

/** 当地交通建议，如 打车 · 约 20 分钟 · 约 35 元 */
export function localTransportText(t: NonNullable<Slot['localTransport']>): string {
  return [t.mode, `约 ${t.minutes} 分钟`, t.cost > 0 ? `约 ${formatYuan(t.cost)} 元` : '免费'].join(' · ');
}

// ---------------------------------------------------------------------------
// 方案：合计、预算和分项明细（需求 3.2、6.7、8.1）
// ---------------------------------------------------------------------------

export type BudgetStatus =
  | { kind: 'none' }
  | { kind: 'over'; budget: number; over: number }
  | { kind: 'within'; budget: number; left: number };

/** 预算状态：没填预算为 none；合计超过预算为 over（金额以方案的 overBudget 为准）；否则为 within */
export function budgetStatus(plan: Pick<Plan, 'total' | 'overBudget'>, budget?: number): BudgetStatus {
  if (budget === undefined || !Number.isFinite(budget)) return { kind: 'none' };
  if (plan.overBudget !== undefined && plan.overBudget > 0) return { kind: 'over', budget, over: plan.overBudget };
  if (plan.total > budget) return { kind: 'over', budget, over: round2(plan.total - budget) };
  return { kind: 'within', budget, left: round2(budget - plan.total) };
}

export interface LineItemGroup {
  category: SubOrderCategory;
  /** 品类名称：高铁票、机票、酒店、景点门票、代步设施、车站和机场服务、接站专车、AI 陪行服务 */
  name: string;
  items: LineItem[];
  /** 本品类金额合计（两位小数） */
  subtotal: number;
}

/** 分项按品类分组（顺序同套餐确认页），只列出有分项的品类，组内保持原顺序 */
export function groupLineItems(items: readonly LineItem[]): LineItemGroup[] {
  return SUB_ORDER_CATEGORIES.map((category) => {
    const list = items.filter((i) => i.category === category);
    return {
      category,
      name: SUB_ORDER_CATEGORY_NAMES[category],
      items: list,
      subtotal: round2(list.reduce((s, i) => s + i.amount, 0)),
    };
  }).filter((g) => g.items.length > 0);
}

/** 单价 × 数量，如 ¥933 × 2 */
export function unitText(item: Pick<LineItem, 'unitPrice' | 'qty'>): string {
  return `¥${formatYuan(item.unitPrice)} × ${item.qty}`;
}

// ---------------------------------------------------------------------------
// 方案的变化（需求 5.11、6.2：方案更新后标出变了哪些部分和合计的变化）
// ---------------------------------------------------------------------------

export type PlanSection = 'outbound' | 'return' | 'pickup' | 'hotel' | 'services' | 'days';

export interface PlanChange {
  /** 有变化的部分 */
  sections: PlanSection[];
  /** 新方案中安排有变化（或新增）的日期 */
  days: string[];
  /** 合计的变化：新 − 旧（两位小数） */
  totalDelta: number;
}

/** 与键顺序无关的序列化（比较两版方案用） */
export function stableKey(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableKey(obj[k])}`).join(',')}}`;
}

/** 两版方案的差别；任一版没有、或内容完全相同时为 undefined */
export function diffPlans(prev: Plan | undefined, next: Plan | undefined): PlanChange | undefined {
  if (!prev || !next) return undefined;
  if (stableKey(prev) === stableKey(next)) return undefined;
  const sections: PlanSection[] = [];
  const legOf = (p: Plan, d: Leg['direction']) => p.legs.find((l) => l.direction === d);
  if (stableKey(legOf(prev, 'outbound')) !== stableKey(legOf(next, 'outbound'))) sections.push('outbound');
  if (stableKey(legOf(prev, 'return')) !== stableKey(legOf(next, 'return'))) sections.push('return');
  if (stableKey(prev.pickup) !== stableKey(next.pickup)) sections.push('pickup');
  if (stableKey(prev.hotel) !== stableKey(next.hotel)) sections.push('hotel');
  if (stableKey(prev.services) !== stableKey(next.services)) sections.push('services');
  const prevDays = new Map(prev.days.map((d) => [d.date, stableKey(d)] as const));
  const days = next.days.filter((d) => prevDays.get(d.date) !== stableKey(d)).map((d) => d.date);
  const removed = prev.days.some((d) => !next.days.some((n) => n.date === d.date));
  if (days.length > 0 || removed) sections.push('days');
  return { sections, days, totalDelta: round2(next.total - prev.total) };
}

/** 合计变化的说明，如 比上一版少 1100 元 */
export function totalDeltaText(delta: number): string {
  if (delta < 0) return `比上一版少 ${formatYuan(-delta)} 元`;
  if (delta > 0) return `比上一版多 ${formatYuan(delta)} 元`;
  return '合计不变';
}
