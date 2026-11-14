// 长辈操作接口 POST /api/elder/action（design.md 接口清单；逻辑见 server/elder/actions.ts）。
// 请求体：{ action: 'open' | 'consent' | 'step' | 'ack' | 'call' | 'met' | 'hotel' | 'arrived', ... }
//   consent 带 agree（true/false），ack 带 reminderId，step 可带 legIndex。
// 返回 { ok, version, action, resolved, changed, entry?, notification?, legIndex?, step?, legEnded?, tripEnded }。
// 没有变化的操作（重复打开、最后一步之后再推进等）不修改状态，版本号不变。
// 同时注册会合、入住、到达景点、返回酒店的事件处理函数（演示控制条的事件也用它们），并在后台为本程结束的话合成方言语音。
import type { AppContext } from '../app';
import { applyElderAction, ElderActionSchema } from '../elder/actions';
import { startEndNoticeSpeaker } from '../elder/notice';
import { registerElderEventHandlers } from '../elder/progress';
import { readJson, type Router } from '../http/router';

export function register(router: Router, ctx: AppContext): void {
  const { store } = ctx;
  registerElderEventHandlers();
  startEndNoticeSpeaker(ctx);

  router.post('/api/elder/action', async ({ req }) => {
    const action = ElderActionSchema.parse(await readJson(req));
    const realNowMs = Date.now();
    // 先在副本上试一次：没有变化时不修改状态；出错（409、404、400）时直接返回错误
    const probe = applyElderAction(structuredClone(store.get()), action, { realNowMs });
    if (!probe.changed) return { ok: true, version: store.version, ...probe };
    const result = store.update((d) => applyElderAction(d, action, { realNowMs }));
    return { ok: true, version: store.version, ...result };
  });
}
