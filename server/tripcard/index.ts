// 行程卡（design.md 组件 8）：模拟支付成功后编译行程卡，写入 state.tripCard，
// 再在后台把播报内容改写成长辈的方言并预合成语音（pipeline.ts）。送出行程卡在任务 5.5 完成。
import { demoNow } from '../../shared/clock';
import { onOrderPaid, type OrderPaidEvent } from '../orders';
import { compileTripCard } from './compile';
import { processTripCard } from './pipeline';

export * from './compile';
export * from './dialect';
export * from './pipeline';

/**
 * 处理一次支付成功：用事件里的 ctx 编译行程卡并写入状态（delivered、opened、tripEnded 为 false，compiled 两项为 false），
 * 然后在后台开始方言改写和语音预合成（不等待，不阻塞支付接口）。
 * 状态中的订单已经不是这一单（如支付后马上一键重置）时什么都不做。
 */
export function handleOrderPaid(event: OrderPaidEvent): void {
  const { ctx, order, plan, request } = event;
  if (ctx.store.get().order?.id !== order.id) return;
  ctx.store.update((d) => {
    if (d.order?.id !== order.id) return;
    d.tripCard = compileTripCard({
      order,
      plan,
      request,
      profile: d.profile,
      dataset: ctx.dataset,
      now: demoNow(d.clock, Date.now()),
    });
  });
  // processTripCard 不会抛出，出错只记日志
  void processTripCard(ctx, order.id);
}

let unregister: (() => void) | undefined;

/**
 * 注册“支付成功 → 编译行程卡”的监听。监听是进程级的（订单模块只有一份监听列表），
 * 多次调用（如测试中创建多个应用）只注册一次；返回取消注册的函数。
 */
export function registerTripCardCompiler(): () => void {
  if (!unregister) {
    const off = onOrderPaid(handleOrderPaid);
    unregister = () => {
      off();
      unregister = undefined;
    };
  }
  return unregister;
}
