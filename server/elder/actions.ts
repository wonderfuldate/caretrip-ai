// 长辈操作（POST /api/elder/action；需求 10.6～10.8、11.4、13.5、14.3、14.4、14.7、17.4～17.6、18.1、18.3～18.7）。
// 在 store.update 的修改函数中调用 applyElderAction，时间线来源都是 elder（长辈确认）。
// - open：打开行程卡（第一次打开时写时间线“{称呼}已打开行程卡”和位置共享状态）。
// - consent：是否同意共享位置（agree）。同意后陪行步骤由位置事件自动推进；不同意时靠“我到了”手动推进。
// - step：手动推进陪行步骤一步（legIndex 默认为现在卡片上的那段，没有时为第一段还没走完的），只增不减，不超过步骤数。
// - ack：提醒点“知道了”（reminderId）：shown → acked，时间线“{称呼}已确认：…”。
// - call：“打给{子女称呼}”，模拟呼叫：一条未处理的呼叫通知“{称呼}正在呼叫你”。
// - met：“我见到{接站人}了”，等同于会合事件（见 progress.ts）。
// - hotel：“到酒店了”。按现在卡片区分：乘车日（去程）还没入住时为入住事件 checkin，游玩日为返回酒店事件 hotel。
// - arrived：统一的“我到了”。按现在卡片决定：乘车日推进陪行步骤（同 step）；游玩日按当天的安排依次标记
//   到达景点（attraction 事件），景点都到过后标记返回酒店（hotel 事件）。其他时候没有要确认的地方，返回 409。
// 没有行程卡时 409；提醒编号不存在时 404。没有变化的操作（重复打开、最后一步之后再推进等）返回 changed: false。
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import { selectNowCard, type NowCard } from '../../shared/now-card';
import { dateOf } from '../../shared/time';
import type { DemoState, Notification, TimelineEntry, TripCard } from '../../shared/types';
import { applyEvent, currentLegIndex, type ApplyEventOptions, type DemoEvent } from '../demo/events';
import { appendTimeline, primaryElderTitle } from '../demo/timeline';
import { HttpError } from '../http/router';
import {
  appendNotification,
  arrivalLegOf,
  attractionArrived,
  attractionSlotsOf,
  CALL_NOTIFICATION_KIND,
  registerElderEventHandlers,
} from './progress';

export const ELDER_ACTIONS = ['open', 'consent', 'step', 'ack', 'call', 'met', 'hotel', 'arrived'] as const;
export type ElderActionName = (typeof ELDER_ACTIONS)[number];

const LegIndex = z.number().int().min(0, 'legIndex 不能小于 0').optional();

/** 请求体校验 */
export const ElderActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open') }),
  z.strictObject({ action: z.literal('consent'), agree: z.boolean({ error: 'agree 应为 true 或 false' }) }),
  z.strictObject({ action: z.literal('step'), legIndex: LegIndex }),
  z.strictObject({ action: z.literal('ack'), reminderId: z.string().min(1, '缺少 reminderId') }),
  z.strictObject({ action: z.literal('call') }),
  z.strictObject({ action: z.literal('met') }),
  z.strictObject({ action: z.literal('hotel') }),
  z.strictObject({ action: z.literal('arrived') }),
]);

export type ElderAction = z.infer<typeof ElderActionSchema>;

/** 实际执行的操作：arrived 和 hotel 按现在卡片换成 step、attraction、checkin 或 hotel */
export type ResolvedElderAction = ElderActionName | 'attraction' | 'checkin';

export interface ElderActionResult {
  action: ElderActionName;
  resolved: ResolvedElderAction;
  /** 状态是否有变化（false 时接口不修改状态） */
  changed: boolean;
  /** 本次写入的时间线 */
  entry?: TimelineEntry;
  /** 本次写入的通知（呼叫、报平安） */
  notification?: Notification;
  /** step、arrived（乘车日）：推进的是第几段、推进后的步骤下标 */
  legIndex?: number;
  step?: number;
  /** 本次操作后本程是否结束、整趟行程是否结束 */
  legEnded?: boolean;
  tripEnded: boolean;
}

function consentText(who: string, consent: boolean | undefined): string {
  if (consent === true) return '已同意共享位置，陪行步骤会按位置自动前进';
  if (consent === false) return `不共享位置，每到一步由${who}点“我到了”确认`;
  return '还没有选择是否共享位置';
}

/** 第 n/6 步「进站」或 本段行程已完成 */
function stepText(who: string, card: TripCard, legIndex: number): string {
  const leg = card.legs[legIndex]!;
  const total = leg.steps.length;
  if (leg.current >= total) return `${who}本段行程已完成`;
  return `${who}已到第 ${leg.current + 1}/${total} 步「${leg.steps[leg.current]?.title ?? ''}」`;
}

/** 各操作的结果（action、resolved、tripEnded 由 applyElderAction 补上） */
type ActionPart = Omit<ElderActionResult, 'action' | 'resolved' | 'tripEnded'>;

function advanceStep(draft: DemoState, card: TripCard, legIndex: number, at: string, who: string): ActionPart {
  const leg = card.legs[legIndex];
  if (!leg) throw new HttpError(400, `legIndex 超出范围：行程卡共有 ${card.legs.length} 段`);
  if (leg.current >= leg.steps.length) return { changed: false, legIndex, step: leg.current };
  leg.current += 1;
  const entry = appendTimeline(draft, { at, text: stepText(who, card, legIndex), source: 'elder' });
  return { changed: true, entry, legIndex, step: leg.current };
}

/** 默认推进的那段：现在卡片上的那段，没有时为第一段还没走完的 */
function defaultLegIndex(card: TripCard, now: NowCard): number {
  if (now.kind === 'travel' && now.legIndex !== undefined) return now.legIndex;
  const i = currentLegIndex(card);
  if (i < 0) throw new HttpError(409, '行程卡没有陪行步骤');
  return i;
}

/** 通过事件模块执行（与演示控制条的事件同一套逻辑），返回本次的时间线和新通知 */
function viaEvent(draft: DemoState, event: DemoEvent, options: ApplyEventOptions): ActionPart {
  const before = draft.notifications.length;
  const legBefore = draft.tripCard ? arrivalLegOf(draft.tripCard)?.endedAt : undefined;
  const { entry } = applyEvent(draft, event, 'elder', options);
  const notification = draft.notifications.slice(before)[0];
  const legAfter = draft.tripCard ? arrivalLegOf(draft.tripCard)?.endedAt : undefined;
  return { changed: true, entry, ...(notification ? { notification } : {}), legEnded: legBefore === undefined && legAfter !== undefined };
}

/** 游玩日的“我到了”：现在卡片上的景点 → 当天下一个还没到的景点 → 返回酒店 */
function tourArrival(card: TripCard, now: NowCard, at: string): DemoEvent | undefined {
  const date = now.date ?? dateOf(at);
  const progress = card.dayProgress?.find((p) => p.date === date);
  const slot = now.slotIndex !== undefined ? card.days.find((d) => d.date === date)?.slots[now.slotIndex] : undefined;
  const attraction = (id: string | undefined): DemoEvent => ({ type: 'attraction', ...(id ? { attractionId: id } : {}) });
  if (slot?.kind === 'attraction' && !attractionArrived(progress, slot)) return attraction(slot.attractionId);
  if (slot && (slot.kind === 'hotel' || slot.kind === 'rest')) return progress?.backHotelAt ? undefined : { type: 'hotel' };
  const next = attractionSlotsOf(card, date).find((s) => !attractionArrived(progress, s));
  if (next) return attraction(next.attractionId);
  return progress?.backHotelAt ? undefined : { type: 'hotel' };
}

/**
 * 执行一个长辈操作（在 store.update 的修改函数中调用；抛错时状态不变）。
 * 没有行程卡 409，提醒不存在 404，legIndex 超出范围 400。
 */
export function applyElderAction(draft: DemoState, action: ElderAction, options: ApplyEventOptions = {}): ElderActionResult {
  registerElderEventHandlers();
  const card = draft.tripCard;
  if (!card) throw new HttpError(409, '还没有行程卡');
  const at = demoNow(draft.clock, options.realNowMs ?? Date.now());
  const who = primaryElderTitle(draft);
  const done = (resolved: ResolvedElderAction, r: ActionPart): ElderActionResult => ({
    action: action.action,
    resolved,
    ...r,
    tripEnded: card.tripEnded,
  });

  switch (action.action) {
    case 'open': {
      if (!card.delivered) throw new HttpError(409, '行程卡还没有送出');
      if (card.opened) return done('open', { changed: false });
      card.opened = true;
      const entry = appendTimeline(draft, { at, text: `${who}已打开行程卡，${consentText(who, card.locationConsent)}`, source: 'elder' });
      return done('open', { changed: true, entry });
    }

    case 'consent': {
      if (card.opened && card.locationConsent === action.agree) return done('consent', { changed: false });
      const first = !card.opened;
      card.opened = true;
      card.locationConsent = action.agree;
      const text = first
        ? `${who}已打开行程卡，${consentText(who, action.agree)}`
        : action.agree
          ? `${who}同意共享位置，陪行步骤会按位置自动前进`
          : `${who}不共享位置，每到一步由${who}点“我到了”确认`;
      const entry = appendTimeline(draft, { at, text, source: 'elder' });
      return done('consent', { changed: true, entry });
    }

    case 'step': {
      const now = selectNowCard(draft, at);
      const legIndex = action.legIndex ?? defaultLegIndex(card, now);
      return done('step', advanceStep(draft, card, legIndex, at, who));
    }

    case 'ack': {
      const reminder = card.reminders.find((r) => r.id === action.reminderId);
      if (!reminder) throw new HttpError(404, `没有这条提醒：${action.reminderId}`);
      if (reminder.status === 'acked') return done('ack', { changed: false });
      if (reminder.status !== 'shown') {
        throw new HttpError(409, reminder.status === 'skipped' ? '这条提醒已跳过' : '这条提醒还没到时间');
      }
      reminder.status = 'acked';
      const entry = appendTimeline(draft, { at, text: `${who}已确认：${reminder.mandarin}`, source: 'elder' });
      return done('ack', { changed: true, entry });
    }

    case 'call': {
      const notification = appendNotification(draft, { kind: CALL_NOTIFICATION_KIND, text: `${who}正在呼叫你`, at });
      return done('call', { changed: true, notification });
    }

    case 'met': {
      if (!draft.plan?.pickup) throw new HttpError(409, '方案里没有接站安排');
      const leg = arrivalLegOf(card);
      if (!leg) throw new HttpError(409, '行程卡没有大交通');
      if (leg.metAt) return done('met', { changed: false });
      return done('met', viaEvent(draft, { type: 'met' }, options));
    }

    case 'hotel': {
      const now = selectNowCard(draft, at);
      const tourDay = now.kind === 'tour' || now.kind === 'free';
      const leg = arrivalLegOf(card);
      if (!tourDay && draft.plan?.hotel && leg && !leg.checkinAt) return done('checkin', viaEvent(draft, { type: 'checkin' }, options));
      // 乘车日已经入住：重复点击不再报平安
      if (!tourDay && leg?.checkinAt && dateOf(leg.checkinAt) === dateOf(at)) return done('checkin', { changed: false });
      return done('hotel', viaEvent(draft, { type: 'hotel' }, options));
    }

    case 'arrived': {
      const now = selectNowCard(draft, at);
      if (now.kind === 'travel') return done('step', advanceStep(draft, card, defaultLegIndex(card, now), at, who));
      if (now.kind === 'tour') {
        const event = tourArrival(card, now, at);
        if (!event) throw new HttpError(409, '今天的安排都已经确认过了');
        return done(event.type === 'attraction' ? 'attraction' : 'hotel', viaEvent(draft, event, options));
      }
      if (now.kind === 'afterTravel') {
        throw new HttpError(409, '现在没有要确认到达的步骤：见到接站的人请用 met，到了酒店请用 hotel');
      }
      throw new HttpError(409, '现在没有要确认到达的地方');
    }
  }
}
