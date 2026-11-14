// 套餐目录和出行信息提交（需求 1、2；design.md 组件 14）。
// - GET /api/catalog：套餐、可选城市、预置目的地，供套餐页和信息填写页使用。
// - POST /api/trip-request：用前后端共用的 validateTripRequest 校验（今天按演示时钟），
//   通过后开始一次新的规划：写入 request、清空上一次的对话和方案、生成表单画像，再通知已注册的监听（任务 4.5 启动初版方案）。
import { demoNow } from '../../shared/clock';
import { dateOf } from '../../shared/time';
import { profileFromTripRequest, validateTripRequest } from '../../shared/trip-request';
import type { TripRequest } from '../../shared/types';
import type { AppContext } from '../app';
import { HttpError, readJson, type Router } from '../http/router';
import { applySavedProfiles, loadSavedProfiles } from '../profiles/store';

export interface TripRequestSubmittedEvent {
  request: TripRequest;
  /** 收到提交的应用上下文。监听请用它，而不是注册时捕获的 ctx（测试中可能同时有多个应用） */
  ctx: AppContext;
}

export type TripRequestSubmittedListener = (event: TripRequestSubmittedEvent) => void | Promise<void>;

const submittedListeners = new Set<TripRequestSubmittedListener>();

/**
 * 注册“出行信息提交成功”的监听，返回取消注册的函数。
 * 监听在状态写入之后同步调用，不等待它返回的 Promise；监听抛错或 Promise 失败只记录日志，不影响接口响应。
 */
export function onTripRequestSubmitted(listener: TripRequestSubmittedListener): () => void {
  submittedListeners.add(listener);
  return () => {
    submittedListeners.delete(listener);
  };
}

function notifySubmitted(event: TripRequestSubmittedEvent): void {
  const report = (err: unknown) => event.ctx.logger.error('[xiaoxing] 出行信息提交后的处理出错', err);
  for (const listener of [...submittedListeners]) {
    try {
      const result = listener(event);
      if (result && typeof (result as Promise<void>).then === 'function') (result as Promise<void>).catch(report);
    } catch (err) {
      report(err);
    }
  }
}

export function register(router: Router, ctx: AppContext): void {
  const { store, dataset } = ctx;

  router.get('/api/catalog', () => ({
    ok: true,
    packages: dataset.listPackages(),
    cities: dataset.listCities(),
    destinations: dataset.listDestinations().map((d) => ({
      id: d.id,
      city: d.city,
      summary: d.summary,
      elderReasons: d.elderReasons,
      featuredAttractions: d.featuredAttractions,
    })),
  }));

  router.post('/api/trip-request', async ({ req }) => {
    const body = await readJson(req);
    const today = dateOf(demoNow(store.get().clock, Date.now()));
    const result = validateTripRequest(body, { today, cities: dataset.listCities() });
    if (!result.ok) {
      throw new HttpError(400, '出行信息有误，请按提示修改', { extra: { errors: result.errors } });
    }
    const request = result.value;
    // 上次保存的长辈画像（需求 24.2）：每次提交时从磁盘读取，删除后立即不再带出
    const saved = loadSavedProfiles(ctx.config.dataDir, ctx.logger);
    store.update((d) => {
      // 开始一次新的规划：演示时钟和模型切换保留，其余与上一次规划有关的内容清空
      d.request = request;
      d.chat = [];
      d.profile = profileFromTripRequest(request);
      d.careAsked = { answered: [], skipped: [] };
      d.pendingQuestions = [];
      delete d.plan;
      delete d.order;
      delete d.tripCard;
      delete d.profileSave;
      d.notifications = [];
      d.pickupMessages = [];
      d.timeline = [];
      applySavedProfiles(d, saved, { at: demoNow(d.clock, Date.now()) });
    });
    notifySubmitted({ request, ctx });
    return { ok: true, request };
  });
}
