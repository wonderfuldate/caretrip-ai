// 演示控制接口（design.md 组件 3、4，需求 20.2～20.6）：时钟跳转与倍速、预设时间点、触发事件、一键重置、示例信息。
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { demoNow, demoNowMs, jumpClock, MAX_SPEED, MIN_SPEED, setSpeed } from '../../shared/clock';
import { isValidIso, toEpochMs } from '../../shared/time';
import type { AppContext } from '../app';
import { applyEvent, DemoEventSchema } from '../demo/events';
import { applyReminderAdvance, demoStartOf, presetTimes, PRESET_LABELS, type PresetKey } from '../demo/scheduler';
import { HttpError, readJson, type Router } from '../http/router';
import { createInitialState } from '../state/store';

const PRESET_KEYS = Object.keys(PRESET_LABELS) as [PresetKey, ...PresetKey[]];

const ClockBody = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('jump'),
    /** 预设时间点的 key（见 GET /api/demo/presets） */
    preset: z.enum(PRESET_KEYS).optional(),
    /** 或者直接给目标时间（带偏移的 ISO） */
    at: z.string().optional(),
  }),
  z.strictObject({
    action: z.literal('speed'),
    speed: z
      .number({ error: '倍速应为数字' })
      .min(MIN_SPEED, `倍速应在 ${MIN_SPEED}～${MAX_SPEED} 之间`)
      .max(MAX_SPEED, `倍速应在 ${MIN_SPEED}～${MAX_SPEED} 之间`),
  }),
]);

/** 媒体目录中重置时保留的子目录（语音合成缓存放在 {dataDir}/tts-cache，这里只是兜底） */
const KEEP_IN_MEDIA = new Set(['tts', 'tts-cache']);

/** 删除 {dataDir}/media 下上传的录音、照片和视频，返回删除的条目数 */
export function clearMediaDir(mediaDir: string): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(mediaDir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (KEEP_IN_MEDIA.has(name)) continue;
    rmSync(join(mediaDir, name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

export function register(router: Router, ctx: AppContext): void {
  const { store, dataset } = ctx;
  const demoStart = demoStartOf(dataset);

  const clockInfo = () => {
    const state = store.get();
    const serverNow = Date.now();
    return {
      version: state.version,
      clock: state.clock,
      demoNow: demoNow(state.clock, serverNow),
      serverNow,
      presets: presetTimes(state, demoStart),
    };
  };

  router.get('/api/demo/presets', () => ({ ok: true, ...clockInfo() }));

  router.post('/api/demo/clock', async ({ req }) => {
    const body = ClockBody.parse(await readJson(req));
    if (body.action === 'speed') {
      const real = Date.now();
      store.update((d) => {
        d.clock = setSpeed(d.clock, body.speed, real);
      });
      return { ok: true, ...clockInfo() };
    }

    let target: string;
    if (body.preset !== undefined) {
      const preset = presetTimes(store.get(), demoStart).find((p) => p.key === body.preset);
      if (!preset) throw new HttpError(400, `当前没有“${PRESET_LABELS[body.preset]}”这个预设时间点（行程卡生成后才有）`);
      target = preset.at;
    } else if (body.at !== undefined) {
      if (!isValidIso(body.at)) throw new HttpError(400, `at 应为带时区偏移的 ISO 时间，如 ${demoStart}`);
      target = body.at;
    } else {
      throw new HttpError(400, '跳转需要 preset 或 at');
    }

    const real = Date.now();
    const result = store.update((d) => {
      const prevNow = demoNowMs(d.clock, real);
      // 跳转前已经到点的提醒先正常展示（调度器每秒检查一次，可能还没来得及处理）
      applyReminderAdvance(d, prevNow, prevNow, 'tick');
      d.clock = jumpClock(d.clock, target, real);
      // 向后跳转越过的提醒标记为跳过；往回跳不改变任何提醒
      return applyReminderAdvance(d, prevNow, toEpochMs(d.clock.baseDemo), 'jump');
    });
    return { ok: true, ...clockInfo(), skipped: result.skipped.map((r) => r.id) };
  });

  router.post('/api/demo/event', async ({ req }) => {
    const event = DemoEventSchema.parse(await readJson(req));
    const result = store.update((d) => applyEvent(d, event, 'demo'));
    return { ok: true, version: store.get().version, ...result };
  });

  router.post('/api/demo/reset', () => {
    const modelOverrides = { ...store.get().modelOverrides };
    const next = createInitialState({ baseDemo: demoStart, now: Date.now() });
    next.modelOverrides = modelOverrides;
    store.reset(next);
    const removedMedia = clearMediaDir(ctx.mediaDir);
    return { ok: true, removedMedia, ...clockInfo() };
  });

  // 只返回示例数据，不修改状态；设计文档的接口表写的是 POST，两种方法都支持
  const sample = () => {
    const story = dataset.getDemoStory();
    return {
      ok: true,
      title: story.title,
      request: story.request,
      childLines: story.childLines,
      careAnswers: story.careAnswers,
      ...(story.voiceMessageText !== undefined ? { voiceMessageText: story.voiceMessageText } : {}),
      demoStartAt: demoStart,
    };
  };
  router.get('/api/demo/sample', sample);
  router.post('/api/demo/sample', sample);
}
