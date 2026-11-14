// 基础接口：健康检查、当前快照、模型信息和模型切换（design.md 组件 14）。
import { z } from 'zod';
import type { AppContext } from '../app';
import { ASR_PROVIDERS, TTS_PROVIDERS } from '../ai';
import { FEATURE_KEYS, type FeatureKey } from '../config';
import { HttpError, readJson, type Router } from '../http/router';

const OverrideBody = z.object({
  feature: z.string(),
  /** 为空字符串或 null（或不传）时清除该功能的临时选择 */
  model: z.string().max(200).nullish(),
});

function isFeatureKey(v: string): v is FeatureKey {
  return (FEATURE_KEYS as readonly string[]).includes(v);
}

export function register(router: Router, ctx: AppContext): void {
  const { store, gateway, speech } = ctx;

  router.get('/api/health', () => ({
    ok: true,
    service: 'xiaoxing',
    startedAt: ctx.startedAt,
    now: new Date().toISOString(),
    version: store.get().version,
  }));

  router.get('/api/state', () => {
    const state = store.get();
    // serverNow：服务端真实时间（毫秒），前端据此计算演示时间
    return { ok: true, version: state.version, serverNow: Date.now(), state };
  });

  router.get('/api/models', () => {
    const info = gateway.getModelsInfo();
    return {
      ok: true,
      available: info.available,
      features: info.features,
      overrides: store.get().modelOverrides,
      speech: speech.describe(),
      calls: ctx.recentCalls(),
    };
  });

  router.post('/api/models/override', async ({ req }) => {
    const body = OverrideBody.parse(await readJson(req));
    const feature = body.feature.trim();
    if (!isFeatureKey(feature)) {
      throw new HttpError(400, `功能键不正确：${feature}，可选 ${FEATURE_KEYS.join('、')}`);
    }
    const model = body.model?.trim() || null;
    if (model && (feature === 'asr' || feature === 'tts')) {
      const allowed: readonly string[] = feature === 'asr' ? ASR_PROVIDERS : TTS_PROVIDERS;
      if (!allowed.includes(model)) {
        throw new HttpError(400, `${feature} 的提供方只能是 ${allowed.join('、')}`);
      }
    }
    store.update((d) => {
      if (model) d.modelOverrides[feature] = model;
      else delete d.modelOverrides[feature];
    });
    // 不在可用模型列表中的模型照样切换，resolved.available 为 false 时由演示控制条标红（需求 21.4）
    return { ok: true, feature, override: model, resolved: gateway.resolve(feature) };
  });
}
