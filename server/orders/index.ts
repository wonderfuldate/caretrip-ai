// 订单服务（design.md 组件 8 的 OrderService；需求 8.2、8.3）。
// 模拟支付：不发生任何真实扣款，只在状态中写入一份“已支付”的订单和按品类生成的子订单。
// 子订单的生成和汇总是前后端共用的纯函数（shared/order.ts），这里一并导出。
import { randomInt } from 'node:crypto';
import { dateOf } from '../../shared/time';
import { buildSubOrders } from '../../shared/order';
import type { DemoState, Order, Plan, TripRequest } from '../../shared/types';
import type { AppContext } from '../app';

export {
  buildSubOrders,
  formatYuan,
  orderSummary,
  sumSubOrders,
  SUB_ORDER_CATEGORIES,
  SUB_ORDER_CATEGORY_NAMES,
  type OrderSummary,
  type OrderSummaryRow,
} from '../../shared/order';

/** 订单号前缀 */
export const ORDER_ID_PREFIX = 'TC';

/** 订单号：前缀 + 演示日期（YYYYMMDD）+ 4 位序号，如 TC202610260042 */
export function formatOrderId(paidAt: string, serial: number): string {
  const n = ((Math.trunc(serial) % 10000) + 10000) % 10000;
  return `${ORDER_ID_PREFIX}${dateOf(paidAt).replaceAll('-', '')}${String(n).padStart(4, '0')}`;
}

/** 随机的 4 位序号 */
export function randomOrderSerial(): number {
  return randomInt(0, 10000);
}

export interface CreateOrderInput {
  plan: Pick<Plan, 'legs' | 'hotel' | 'lineItems' | 'total'>;
  packageType: TripRequest['packageType'];
  packageName: string;
  /** 支付时的演示时间 ISO */
  paidAt: string;
  /** 订单号后 4 位，默认随机 */
  serial?: number;
}

/** 生成已支付的订单：子订单由方案分项生成，合计取方案合计（与子订单金额之和相等） */
export function createOrder(input: CreateOrderInput): Order {
  return {
    id: formatOrderId(input.paidAt, input.serial ?? randomOrderSerial()),
    status: 'paid',
    paidAt: input.paidAt,
    total: input.plan.total,
    packageType: input.packageType,
    packageName: input.packageName,
    subOrders: buildSubOrders(input.plan),
  };
}

/** 规划助手是否正在调整方案（planning 字段由规划对话模块写入，可能还不存在） */
export function planningBusy(state: DemoState): boolean {
  return (state as { planning?: { busy?: boolean } }).planning?.busy === true;
}

// ---------------------------------------------------------------------------
// 支付成功的监听（任务 5.3 注册：生成行程卡）
// ---------------------------------------------------------------------------

export interface OrderPaidEvent {
  order: Order;
  plan: Plan;
  request: TripRequest;
  /** 收到支付的应用上下文。监听请用它，而不是注册时捕获的 ctx（测试中可能同时有多个应用） */
  ctx: AppContext;
}

export type OrderPaidListener = (event: OrderPaidEvent) => void | Promise<void>;

const paidListeners = new Set<OrderPaidListener>();

/**
 * 注册“模拟支付成功”的监听，返回取消注册的函数。
 * 监听在订单写入状态之后同步调用，不等待它返回的 Promise；监听抛错或 Promise 失败只记录日志，不影响接口响应。
 */
export function onOrderPaid(listener: OrderPaidListener): () => void {
  paidListeners.add(listener);
  return () => {
    paidListeners.delete(listener);
  };
}

export function notifyOrderPaid(event: OrderPaidEvent): void {
  const report = (err: unknown) => event.ctx.logger.error('[xiaoxing] 模拟支付后的处理出错', err);
  for (const listener of [...paidListeners]) {
    try {
      const result = listener(event);
      if (result && typeof (result as Promise<void>).then === 'function') (result as Promise<void>).catch(report);
    } catch (err) {
      report(err);
    }
  }
}
