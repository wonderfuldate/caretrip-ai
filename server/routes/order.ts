// 模拟支付（需求 8.2、8.3；design.md 组件 8）。
// - POST /api/order/pay：按当前方案生成已支付的订单和子订单，追加一条时间线，再通知已注册的监听（任务 5.3 生成行程卡）。
//   不发生任何真实扣款；页面上的“模拟支付”提示由前端负责。
import { demoNow } from '../../shared/clock';
import type { Order, Plan, TripRequest } from '../../shared/types';
import type { AppContext } from '../app';
import { appendTimeline } from '../demo/timeline';
import { HttpError, type Router } from '../http/router';
import { createOrder, formatYuan, notifyOrderPaid, planningBusy } from '../orders';

export { onOrderPaid, type OrderPaidEvent, type OrderPaidListener } from '../orders';

export function register(router: Router, ctx: AppContext): void {
  const { store, dataset } = ctx;

  router.post('/api/order/pay', () => {
    const paid = store.update((d): { order: Order; plan: Plan; request: TripRequest } => {
      // 前置条件放在 update 中检查：抛错时状态不变
      if (!d.plan || !d.request) throw new HttpError(409, '还没有可以支付的方案，请先和 AI 把行程定下来');
      if (d.order) throw new HttpError(409, '已经下过单了');
      if (planningBusy(d)) throw new HttpError(409, 'AI 正在调整方案，请稍后再付款');

      const paidAt = demoNow(d.clock, Date.now());
      const packageType = d.request.packageType;
      const order = createOrder({
        plan: d.plan,
        packageType,
        packageName: dataset.getPackage(packageType)?.name ?? packageType,
        paidAt,
      });
      d.order = order;
      appendTimeline(d, { at: paidAt, text: `已模拟支付 ${formatYuan(order.total)} 元`, source: 'demo' });
      return { order, plan: d.plan, request: d.request };
    });
    notifyOrderPaid({ ...paid, ctx });
    return { ok: true, order: paid.order };
  });
}
