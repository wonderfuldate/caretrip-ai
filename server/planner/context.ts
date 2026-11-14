// 每轮交给规划模型的上下文（design.md 组件 7）：出行信息、长辈与画像、追问记录、当前方案（摘要和可直接修改的方案草稿）、
// 最近 20 条对话和本轮的输入，整理成一条 user 消息。中转站不保存会话，每轮都重新发送。
import { dateOf, diffDays, formatDuration, timeOf, weekdayName } from '../../shared/time';
import { DEFAULT_HOME_TO_STATION_MIN, dialectName } from '../../shared/trip-request';
import {
  CARE_DIMENSION_NAMES,
  type CareAnswerRecord,
  type CareDimension,
  type DemoState,
  type Elder,
  type LineItem,
  type Plan,
  type PlanningKind,
  type ProfileItem,
  type TripRequest,
} from '../../shared/types';
import { ALL_ELDERS } from './care';
import type { PlanDraft } from './submit-plan';

/** 交给模型的最近对话条数 */
export const RECENT_CHAT_LIMIT = 20;

export type TurnKind = Exclude<PlanningKind, 'retry'>;

const PICKUP_NAMES = { car: '接站专车', family: '家人接站', none: '不需要接站' } as const;
const SOURCE_NAMES: Record<ProfileItem['source'], string> = { form: '子女填写', answer: '子女回答', inferred: 'AI 推断' };
const CATEGORY_NAMES: Record<LineItem['category'], string> = {
  train: '高铁票',
  flight: '机票',
  hotel: '酒店',
  ticket: '门票',
  aid: '代步设施',
  service: '车站和机场服务',
  car: '接站专车',
  aiService: 'AI 陪行服务',
};

/** 金额：整数不带小数，否则保留两位 */
export function formatYuan(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

const md = (date: string) => `${date.slice(5)} ${weekdayName(date)}`;

function elderLabel(elders: readonly Elder[], elderId: string | null | undefined): string {
  if (elderId == null || elderId === ALL_ELDERS) return elders.length > 1 ? '两位' : (elders[0]?.title ?? '长辈');
  return elders.find((e) => e.id === elderId)?.title ?? elderId;
}

/** 如 妈妈·行动能力 */
export function careItemLabel(elders: readonly Elder[], elderId: string | null | undefined, dimension: CareDimension): string {
  return `${elderLabel(elders, elderId)}·${CARE_DIMENSION_NAMES[dimension]}`;
}

function careKeyLabel(elders: readonly Elder[], key: string): string {
  const i = key.lastIndexOf(':');
  const dim = key.slice(i + 1) as CareDimension;
  return CARE_DIMENSION_NAMES[dim] ? careItemLabel(elders, key.slice(0, i), dim) : key;
}

/** 把已组装的方案还原成 submit_plan 的方案草稿，供模型修改时作为底稿 */
export function planToDraft(plan: Plan): PlanDraft {
  return {
    legs: plan.legs.map((l) => ({
      direction: l.direction,
      mode: l.mode,
      productId: l.productId,
      seatClass: l.seatClass,
      seatPref: l.seatPref ?? null,
    })),
    serviceIds: [...plan.serviceIds],
    pickup: plan.pickup
      ? { type: plan.pickup.type, serviceId: plan.pickup.serviceId ?? null }
      : { type: 'none', serviceId: null },
    hotel: plan.hotel ? { hotelId: plan.hotel.hotelId, roomTypeId: plan.hotel.roomTypeId } : null,
    days: plan.days.map((d) => ({
      date: d.date,
      title: d.title,
      slots: d.slots.map((s) => ({
        start: s.start,
        end: s.end ?? null,
        kind: s.kind,
        attractionId: s.attractionId ?? null,
        text: s.text,
        walkLevel: s.walkLevel ?? null,
        aids: [...(s.aids ?? [])],
      })),
    })),
  };
}

/** 方案的文字摘要：大交通、服务、接站、酒店、每日景点、合计与超预算 */
export function describePlan(plan: Plan, request?: TripRequest): string[] {
  const lines: string[] = [];
  for (const l of plan.legs) {
    const dir = l.direction === 'outbound' ? '去程' : '返程';
    const mode = l.mode === 'train' ? '高铁' : '飞机';
    const from = `${l.fromName}${l.fromTerminal ? ` ${l.fromTerminal}` : ''}`;
    const to = `${l.toName}${l.toTerminal ? ` ${l.toTerminal}` : ''}`;
    lines.push(
      `${dir}：${mode} ${l.productId}，${md(dateOf(l.departAt))} ${timeOf(l.departAt)} ${from} → ${timeOf(l.arriveAt)} ${to}` +
        `（${formatDuration(l.durationMin)}），${l.seatClassName} ${formatYuan(l.price)} 元/人${l.seatPref ? `，${l.seatPref}` : ''}`,
    );
  }
  lines.push(`建议出门时间：${md(dateOf(plan.leaveAt))} ${timeOf(plan.leaveAt)}${plan.leaveAtDefaulted ? '（从家到站按默认 60 分钟估算）' : ''}`);
  lines.push(`车站和机场服务：${plan.services.length > 0 ? plan.services.map((s) => `${s.name}（${s.id}）`).join('、') : '无'}`);
  if (plan.pickup) {
    lines.push(
      plan.pickup.type === 'car'
        ? `接站：接站专车（${plan.pickup.serviceId}），${plan.pickup.name}，${plan.pickup.meetPoint}`
        : `接站：家人接站，${plan.pickup.name}，${plan.pickup.meetPoint}`,
    );
  } else {
    lines.push('接站：不安排');
  }
  if (plan.hotel) {
    const h = plan.hotel;
    lines.push(
      `酒店：${h.name}（${h.hotelId}）·${h.roomName}（${h.roomTypeId}），${formatYuan(h.pricePerNight)} 元/晚 × ${h.nights} 晚 × ${h.rooms} 间；` +
        `${h.areaName}；${h.metro}；适老：${h.elderTagNames.join('、') || '无'}`,
    );
  } else {
    lines.push('酒店：不含住宿');
  }
  for (const d of plan.days) {
    const spots = d.slots
      .filter((s) => s.attractionName)
      .map((s) => `${s.attractionName}${s.aids && s.aids.length > 0 ? `（${s.aids.join('、')}）` : ''}`);
    lines.push(`${md(d.date)} ${d.title}：${spots.length > 0 ? spots.join('、') : '不排景点'}`);
  }
  const byCategory = new Map<string, number>();
  for (const li of plan.lineItems) byCategory.set(CATEGORY_NAMES[li.category], (byCategory.get(CATEGORY_NAMES[li.category]) ?? 0) + li.amount);
  const parts = [...byCategory.entries()].map(([k, v]) => `${k} ${formatYuan(Math.round(v * 100) / 100)}`);
  const budget = request?.budget;
  lines.push(
    `合计：${formatYuan(plan.total)} 元${budget !== undefined ? `（预算 ${formatYuan(budget)} 元${plan.overBudget !== undefined ? `，超出 ${formatYuan(plan.overBudget)} 元` : '，在预算内'}）` : ''}；` +
      `分项：${parts.join('，')}`,
  );
  return lines;
}

/** 方案变化后系统附在回复末尾的合计提示（需求 6.7） */
export function budgetNote(plan: Plan, budget?: number): string {
  if (budget === undefined) return `现在合计 ${formatYuan(plan.total)} 元。`;
  if (plan.overBudget !== undefined) {
    return `现在合计 ${formatYuan(plan.total)} 元，比预算 ${formatYuan(budget)} 元多 ${formatYuan(plan.overBudget)} 元。`;
  }
  return `现在合计 ${formatYuan(plan.total)} 元，在 ${formatYuan(budget)} 元预算内。`;
}

function describeRequest(r: TripRequest): string[] {
  const lines: string[] = [];
  lines.push(`套餐：${r.packageType === 'gift' ? '孝心旅行' : '探亲出行'}`);
  lines.push(`出发地：${r.origin}；目的地：${r.destination ?? '让 AI 推荐（还没选定）'}`);
  const end = r.returnDate;
  if (end) {
    const days = diffDays(end, r.departDate) + 1;
    lines.push(`日期：去程 ${r.departDate}（${weekdayName(r.departDate)}），返程 ${end}（${weekdayName(end)}），共 ${days} 天 ${days - 1} 晚`);
  } else {
    lines.push(`日期：去程 ${r.departDate}（${weekdayName(r.departDate)}），不需要返程`);
  }
  lines.push(
    `从家到出发站或机场：${r.homeToStationMin !== undefined ? `${r.homeToStationMin} 分钟` : `未填写，按 ${DEFAULT_HOME_TO_STATION_MIN} 分钟估算`}`,
  );
  lines.push(`预算：${r.budget !== undefined ? `${formatYuan(r.budget)} 元（两位长辈的全部费用）` : '未填写'}`);
  const pickup = r.pickup;
  lines.push(
    `接站：${PICKUP_NAMES[pickup.type]}${pickup.type === 'family' ? `（${pickup.name ?? ''} ${pickup.phone ?? ''}）` : ''}`,
  );
  lines.push(`下单人：${r.childTitle}；紧急联系人：${r.emergencyContact.name}`);
  if (r.note) lines.push(`补充说明：${r.note}`);
  return lines;
}

function describeElders(elders: readonly Elder[]): string[] {
  return elders.map(
    (e) =>
      `- ${e.id}：${e.title}，${e.name}${e.age !== undefined ? `，${e.age} 岁` : ''}，会讲${dialectName(e.dialect)}${e.isPrimary ? '，主联系人（接收行程卡）' : ''}`,
  );
}

function describeProfile(profile: readonly ProfileItem[], elders: readonly Elder[]): string[] {
  if (profile.length === 0) return ['（暂无）'];
  const lines: string[] = [];
  const ids = [...elders.map((e) => e.id), ...new Set(profile.map((p) => p.elderId).filter((id) => !elders.some((e) => e.id === id)))];
  for (const id of ids) {
    const items = profile.filter((p) => p.elderId === id);
    if (items.length === 0) continue;
    lines.push(`${elderLabel(elders, id)}（${id}）：`);
    for (const p of items) {
      lines.push(
        `- [${p.id}] ${CARE_DIMENSION_NAMES[p.dimension] ?? p.dimension}：${p.text}（${SOURCE_NAMES[p.source]}${p.saved ? '，上次出行保存' : ''}）`,
      );
    }
  }
  return lines;
}

/** 一批追问回答的文字（careAnswers 轮的输入） */
export function describeCareAnswers(batch: readonly CareAnswerRecord[], elders: readonly Elder[]): string {
  return batch
    .map((a) => `- ${a.question}（${careItemLabel(elders, a.elderId, a.dimension)}）—— ${a.answer ?? '不清楚，跳过'}`)
    .join('\n');
}

/** 本轮的说明 */
export function describeTurn(kind: TurnKind, text: string, state: Pick<DemoState, 'request'>): string {
  const r = state.request;
  switch (kind) {
    case 'initial':
      if (r && r.destination === undefined) {
        return (
          '子女刚提交了出行信息，选择了“让 AI 推荐”目的地。请先调用 list_destinations，结合长辈的情况推荐 2～3 个目的地' +
          '放在 destinationOptions（每个附一两句理由），plan 为 null，careQuestions 为空，在 reply 里请子女选一个。'
        );
      }
      return (
        '子女刚提交了出行信息。请按规划方法查询并生成完整的初版方案（plan 不为 null），' +
        '并在同一次 submit_plan 里紧接着提出第一轮关怀追问（最多 3 个，按对方案影响的大小排序）。'
      );
    case 'destination':
      return (
        `子女选定了目的地：${text}。请按规划方法查询并生成完整的初版方案（plan 不为 null），` +
        '并在同一次 submit_plan 里紧接着提出第一轮关怀追问（最多 3 个，按对方案影响的大小排序）。'
      );
    case 'chat':
      return `子女说：“${text}”`;
    case 'careAnswers':
      return (
        `子女回答了这一批关怀追问：\n${text}\n` +
        '请把回答整理进画像（profileUpdates；跳过的不用记），按关怀规则调整方案，并在 reply 里逐条说明每处调整和原因；' +
        '再看还有没有尚不清楚、又会影响方案的维度需要追问；都清楚了就不再追问，并提示子女可以继续提出修改或确认方案。'
      );
    case 'profile':
      return (
        `${text}\n画像已经按子女的修改更新，不要再通过 profileUpdates 改回去。` +
        '请重新评估当前方案：需要调整时提交新方案并说明原因；不需要调整时 plan 为 null，简短说明为什么不用改。'
      );
  }
}

/** 上下文里列出的车站和机场（出发地和目的地的），让模型第一次调用就能并行查服务 */
export interface StationBrief {
  id: string;
  name: string;
  city: string;
  kind: string;
}

export interface TurnContextOptions {
  /** 当前演示时间 ISO */
  now: string;
  /** 出发地和目的地的车站和机场 */
  stations?: readonly StationBrief[];
  /** 本轮之外附带的一批还没交给模型的追问回答（子女在回答追问的过程中发了消息时） */
  extraCareAnswers?: string;
}

/** 整理本轮交给模型的 user 消息 */
export function buildTurnContext(state: DemoState, kind: TurnKind, text: string, options: TurnContextOptions): string {
  const r = state.request;
  const elders = r?.elders ?? [];
  const out: string[] = [];
  out.push(`现在（演示时间）：${dateOf(options.now)} ${weekdayName(dateOf(options.now))} ${timeOf(options.now)}`);
  out.push('', '【出行信息】', ...(r ? describeRequest(r) : ['（还没有出行信息）']));
  out.push('', '【出行长辈】（elderId 用这里的 id）', ...describeElders(elders));
  out.push('', '【长辈出行画像】（修改或删除时填方括号里的条目 id）', ...describeProfile(state.profile, elders));
  const savedItems = state.profile.filter((p) => p.saved);
  if (savedItems.length > 0 && (kind === 'initial' || kind === 'destination')) {
    const labels = [...new Set(savedItems.map((p) => careItemLabel(elders, p.elderId, p.dimension)))];
    out.push(
      '',
      '【上次保存的画像】',
      `以下画像来自上次出行，已保存：${labels.join('、')}。请在回复开头用一句话请子女确认是否仍然准确，不要再问这些维度。`,
    );
  }

  const answered = state.careAsked.answered.map((k) => careKeyLabel(elders, k));
  const skipped = state.careAsked.skipped.map((k) => careKeyLabel(elders, k));
  out.push(
    '',
    '【关怀追问记录】（这些不要再问）',
    `已回答：${answered.join('、') || '无'}`,
    `已跳过：${skipped.join('、') || '无'}`,
  );
  if (state.pendingQuestions.length > 0) {
    out.push(
      '',
      '【还没回答的追问】（会继续保留给子女回答，careQuestions 里不要重复）',
      ...state.pendingQuestions.map((q) => `- ${careItemLabel(elders, q.elderId, q.dimension)}：${q.text}`),
    );
  }
  if (options.stations && options.stations.length > 0) {
    out.push(
      '',
      '【相关车站和机场】（get_station、list_services 的 stationId 用这里的 id）',
      ...options.stations.map((s) => `- ${s.id}：${s.city} ${s.name}（${s.kind === 'airport' ? '机场' : '火车站'}）`),
    );
  }
  if (state.destinationOptions && state.destinationOptions.length > 0) {
    out.push('', '【已推荐的目的地】（等子女选定）', ...state.destinationOptions.map((d) => `- ${d.city}：${d.reason}`));
  }

  if (state.plan) {
    out.push('', '【当前方案】', ...describePlan(state.plan, r));
    out.push('方案草稿（修改时以它为底稿，没改的部分原样保留）：', JSON.stringify(planToDraft(state.plan)));
  } else {
    out.push('', '【当前方案】还没有方案');
  }

  const recent = state.chat.filter((m) => !m.error && m.role !== 'progress').slice(-RECENT_CHAT_LIMIT);
  out.push(
    '',
    '【最近对话】',
    ...(recent.length > 0 ? recent.map((m) => `${m.role === 'child' ? '子女' : '助手'}：${m.text}`) : ['（还没有对话）']),
  );

  out.push('', '【本轮】', describeTurn(kind, text, state));
  if (options.extraCareAnswers) {
    out.push('', '另外，子女刚回答了这些关怀追问，也请整理进画像并在方案中落实：', options.extraCareAnswers);
  }
  return out.join('\n');
}
