// 到达与报平安（需求 17.5、17.6、18.1、18.4～18.7）：与接站人会合、入住酒店、到达景点、返回酒店。
// 长辈操作（/api/elder/action 的 met、hotel、arrived）和演示控制条的事件（/api/demo/event）走同一套逻辑：
// 都调用 applyEvent，由这里注册的事件处理函数改写时间线文字、写报平安通知、更新进度、判断本程结束。
// - met：去程的接站人会合。报平安“爸妈已和张师傅会合，正在去酒店”；方案不含酒店时会合即本程结束。
// - checkin：入住酒店。报平安“爸妈已入住{酒店名}”，本程结束。
// - attraction：到达景点，记入当天进度（已出门、已到达的景点）。
// - hotel：游玩日返回酒店，记入当天进度，报平安“爸妈已回到酒店休息”。
// - 本程结束：写 leg.endedAt 和 tripCard.endNotice（“已经通知了女儿……”，语音由 notice.ts 在后台合成）；
//   只有最后一段大交通的本程结束时 tripEnded 才为 true——去程入住后还有游玩日和返程，现在卡片不能显示“旅途结束”。
// 会合和入住只对去程生效（接站和酒店都在目的地）；重复的会合或入住不再报平安。
// 处理函数在 store.update 的修改函数中同步执行，不调用模型和语音。
import { compareIso, dateOf } from '../../shared/time';
import { eldersTitle } from '../../shared/trip-request';
import type { DayProgress, DemoState, LegGuide, Notification, Slot, TripCard } from '../../shared/types';
import { registerEventHandler } from '../demo/events';

/** 报平安通知的 kind */
export const SAFE_NOTIFICATION_KIND = 'safe';
/** 长辈呼叫子女的通知 kind */
export const CALL_NOTIFICATION_KIND = 'call';

/** 追加一条未处理的通知（在 store.update 的修改函数中调用）。编号与时间线相同的写法：当前版本 + 本条序号 */
export function appendNotification(draft: DemoState, n: Omit<Notification, 'id' | 'handled'> & { handled?: boolean }): Notification {
  const full: Notification = { id: `nt-${draft.version + 1}-${draft.notifications.length + 1}`, handled: false, ...n };
  draft.notifications.push(full);
  return full;
}

/** 出行长辈的合称（如 爸妈），没有出行信息时为“长辈” */
export function eldersTitleOf(state: Pick<DemoState, 'request'>): string {
  return eldersTitle(state.request?.elders ?? []);
}

/** 子女的称呼（如 女儿），没有时为“孩子” */
export function childTitleOf(state: Pick<DemoState, 'request'>): string {
  return state.request?.childTitle?.trim() || '孩子';
}

/** 长辈的方言：行程卡主联系人的方言，取不到时为普通话 */
export function elderDialectOf(state: Pick<DemoState, 'request' | 'tripCard'>): string {
  const elders = state.request?.elders ?? [];
  const primary =
    elders.find((e) => e.id === state.tripCard?.primaryElderId) ?? elders.find((e) => e.isPrimary) ?? elders[0];
  return primary?.dialect ?? 'cmn';
}

/** 接站和入住所在的那段大交通：去程（没有去程时取第一段） */
export function arrivalLegOf(card: Pick<TripCard, 'legs'>): LegGuide | undefined {
  return card.legs.find((l) => l.direction === 'outbound') ?? card.legs[0];
}

/** 是否最后一段大交通（没有比它更晚出发的） */
function isLastLeg(card: TripCard, leg: LegGuide): boolean {
  return card.legs.every((l) => l.legId === leg.legId || compareIso(l.departAt, leg.departAt) <= 0);
}

/** 会合或入住说明已经出站：陪行步骤直接到本段完成（只增不减） */
function finishSteps(leg: LegGuide): void {
  if (leg.current < leg.steps.length) leg.current = leg.steps.length;
}

/** 某天的进度，没有时新建（按日期先后插入） */
export function dayProgressOf(card: TripCard, date: string): DayProgress {
  const list = (card.dayProgress ??= []);
  let p = list.find((x) => x.date === date);
  if (!p) {
    p = { date, attractions: [] };
    list.push(p);
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }
  return p;
}

/** 景点的名称：景点名，没有时用时间段文字 */
export const attractionNameOf = (s: Slot): string => s.attractionName ?? s.text;

/** 这个景点当天是否已经到达 */
export function attractionArrived(progress: DayProgress | undefined, slot: Slot): boolean {
  return (
    progress?.attractions.some((a) =>
      slot.attractionId ? a.attractionId === slot.attractionId : a.name === attractionNameOf(slot),
    ) ?? false
  );
}

/** 当天的景点时间段，按开始时间先后 */
export function attractionSlotsOf(card: TripCard, date: string): Slot[] {
  const day = card.days.find((d) => d.date === date);
  return (day?.slots ?? [])
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.kind === 'attraction')
    .sort((a, b) => (a.s.start < b.s.start ? -1 : a.s.start > b.s.start ? 1 : a.i - b.i))
    .map(({ s }) => s);
}

/** 事件里的景点：给了编号时先找当天、再找其他天的；没给时取当天第一个还没到达的景点 */
function findAttraction(card: TripCard, date: string, attractionId: string | undefined): Slot | undefined {
  const today = attractionSlotsOf(card, date);
  if (attractionId) {
    return (
      today.find((s) => s.attractionId === attractionId) ??
      card.days.flatMap((d) => d.slots).find((s) => s.kind === 'attraction' && s.attractionId === attractionId)
    );
  }
  const progress = card.dayProgress?.find((p) => p.date === date);
  return today.find((s) => !attractionArrived(progress, s));
}

/** 本程结束时对长辈说的话 */
export function endNoticeText(state: Pick<DemoState, 'request' | 'plan'>, how: 'checkin' | 'met'): string {
  const child = childTitleOf(state);
  const you = (state.request?.elders.length ?? 1) > 1 ? '你们' : '您';
  if (how === 'checkin') return `已经通知了${child}，${you}到酒店了，好好休息。`;
  return `已经通知了${child}，${you}和${state.plan?.pickup?.name ?? '接站的人'}会合了，路上慢慢来。`;
}

/**
 * 本程结束：写 leg.endedAt 和给长辈的方言话（先填普通话原文，ready 为 false，由 notice.ts 在后台改写并合成）；
 * 最后一段大交通结束时 tripEnded 为 true。已经结束的不再处理，返回 false。
 */
export function endLeg(draft: DemoState, leg: LegGuide, at: string, how: 'checkin' | 'met'): boolean {
  const card = draft.tripCard;
  if (!card || leg.endedAt) return false;
  leg.endedAt = at;
  if (isLastLeg(card, leg)) card.tripEnded = true;
  const mandarin = endNoticeText(draft, how);
  card.endNotice = { id: `end-${leg.legId}-${draft.version + 1}`, legId: leg.legId, at, mandarin, dialect: mandarin, ready: false };
  return true;
}

// ---------------------------------------------------------------------------
// 事件处理函数
// ---------------------------------------------------------------------------

let unregister: (() => void) | undefined;

/**
 * 注册会合、入住、到达景点和返回酒店的事件处理函数。处理函数是进程级的（事件模块只有一份注册表），
 * 多次调用只注册一次；返回取消注册的函数。
 */
export function registerElderEventHandlers(): () => void {
  if (unregister) return unregister;

  const offs = [
    registerEventHandler('met', (draft, { at, entry }) => {
      const leg = draft.tripCard ? arrivalLegOf(draft.tripCard) : undefined;
      if (!leg || leg.metAt) return;
      leg.metAt = at;
      finishSteps(leg);
      const who = eldersTitleOf(draft);
      const name = draft.plan?.pickup?.name ?? '接站人';
      const hotel = draft.plan?.hotel;
      const text = hotel
        ? leg.checkinAt
          ? `${who}已和${name}会合`
          : `${who}已和${name}会合，正在去酒店`
        : `${who}已和${name}会合，平安到达${draft.plan?.destination ?? leg.toName}`;
      entry.text = text;
      appendNotification(draft, { kind: SAFE_NOTIFICATION_KIND, text, at });
      if (!hotel) endLeg(draft, leg, at, 'met');
    }),

    registerEventHandler('checkin', (draft, { at, entry }) => {
      const leg = draft.tripCard ? arrivalLegOf(draft.tripCard) : undefined;
      if (!leg || leg.checkinAt) return;
      leg.checkinAt = at;
      finishSteps(leg);
      const text = `${eldersTitleOf(draft)}已入住${draft.plan?.hotel?.name ?? '酒店'}`;
      entry.text = text;
      appendNotification(draft, { kind: SAFE_NOTIFICATION_KIND, text, at });
      endLeg(draft, leg, at, 'checkin');
    }),

    registerEventHandler('attraction', (draft, { event, at, entry }) => {
      const card = draft.tripCard;
      if (!card) return;
      const date = dateOf(at);
      const slot = findAttraction(card, date, event.attractionId);
      const id = event.attractionId ?? slot?.attractionId;
      const name = slot ? attractionNameOf(slot) : (id ?? '景点');
      const progress = dayProgressOf(card, date);
      progress.leftAt ??= at;
      if (!progress.attractions.some((a) => (id ? a.attractionId === id : a.name === name))) {
        progress.attractions.push({ ...(id ? { attractionId: id } : {}), name, at });
      }
      entry.text = `${eldersTitleOf(draft)}已到达${name}`;
    }),

    registerEventHandler('hotel', (draft, { at, entry }) => {
      const card = draft.tripCard;
      if (!card) return;
      const progress = dayProgressOf(card, dateOf(at));
      progress.leftAt ??= at;
      progress.backHotelAt = at;
      const text = `${eldersTitleOf(draft)}已回到${draft.plan?.hotel ? '酒店' : '住处'}休息`;
      entry.text = text;
      appendNotification(draft, { kind: SAFE_NOTIFICATION_KIND, text, at });
    }),
  ];

  const off = () => {
    for (const f of offs) f();
    unregister = undefined;
  };
  unregister = off;
  return off;
}
