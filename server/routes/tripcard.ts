// 行程卡（design.md 组件 8）：
// - 模拟支付成功后编译行程卡，并在后台改写方言、预合成语音（任务 5.3，监听只注册一次，处理时使用事件里的 ctx）；
// - 启动时状态中的行程卡还没处理完（服务在后台处理期间重启）就接着处理；
// - POST /api/tripcard/send（任务 5.5）：附上留言送出行程卡，见 server/tripcard/send.ts。
//   请求体 { text?: 文字留言（≤100 字）, audioUrl?: POST /api/media 返回的语音留言地址 }，两者至多一个，都不传表示不留言。
//   返回 { ok, message?, deliveredAt, timeline, pickupMessage? }；没有行程卡或已经送出返回 409，留言不合法返回 400。
import { z } from 'zod';
import type { AppContext } from '../app';
import { readJson, type Router } from '../http/router';
import { registerTripCardCompiler, resumeTripCardProcessing } from '../tripcard';
import { sendTripCard } from '../tripcard/send';

const SendBody = z.object({
  // 字数上限（100 字，按字符计）在 sendTripCard 中检查；这里只挡住过长的请求
  text: z.string().max(2000).nullish(),
  audioUrl: z.string().max(500).nullish(),
});

export function register(router: Router, ctx: AppContext): void {
  registerTripCardCompiler();
  void resumeTripCardProcessing(ctx);

  router.post('/api/tripcard/send', async ({ req }) => {
    const body = SendBody.parse((await readJson(req, 64 * 1024)) ?? {});
    const r = await sendTripCard(ctx, body);
    return {
      ok: true,
      ...(r.tripCard.message ? { message: r.tripCard.message } : {}),
      deliveredAt: r.tripCard.deliveredAt,
      timeline: r.timeline,
      ...(r.pickupMessage ? { pickupMessage: r.pickupMessage } : {}),
    };
  });
}
