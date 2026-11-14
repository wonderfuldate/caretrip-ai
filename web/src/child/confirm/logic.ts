// 确认、模拟支付和送出页的纯逻辑（任务 9.3；需求 8.1～8.4、9.1、9.2、9.4）。
// 分项价格和子订单都用 shared/order.ts 的 buildSubOrders / orderSummary，确认页预览的分组与支付后的子订单一致（Property 7）。
import { buildSubOrders, formatYuan, orderSummary } from '../../../../shared/order';
import { dateLabel, monthDayText } from '../../../../shared/text';
import { dateOf, diffDays, isValidIso, timeOf } from '../../../../shared/time';
import { dialectName, eldersTitle } from '../../../../shared/trip-request';
import type {
  DemoState,
  Leg,
  PickupMessage,
  Plan,
  SubOrder,
  SubOrderCategory,
  TripCardCompiled,
  TripRequest,
} from '../../../../shared/types';

/** 文字留言最多 100 字（按码点计，表情算 1 个字；与 server/tripcard/send.ts 相同） */
export const MESSAGE_MAX_CHARS = 100;
/** 语音留言最长 30 秒 */
export const VOICE_MAX_SEC = 30;
/** 语音留言最短 1 秒（太短多半是误触） */
export const VOICE_MIN_SEC = 1;

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** ¥9031、¥1862.49 */
export const yuan = (amount: number): string => `¥${formatYuan(amount)}`;

// ---------------------------------------------------------------------------
// 留言
// ---------------------------------------------------------------------------

/** 字数（按码点，表情算 1 个） */
export function charCount(text: string): number {
  return [...text].length;
}

export interface MessageCheck {
  /** 去掉首尾空白后的字数（服务端同样先去空白再计数） */
  count: number;
  empty: boolean;
  /** 超过 100 字 */
  over: boolean;
}

export function checkMessage(text: string): MessageCheck {
  const count = charCount(text.trim());
  return { count, empty: count === 0, over: count > MESSAGE_MAX_CHARS };
}

export type MessageMode = 'text' | 'voice';

/** POST /api/tripcard/send 的请求体：按当前 Tab 只带一种留言；没有内容时为 {}（不留言） */
export function sendBodyOf(mode: MessageMode, text: string, audioUrl?: string): { text?: string; audioUrl?: string } {
  if (mode === 'text') {
    const t = text.trim();
    return t !== '' ? { text: t } : {};
  }
  return audioUrl ? { audioUrl } : {};
}

/** 主按钮上方的说明：这次会附上哪种留言 */
export function messageSummary(mode: MessageMode, text: string, voiceSec?: number): string {
  if (mode === 'text') {
    const c = checkMessage(text);
    if (c.empty) return '不留言也可以直接送出';
    return c.over ? `文字留言超过 ${MESSAGE_MAX_CHARS} 字，请删减后再送出` : `将附上文字留言（${c.count} 字）`;
  }
  return voiceSec !== undefined ? `将附上语音留言（${Math.max(1, Math.round(voiceSec))} 秒）` : '还没有录音，不留言也可以直接送出';
}

/** 留言示例：演示故事的留言（有时）放第一句，再补一句默认的，最多 2 句，去重 */
export function messageExamples(who: string, sampleText?: string): string[] {
  const list = [sampleText?.trim(), `${who}，路上慢慢走，不着急，玩得开心`, `${who}，有事随时打给我，我一直都在`]
    .filter((s): s is string => !!s && checkMessage(s).count > 0 && !checkMessage(s).over);
  return [...new Set(list)].slice(0, 2);
}

/** 秒数显示：0:07、0:30 */
export function secondsText(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// 称呼、日期
// ---------------------------------------------------------------------------

/** 出行长辈的合称（如 爸妈），用于“给爸妈留句话”“送给爸妈” */
export function eldersTitleOf(state: Pick<DemoState, 'request'>): string {
  return eldersTitle(state.request?.elders ?? []);
}

/** 10月26日 20:15；不是合法时间时原样返回 */
export function dateTimeText(iso: string): string {
  if (!isValidIso(iso)) return iso;
  return `${monthDayText(dateOf(iso))} ${timeOf(iso)}`;
}

/** 行程日期：10月28日 周三 – 11月1日 周日 · 共 5 天 */
export function tripDatesText(plan: Pick<Plan, 'legs'>, request?: Pick<TripRequest, 'departDate' | 'returnDate'>): string {
  const first = plan.legs[0];
  const last = plan.legs.length > 1 ? plan.legs[plan.legs.length - 1] : undefined;
  const start = request?.departDate ?? (first ? dateOf(first.departAt) : undefined);
  const end = request?.returnDate ?? (last ? dateOf(last.arriveAt) : undefined);
  if (!start) return '';
  if (!end || end === start) return `${dateLabel(start)} · 1 天`;
  return `${dateLabel(start)} – ${dateLabel(end)} · 共 ${diffDays(end, start) + 1} 天`;
}

/** 大交通的时间：10月28日 08:10 → 15:48（跨天时到达加 +1） */
export function legTimeText(leg: Pick<Leg, 'departAt' | 'arriveAt'>): string {
  const days = diffDays(dateOf(leg.arriveAt), dateOf(leg.departAt));
  return `${monthDayText(dateOf(leg.departAt))} ${timeOf(leg.departAt)} → ${timeOf(leg.arriveAt)}${days > 0 ? ` +${days}` : ''}`;
}

export const MODE_NAMES: Readonly<Record<Leg['mode'], string>> = { train: '高铁', flight: '飞机' };

// ---------------------------------------------------------------------------
// 分项价格、子订单
// ---------------------------------------------------------------------------

export interface PriceGroup {
  category: SubOrderCategory;
  categoryName: string;
  /** 如 2 张、1 个订单（4 晚 × 1 间）、4 项 */
  countText: string;
  /** 该品类的子订单个数 */
  orders: number;
  qty: number;
  /** 品类小计 */
  amount: number;
  items: SubOrder[];
}

export interface PriceGroups {
  groups: PriceGroup[];
  /** 子订单个数 */
  orders: number;
  /** 子订单金额之和 */
  total: number;
}

/** 子订单按品类分组（顺序见 SUB_ORDER_CATEGORIES），每组带小计和数量 */
export function groupSubOrders(subOrders: readonly SubOrder[]): PriceGroups {
  const summary = orderSummary(subOrders);
  return {
    groups: summary.rows.map((row) => ({ ...row, items: subOrders.filter((s) => s.category === row.category) })),
    orders: summary.orders,
    total: summary.total,
  };
}

/** 确认页的分项价格：按方案预览将要生成的子订单（与支付后的子订单一一对应） */
export function planPriceGroups(plan: Pick<Plan, 'legs' | 'hotel' | 'lineItems'>): PriceGroups {
  return groupSubOrders(buildSubOrders(plan));
}

/** 一个子订单的数量：2 张、4 晚 × 1 间、1 次、1 份 */
export function subOrderQtyText(sub: Pick<SubOrder, 'category' | 'qty' | 'nights' | 'rooms'>): string {
  switch (sub.category) {
    case 'train':
    case 'flight':
    case 'ticket':
    case 'aid':
      return `${sub.qty} 张`;
    case 'hotel':
      return sub.nights !== undefined && sub.rooms !== undefined ? `${sub.nights} 晚 × ${sub.rooms} 间` : `${sub.qty} 间夜`;
    case 'service':
    case 'car':
      return `${sub.qty} 次`;
    case 'aiService':
      return `${sub.qty} 份`;
  }
}

/** 单价 × 数量：¥468 × 2；数量为 1 时只写单价 */
export function unitPriceText(sub: Pick<SubOrder, 'unitPrice' | 'qty'>): string {
  return sub.qty === 1 ? yuan(sub.unitPrice) : `${yuan(sub.unitPrice)} × ${sub.qty}`;
}

/** 服务所在车站对应的那段大交通的日期（从这里出发用出发日期，到达这里用到达日期） */
function stationDate(plan: Pick<Plan, 'legs'>, stationId: string): string | undefined {
  for (const leg of plan.legs) {
    if (leg.fromId === stationId) return dateOf(leg.departAt);
    if (leg.toId === stationId) return dateOf(leg.arriveAt);
  }
  return undefined;
}

/** 子订单的使用日期：大交通的出发时间、酒店的入住和退房、门票的游玩日、服务所在那天、接站时间；AI 陪行服务为“全程” */
export function subOrderWhen(
  sub: Pick<SubOrder, 'category' | 'refId' | 'date'>,
  plan?: Pick<Plan, 'legs' | 'hotel' | 'services' | 'pickup'>,
): string | undefined {
  switch (sub.category) {
    case 'train':
    case 'flight': {
      const leg = plan?.legs.find((l) => l.mode === sub.category && l.productId === sub.refId);
      return leg ? `${dateTimeText(leg.departAt)} 出发` : undefined;
    }
    case 'hotel': {
      const h = plan?.hotel;
      return h && h.hotelId === sub.refId ? `${monthDayText(h.checkIn)} 入住 – ${monthDayText(h.checkOut)} 退房` : undefined;
    }
    case 'ticket':
    case 'aid':
      return sub.date ? dateLabel(sub.date) : undefined;
    case 'service': {
      const s = plan?.services.find((x) => x.id === sub.refId);
      const date = s && plan ? stationDate(plan, s.stationId) : undefined;
      return date ? dateLabel(date) : undefined;
    }
    case 'car': {
      const p = plan?.pickup;
      return p && p.serviceId === sub.refId ? `${dateTimeText(p.meetAt)} 接站` : undefined;
    }
    case 'aiService':
      return '全程';
  }
}

// ---------------------------------------------------------------------------
// 预算
// ---------------------------------------------------------------------------

export type BudgetCompare =
  | { kind: 'none' }
  | { kind: 'within'; budget: number; left: number }
  | { kind: 'over'; budget: number; over: number };

/** 合计与预算对比（没有预算时为 none） */
export function compareBudget(total: number, budget?: number): BudgetCompare {
  if (budget === undefined || !Number.isFinite(budget) || budget <= 0) return { kind: 'none' };
  return total > budget ? { kind: 'over', budget, over: round2(total - budget) } : { kind: 'within', budget, left: round2(budget - total) };
}

// ---------------------------------------------------------------------------
// 行程卡的后台处理进度（送出前显示）
// ---------------------------------------------------------------------------

export interface ProgressLine {
  label: string;
  /** waiting 还没开始；running 进行中；done 已完成 */
  status: 'waiting' | 'running' | 'done';
  text: string;
  /** 0～1；不知道总数时为 undefined */
  ratio?: number;
}

/** 方言改写、语音合成两行进度 */
export function tripCardProgress(compiled: TripCardCompiled | undefined, dialect = 'yue'): ProgressLine[] {
  const name = dialectName(dialect);
  const c: TripCardCompiled = compiled ?? { dialectDone: false, audioDone: false };
  const ratio = (ready?: number, total?: number) =>
    total !== undefined && total > 0 ? Math.min(1, Math.max(0, (ready ?? 0) / total)) : undefined;

  let dialectLine: ProgressLine;
  if (!c.dialectDone) {
    dialectLine = { label: `${name}改写`, status: 'running', text: `正在把行程说明改写成${name}…` };
  } else if (c.dialectTotal !== undefined) {
    const ready = c.dialectReady ?? c.dialectTotal;
    const rest = c.dialectTotal - ready;
    dialectLine =
      ready === 0 && c.dialectTotal > 0
        ? { label: `${name}改写`, status: 'done', text: `暂时没能改写成${name}，先用普通话原文`, ratio: 1 }
        : {
            label: `${name}改写`,
            status: 'done',
            text: `已完成 ${ready}/${c.dialectTotal} 条${rest > 0 ? `，${rest} 条先用普通话` : ''}`,
            ratio: 1,
          };
  } else {
    dialectLine = { label: `${name}改写`, status: 'done', text: '已完成', ratio: 1 };
  }

  let audioLine: ProgressLine;
  if (c.audioDone) {
    const failed = c.audioFailed ?? 0;
    audioLine = {
      label: '语音合成',
      status: 'done',
      text:
        c.audioTotal !== undefined
          ? `已完成 ${c.audioReady ?? c.audioTotal - failed}/${c.audioTotal} 条${failed > 0 ? `，${failed} 条播放时再合成` : ''}`
          : '已完成',
      ratio: 1,
    };
  } else if (c.audioTotal !== undefined) {
    const r = ratio(c.audioReady, c.audioTotal);
    audioLine = {
      label: '语音合成',
      status: 'running',
      text: `正在合成 ${c.audioReady ?? 0}/${c.audioTotal} 条`,
      ...(r !== undefined ? { ratio: r } : {}),
    };
  } else {
    audioLine = { label: '语音合成', status: 'waiting', text: c.dialectDone ? '准备中…' : `等${name}改写完成后开始` };
  }
  return [dialectLine, audioLine];
}

// ---------------------------------------------------------------------------
// 接站人消息、错误提示
// ---------------------------------------------------------------------------

/** 已发给接站人的消息，最新的在前（晚点推后接站的更新消息排在最上面） */
export function sortedPickupMessages(list: readonly PickupMessage[]): PickupMessage[] {
  return list
    .map((m, i) => ({ m, i }))
    .sort((a, b) => {
      const ta = isValidIso(a.m.at) ? Date.parse(a.m.at) : 0;
      const tb = isValidIso(b.m.at) ? Date.parse(b.m.at) : 0;
      return tb - ta || b.i - a.i;
    })
    .map((x) => x.m);
}

/** 模拟支付失败时给子女看的话：重复支付（409 已经下过单）不再显示为错误 */
export function payErrorText(status: number, message: string): { text: string; alreadyPaid: boolean } {
  if (status === 409 && message.includes('已经下过单')) {
    return { text: '这份套餐已经支付过了，不会重复扣款，正在为你打开送出页…', alreadyPaid: true };
  }
  if (status === 0 && message) return { text: `${message}（不会产生扣款）`, alreadyPaid: false };
  return { text: message || '支付没有成功，请再试一次', alreadyPaid: false };
}

/** 送出失败时给子女看的话：已经送出（409）时说明不用再送 */
export function sendErrorText(status: number, message: string): { text: string; alreadySent: boolean } {
  if (status === 409 && message.includes('已经送出')) return { text: '行程卡已经送出了，不用再送一次', alreadySent: true };
  return { text: message || '送出没有成功，请再试一次', alreadySent: false };
}
