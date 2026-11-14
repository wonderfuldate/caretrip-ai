// 提醒调度（design.md 组件 3，需求 13、14.6、17.3、20.2）。
// - advanceReminders：纯函数，按时钟推进（tick）或跳转（jump）计算提醒的新状态。
// - applyReminderAdvance：在 store.update 的修改函数中使用，改提醒状态并为新展示的提醒写时间线。
// - Scheduler：每秒检查一次，有提醒到点才更新状态（没有变化不增加版本号）。
// - presetTimes：演示控制条的预设时间点，关键提醒设在触发前 5 秒，跳过去之后提醒自然触发。
//
// 规则（Property 8、9）：
// - tick：triggerAt ≤ now 且仍为 scheduled 的提醒按 triggerAt 先后标为 shown。
// - jump 向后：triggerAt 落在 (prevNow, now] 的 scheduled 提醒标为 skipped，不会一次弹出一串；
//   triggerAt 在跳转目标之后的（如预设时间点后 5 秒的提醒）保持 scheduled，由之后的 tick 触发。
// - jump 往回：什么都不改，已 shown、acked、skipped 的提醒保持原状（skipped 的不会重新触发）。
// - shown 的提醒在长辈点击“知道了”（acked）之前一直保持 shown，跳转和事件都不改变它；每条提醒最多 shown 一次。
import { demoNowMs } from '../../shared/clock';
import { addMinutes, dateOf, fromEpochMs, toEpochMs, toIso, type IsoStr } from '../../shared/time';
import type { DemoState, Reminder } from '../../shared/types';
import type { Dataset } from '../dataset';
import { DEFAULT_DEMO_START, type Logger, type StateStore } from '../state/store';
import { appendTimeline, primaryElderTitle } from './timeline';

/** 演示时钟起点（“下单时”预设、重置和首次启动用）：演示故事的 demoStartAt，没有时用 DEFAULT_DEMO_START */
export function demoStartOf(dataset: Pick<Dataset, 'getDemoStory'>): IsoStr {
  return dataset.getDemoStory().demoStartAt ?? DEFAULT_DEMO_START;
}

export type AdvanceMode = 'tick' | 'jump';

export interface AdvanceResult {
  /** 新的提醒列表（顺序与输入相同；没有变化的提醒是原对象） */
  reminders: Reminder[];
  /** 本次变为 shown 的提醒，按 triggerAt 先后 */
  shown: Reminder[];
  /** 本次变为 skipped 的提醒，按 triggerAt 先后 */
  skipped: Reminder[];
  changed: boolean;
}

type TimeInput = IsoStr | number;
const toMs = (t: TimeInput): number => (typeof t === 'number' ? t : toEpochMs(t));

/** 按 triggerAt 先后排序（相同时保持原顺序） */
function byTrigger(list: { r: Reminder; i: number; t: number }[]): { r: Reminder; i: number; t: number }[] {
  return list.sort((a, b) => a.t - b.t || a.i - b.i);
}

/**
 * 计算提醒的新状态（纯函数，不修改输入）。
 * @param prevNow 上一次的演示时间（jump 时为跳转前的时间；tick 时不使用）
 * @param now 当前演示时间（jump 时为跳转目标）
 */
export function advanceReminders(
  reminders: readonly Reminder[],
  prevNow: TimeInput,
  now: TimeInput,
  mode: AdvanceMode,
): AdvanceResult {
  const nowMs = toMs(now);
  const prevMs = toMs(prevNow);
  const candidates = reminders
    .map((r, i) => ({ r, i, t: r.status === 'scheduled' ? toEpochMs(r.triggerAt) : Number.NaN }))
    .filter(({ r, t }) => {
      if (r.status !== 'scheduled') return false;
      if (mode === 'tick') return t <= nowMs;
      return nowMs > prevMs && t > prevMs && t <= nowMs;
    });
  if (candidates.length === 0) return { reminders: [...reminders], shown: [], skipped: [], changed: false };

  const status: Reminder['status'] = mode === 'tick' ? 'shown' : 'skipped';
  const next = [...reminders];
  const changed: Reminder[] = [];
  for (const c of byTrigger(candidates)) {
    const updated = { ...c.r, status };
    next[c.i] = updated;
    changed.push(updated);
  }
  return {
    reminders: next,
    shown: status === 'shown' ? changed : [],
    skipped: status === 'skipped' ? changed : [],
    changed: true,
  };
}

/** 时间线文字：已提醒{称呼}：{提醒内容} */
export function reminderTimelineText(title: string, reminder: Pick<Reminder, 'mandarin'>): string {
  return `已提醒${title}：${reminder.mandarin}`;
}

/**
 * 在 store.update 的修改函数中推进提醒：修改 draft.tripCard.reminders，
 * 为每条新展示的提醒写一条时间线（来源为演示控制，时间为 now）。没有行程卡时什么都不做。
 */
export function applyReminderAdvance(draft: DemoState, prevNow: TimeInput, now: TimeInput, mode: AdvanceMode): AdvanceResult {
  const card = draft.tripCard;
  if (!card) return { reminders: [], shown: [], skipped: [], changed: false };
  const result = advanceReminders(card.reminders, prevNow, now, mode);
  if (!result.changed) return result;
  card.reminders = result.reminders;
  const title = primaryElderTitle(draft);
  const at = fromEpochMs(toMs(now));
  for (const r of result.shown) appendTimeline(draft, { at, text: reminderTimelineText(title, r), source: 'demo' });
  return result;
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export const SCHEDULER_INTERVAL_MS = 1000;

export interface SchedulerOptions {
  store: StateStore;
  /** 检查间隔，默认 1 秒 */
  intervalMs?: number;
  /** 真实时间（毫秒），默认 Date.now */
  realNow?: () => number;
  logger?: Logger;
}

export class Scheduler {
  private readonly store: StateStore;
  private readonly intervalMs: number;
  private readonly realNow: () => number;
  private readonly logger: Logger;
  private timer: NodeJS.Timeout | undefined;

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.intervalMs = options.intervalMs ?? SCHEDULER_INTERVAL_MS;
    this.realNow = options.realNow ?? Date.now;
    this.logger = options.logger ?? console;
  }

  get running(): boolean {
    return this.timer !== undefined;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        this.logger.error('[xiaoxing] 提醒调度出错', err);
      }
    }, this.intervalMs);
    // 不因为调度器而阻止进程退出
    this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 检查一次：有提醒到点时更新状态并返回新展示的提醒；没有变化时不调用 store.update */
  tick(): Reminder[] {
    const state = this.store.get();
    const card = state.tripCard;
    if (!card) return [];
    const now = demoNowMs(state.clock, this.realNow());
    if (!advanceReminders(card.reminders, now, now, 'tick').changed) return [];
    return this.store.update((d) => applyReminderAdvance(d, now, now, 'tick').shown);
  }
}

// ---------------------------------------------------------------------------
// 预设时间点
// ---------------------------------------------------------------------------

export type PresetKey = 'order' | 'eve' | 'leave' | 'arriving' | 'tourDay' | 'returnDay';

export interface PresetTime {
  key: PresetKey;
  label: string;
  at: IsoStr;
}

export const PRESET_LABELS: Record<PresetKey, string> = {
  order: '下单时',
  eve: '去程前一天晚上',
  leave: '出门提醒前',
  arriving: '到站提醒前',
  tourDay: '第一个游玩日早上',
  returnDay: '返程日早上',
};

/** 预设时间点设在提醒触发前 5 秒 */
export const PRESET_LEAD_SECONDS = 5;

const beforeTrigger = (iso: IsoStr) => fromEpochMs(toEpochMs(iso) - PRESET_LEAD_SECONDS * 1000);

function firstReminder(reminders: readonly Reminder[], kind: string): Reminder | undefined {
  return reminders
    .filter((r) => r.kind === kind)
    .sort((a, b) => toEpochMs(a.triggerAt) - toEpochMs(b.triggerAt))[0];
}

/**
 * 根据行程卡和出行信息计算预设时间点（按时间先后）。行程卡不存在时只有“下单时”。
 * - eve：去程前一天 19:00 提醒前 5 秒（有 kind 为 eve 的提醒时用它的触发时间）
 * - leave：出门前 1 小时提醒前 5 秒（kind leave；没有时按方案出门时间前 1 小时）
 * - arriving：到站前 15 分钟提醒前 5 秒（kind arriving 的第一条；没有时按去程到达时间前 15 分钟）
 * - tourDay：第一个游玩日出门提醒前 5 秒（kind dayLeave 的第一条；没有时不提供）
 * - returnDay：返程日 07:00
 */
export function presetTimes(state: Pick<DemoState, 'tripCard' | 'request' | 'plan'>, demoStartAt: IsoStr): PresetTime[] {
  const out: { key: PresetKey; at: IsoStr }[] = [{ key: 'order', at: demoStartAt }];
  const card = state.tripCard;
  if (card) {
    const reminders = card.reminders;
    const outbound = state.plan?.legs.find((l) => l.direction === 'outbound') ?? state.plan?.legs[0];
    const returnLeg = state.plan?.legs.find((l) => l.direction === 'return');
    const departDate = state.request?.departDate ?? (outbound ? dateOf(outbound.departAt) : undefined);

    const eve = firstReminder(reminders, 'eve');
    if (eve) out.push({ key: 'eve', at: beforeTrigger(eve.triggerAt) });
    else if (departDate) out.push({ key: 'eve', at: beforeTrigger(toIso(departDate, '19:00', -1)) });

    const leave = firstReminder(reminders, 'leave');
    if (leave) out.push({ key: 'leave', at: beforeTrigger(leave.triggerAt) });
    else if (state.plan?.leaveAt) out.push({ key: 'leave', at: beforeTrigger(addMinutes(state.plan.leaveAt, -60)) });

    const arriving = firstReminder(reminders, 'arriving');
    if (arriving) out.push({ key: 'arriving', at: beforeTrigger(arriving.triggerAt) });
    else if (outbound) out.push({ key: 'arriving', at: beforeTrigger(addMinutes(outbound.arriveAt, -15)) });

    const dayLeave = firstReminder(reminders, 'dayLeave');
    if (dayLeave) out.push({ key: 'tourDay', at: beforeTrigger(dayLeave.triggerAt) });

    const returnDate = state.request?.returnDate ?? (returnLeg ? dateOf(returnLeg.departAt) : undefined);
    if (returnDate) out.push({ key: 'returnDay', at: toIso(returnDate, '07:00') });
  }
  return out
    .map((p, i) => ({ ...p, i, t: toEpochMs(p.at) }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map(({ key, at }) => ({ key, label: PRESET_LABELS[key], at }));
}
