// 看护面板的处理操作：子女处理晚点 POST /api/care/delay-action（design.md 接口清单；逻辑见 server/elder/delay.ts）。
// 请求体：{ notificationId?, action: 'postponePickup' | 'rebook' | 'adjustDay' }；不给 notificationId 时处理最近一次晚点。
// 返回 { ok, version, action, changed, legIndex, delayMin, arriveAt, notification?, entry?, pickup?, pickupMessage?, plan?, delayNotice? }。
// 已经处理过的操作不修改状态（changed: false，版本号不变）；没有行程卡、没有晚点或操作不可用时 409，通知不存在 404，参数不对 400。
// 同时注册晚点事件的处理函数（演示控制条和事件模拟器的 delay 事件用它通知两端），并在后台为长辈端的晚点提示合成方言语音。
//
// 子女在看护面板点“知道了”：POST /api/care/notifications/:id/handled（呼叫、报平安、求助等通知标记为已处理）。
// 返回 { ok, version, changed, notification }；已处理过的返回 changed: false（版本号不变）；通知不存在 404。
// 只改 handled，不动通知上的操作按钮（晚点通知的操作仍通过 delay-action 执行）。
import type { AppContext } from '../app';
import { applyDelayAction, DelayActionSchema, registerDelayEventHandlers, startDelayNoticeSpeaker } from '../elder/delay';
import { HttpError, readJson, type Router } from '../http/router';

export function register(router: Router, ctx: AppContext): void {
  const { store } = ctx;
  registerDelayEventHandlers(ctx.dataset);
  startDelayNoticeSpeaker(ctx);

  router.post('/api/care/delay-action', async ({ req }) => {
    const body = DelayActionSchema.parse(await readJson(req));
    const realNowMs = Date.now();
    // 先在副本上试一次：没有变化时不修改状态；出错（409、404）时直接返回错误
    const probe = applyDelayAction(structuredClone(store.get()), body, { realNowMs });
    if (!probe.changed) return { ok: true, version: store.version, ...probe };
    const result = store.update((d) => applyDelayAction(d, body, { realNowMs }));
    return { ok: true, version: store.version, ...result };
  });

  router.post('/api/care/notifications/:id/handled', ({ params }) => {
    const id = params.id ?? '';
    const current = store.get().notifications.find((n) => n.id === id);
    if (!current) throw new HttpError(404, `没有这条通知：${id}`);
    if (current.handled) return { ok: true, version: store.version, changed: false, notification: current };
    const notification = store.update((d) => {
      const n = d.notifications.find((x) => x.id === id);
      if (!n) throw new HttpError(404, `没有这条通知：${id}`);
      n.handled = true;
      return structuredClone(n);
    });
    return { ok: true, version: store.version, changed: true, notification };
  });
}
