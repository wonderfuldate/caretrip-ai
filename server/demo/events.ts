// 事件模拟器（design.md 组件 4，需求 14.3、14.4、18.2、20.3、20.4）。
// 演示中的位置、晚点、到站、会合、入住等事件都由这里产生，不调用设备的真实定位。
// - applyEvent 在 store.update 的修改函数中调用：先写一条时间线（标明来源），再调用已注册的处理函数。
// - 来源：演示控制条触发为 demo，长辈操作为 elder；位置事件一律记为 location。
// - location 只在长辈同意共享位置（tripCard.locationConsent === true）时推进陪行步骤：
//   当前步骤只增不减，不超过该段的步骤数；未同意时只记录，不推进（Property 10）。
// - 其他事件的业务处理（会合与入住 6.1、晚点 6.6 等）由后续任务用 registerEventHandler 注册，这里只给默认的时间线文字。
//   处理函数在同一个修改函数里执行，抛错时整个事件不生效（状态不变）。
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import type { IsoStr } from '../../shared/time';
import type { DemoState, LegGuide, TimelineEntry, TripCard } from '../../shared/types';
import { HttpError } from '../http/router';
import { appendTimeline, primaryElderTitle, type TimelineSource } from './timeline';

export const DEMO_EVENT_TYPES = ['location', 'delay', 'arriving', 'met', 'checkin', 'attraction', 'hotel'] as const;
export type DemoEventType = (typeof DEMO_EVENT_TYPES)[number];

const LegIndex = z.number().int().min(0, 'legIndex 不能小于 0').optional();

/** 事件参数校验（POST /api/demo/event 的请求体） */
export const DemoEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('location'),
    /** 第几段行程（tripCard.legs 的下标），默认为第一段还没走完的 */
    legIndex: LegIndex,
    /** 到达的陪行步骤下标：0 出门 … 5 出站（或取行李出站），6 表示本段完成；超过步骤数时按步骤数处理 */
    step: z.number().int().min(0, 'step 不能小于 0'),
  }),
  z.strictObject({
    type: z.literal('delay'),
    legIndex: LegIndex,
    /** 晚点或延误的分钟数 */
    minutes: z.number().int().min(1, '晚点分钟数至少为 1').max(24 * 60, '晚点分钟数不能超过 1440'),
  }),
  z.strictObject({ type: z.literal('arriving'), legIndex: LegIndex }),
  z.strictObject({ type: z.literal('met') }),
  z.strictObject({ type: z.literal('checkin') }),
  z.strictObject({ type: z.literal('attraction'), attractionId: z.string().min(1).optional() }),
  z.strictObject({ type: z.literal('hotel') }),
]);

export type DemoEvent = z.infer<typeof DemoEventSchema>;
export type DemoEventOf<T extends DemoEventType> = Extract<DemoEvent, { type: T }>;

export interface EventHandlerContext<T extends DemoEventType = DemoEventType> {
  event: DemoEventOf<T>;
  /** applyEvent 收到的来源（位置事件的时间线来源固定为 location） */
  source: TimelineSource;
  /** 事件发生的演示时间 */
  at: IsoStr;
  /** 已写入的时间线条目，处理函数可以改它的文字 */
  entry: TimelineEntry;
  /** 仅 location：是否推进了陪行步骤 */
  advanced: boolean;
}

/** 事件处理函数：在 store.update 的修改函数中执行，可以修改 draft */
export type EventHandler<T extends DemoEventType = DemoEventType> = (draft: DemoState, ctx: EventHandlerContext<T>) => void;

/** 注册表内部的存储类型：按 type 分组，调用时 event 一定是该类型 */
type StoredHandler = (draft: DemoState, ctx: EventHandlerContext) => void;
const handlers = new Map<DemoEventType, StoredHandler[]>();

/** 注册某类事件的处理函数（按注册顺序执行），返回取消注册的函数 */
export function registerEventHandler<T extends DemoEventType>(type: T, handler: EventHandler<T>): () => void {
  const stored = handler as unknown as StoredHandler;
  const list = handlers.get(type) ?? [];
  list.push(stored);
  handlers.set(type, list);
  return () => {
    const current = handlers.get(type);
    const i = current?.indexOf(stored) ?? -1;
    if (current && i >= 0) current.splice(i, 1);
  };
}

export interface ApplyEventOptions {
  /** 真实时间（毫秒），默认 Date.now()；用于计算事件的演示时间 */
  realNowMs?: number;
}

export interface AppliedEvent {
  entry: TimelineEntry;
  /** 仅 location：是否推进了陪行步骤 */
  advanced: boolean;
  /** location、delay、arriving 作用的行程段下标（没有行程卡或没有行程段时为 undefined） */
  legIndex?: number;
}

/** 默认的行程段：第一段还没走完的；都走完了取最后一段；没有行程段时为 -1 */
export function currentLegIndex(card: Pick<TripCard, 'legs'>): number {
  if (card.legs.length === 0) return -1;
  const i = card.legs.findIndex((l) => l.current < l.steps.length);
  return i >= 0 ? i : card.legs.length - 1;
}

function resolveLeg(card: TripCard, legIndex: number | undefined): { index: number; leg: LegGuide } | undefined {
  if (legIndex === undefined) {
    const index = currentLegIndex(card);
    return index >= 0 ? { index, leg: card.legs[index]! } : undefined;
  }
  const leg = card.legs[legIndex];
  if (!leg) throw new HttpError(400, `legIndex 超出范围：行程卡共有 ${card.legs.length} 段`);
  return { index: legIndex, leg };
}

/** 第 n/6 步「进站」或 本段完成 */
function stepLabel(leg: LegGuide, step: number): string {
  const total = leg.steps.length;
  if (step >= total) return '本段完成';
  return `第 ${step + 1}/${total} 步「${leg.steps[step]?.title ?? ''}」`;
}

/** 车次或航班号（从方案中按 legId 找），找不到时为空 */
function productOf(draft: DemoState, leg: LegGuide | undefined): string {
  if (!leg) return '';
  return draft.plan?.legs.find((l) => l.id === leg.legId)?.productId ?? '';
}

function applyLocation(draft: DemoState, event: DemoEventOf<'location'>, who: string): Omit<AppliedEvent, 'entry'> & { text: string } {
  const card = draft.tripCard;
  if (!card) return { text: `收到位置事件，但还没有行程卡，未推进`, advanced: false };
  const resolved = resolveLeg(card, event.legIndex);
  if (!resolved) return { text: '收到位置事件，但行程卡没有陪行步骤，未推进', advanced: false };
  const { index, leg } = resolved;
  const target = Math.min(event.step, leg.steps.length);
  const label = stepLabel(leg, target);
  if (card.locationConsent !== true) {
    return { text: `收到位置（${label}），但${who}未共享位置，未推进`, advanced: false, legIndex: index };
  }
  if (target <= leg.current) {
    return { text: `收到位置（${label}），${who}已在这一步或之后，步骤不变`, advanced: false, legIndex: index };
  }
  leg.current = target;
  const text = target >= leg.steps.length ? `${who}本段行程已完成` : `${who}已到${label}`;
  return { text, advanced: true, legIndex: index };
}

/**
 * 处理一个事件（在 store.update 的修改函数中调用）：写时间线、推进位置步骤、调用已注册的处理函数。
 * legIndex 超出范围时抛出 HttpError(400)，状态不变。
 */
export function applyEvent(draft: DemoState, event: DemoEvent, source: TimelineSource, options: ApplyEventOptions = {}): AppliedEvent {
  const at = demoNow(draft.clock, options.realNowMs ?? Date.now());
  const who = primaryElderTitle(draft);
  let text: string;
  let advanced = false;
  let legIndex: number | undefined;

  switch (event.type) {
    case 'location': {
      const r = applyLocation(draft, event, who);
      ({ text, advanced } = r);
      legIndex = r.legIndex;
      break;
    }
    case 'delay':
    case 'arriving': {
      const resolved = draft.tripCard ? resolveLeg(draft.tripCard, event.legIndex) : undefined;
      legIndex = resolved?.index;
      const product = productOf(draft, resolved?.leg);
      const prefix = product ? `${product} ` : '';
      if (event.type === 'delay') {
        const what = resolved?.leg.mode === 'flight' ? '航班延误' : '列车晚点';
        text = `${prefix}${what} ${event.minutes} 分钟`;
      } else {
        text = `${prefix}即将到站，${who}准备下车`;
      }
      break;
    }
    case 'met':
      text = `${who}已和${draft.plan?.pickup?.name ?? '接站人'}会合`;
      break;
    case 'checkin':
      text = `${who}已入住酒店`;
      break;
    case 'attraction': {
      const id = event.attractionId;
      const slot = id ? draft.tripCard?.days.flatMap((d) => d.slots).find((s) => s.attractionId === id) : undefined;
      text = `${who}已到达${slot?.text ?? id ?? '景点'}`;
      break;
    }
    case 'hotel':
      text = `${who}已返回酒店`;
      break;
  }

  const entrySource: TimelineSource = event.type === 'location' ? 'location' : source;
  const entry = appendTimeline(draft, { at, text, source: entrySource });
  const list = handlers.get(event.type) ?? [];
  for (const handler of [...list]) handler(draft, { event, source, at, entry, advanced });
  return { entry, advanced, ...(legIndex !== undefined ? { legIndex } : {}) };
}
