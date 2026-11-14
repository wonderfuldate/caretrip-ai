import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { loadDatasetFromDir } from '../dataset';
import { DEMO_START, makeRequest, makeTripCard } from '../demo/test-fixture';
import { fakeSpeech } from '../tripcard/test-dialect-gateway';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const REPO_DATA_DIR = fileURLToPath(new URL('../data', import.meta.url));

let root: string;
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-demo-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web') }, root),
    models: ModelsConfigSchema.parse({}),
  };
  // 调度器不自动运行，测试里手动 tick；晚点事件会在后台合成长辈端的提示，用假的合成引擎，不连微软语音
  app = createApp({
    loaded,
    logger: quiet,
    dataset: loadDatasetFromDir(REPO_DATA_DIR),
    scheduler: false,
    speech: fakeSpeech(undefined, join(root, 'speech')).speech,
  });
  server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  app?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** 放入手工构造的出行信息和行程卡（行程卡由后续任务生成） */
function seedTripCard() {
  app.ctx.store.update((d) => {
    d.request = makeRequest();
    d.tripCard = makeTripCard({ locationConsent: true });
  });
}

describe('/api/demo', () => {
  it('GET /api/demo/sample 返回演示故事', async () => {
    const r = await call('GET', '/api/demo/sample');
    expect(r.status).toBe(200);
    expect(r.body.request).toMatchObject({ origin: '广州', destination: '北京', departDate: '2026-10-28' });
    expect(r.body.childLines.length).toBeGreaterThan(0);
    expect(r.body.careAnswers.length).toBeGreaterThan(0);
    expect(typeof r.body.voiceMessageText).toBe('string');
    expect(r.body.demoStartAt).toBe(DEMO_START);
  });

  it('首次启动的演示时钟从演示故事的下单时开始；/api/state 带 serverNow', async () => {
    const r = await call('GET', '/api/state');
    expect(r.body.state.clock.baseDemo).toBe(DEMO_START);
    expect(Math.abs(r.body.serverNow - Date.now())).toBeLessThan(5000);
  });

  it('POST /api/demo/clock：跳到下单时、设置倍速、参数不合法时 400', async () => {
    const jumped = await call('POST', '/api/demo/clock', { action: 'jump', preset: 'order' });
    expect(jumped.status).toBe(200);
    expect(jumped.body.clock.baseDemo).toBe(DEMO_START);
    expect(jumped.body.presets).toEqual([{ key: 'order', label: '下单时', at: DEMO_START }]);

    const fast = await call('POST', '/api/demo/clock', { action: 'speed', speed: 60 });
    expect(fast.body.clock.speed).toBe(60);
    expect(app.ctx.store.get().clock.speed).toBe(60);

    expect((await call('POST', '/api/demo/clock', { action: 'speed', speed: 601 })).status).toBe(400);
    expect((await call('POST', '/api/demo/clock', { action: 'jump' })).status).toBe(400);
    expect((await call('POST', '/api/demo/clock', { action: 'jump', at: '2026-10-28 07:00' })).status).toBe(400);
    // 没有行程卡时没有出门提醒前这个预设
    const missing = await call('POST', '/api/demo/clock', { action: 'jump', preset: 'leave' });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toContain('出门提醒前');
    await call('POST', '/api/demo/clock', { action: 'speed', speed: 1 });
  });

  it('跳到出门提醒前：越过的提醒跳过，出门提醒随后由调度器触发并写时间线', async () => {
    seedTripCard();
    const presets = await call('GET', '/api/demo/presets');
    expect(presets.body.presets.map((p: { key: string }) => p.key)).toEqual([
      'order',
      'eve',
      'leave',
      'arriving',
      'tourDay',
      'returnDay',
    ]);
    const r = await call('POST', '/api/demo/clock', { action: 'jump', preset: 'leave' });
    expect(r.body.clock.baseDemo).toBe('2026-10-28T07:09:55+08:00');
    expect(r.body.skipped).toEqual(['eve']);
    const reminders = () => Object.fromEntries(app.ctx.store.get().tripCard!.reminders.map((x) => [x.id, x.status]));
    expect(reminders()).toMatchObject({ eve: 'skipped', leave: 'scheduled' });

    // 暂停时钟后手动推进 5 秒
    app.ctx.store.update((d) => {
      d.clock = { baseDemo: '2026-10-28T07:10:00+08:00', baseReal: Date.now(), speed: 0 };
    });
    expect(app.scheduler.tick().map((x) => x.id)).toEqual(['leave']);
    expect(reminders()).toMatchObject({ eve: 'skipped', leave: 'shown' });
    expect(app.ctx.store.get().timeline.at(-1)).toMatchObject({ text: '已提醒妈妈：leave 提醒', source: 'demo' });
  });

  it('POST /api/demo/event：晚点写入时间线；位置事件推进步骤；参数不合法时 400', async () => {
    const before = (await call('GET', '/api/state')).body.state.timeline.length;
    const r = await call('POST', '/api/demo/event', { type: 'delay', minutes: 20 });
    expect(r.status).toBe(200);
    expect(r.body.entry).toMatchObject({ text: '列车晚点 20 分钟', source: 'demo' });
    const state = (await call('GET', '/api/state')).body.state;
    expect(state.timeline).toHaveLength(before + 1);

    const loc = await call('POST', '/api/demo/event', { type: 'location', step: 1 });
    expect(loc.body).toMatchObject({ advanced: true, legIndex: 0 });
    expect(app.ctx.store.get().tripCard!.legs[0]!.current).toBe(1);

    expect((await call('POST', '/api/demo/event', { type: 'delay', minutes: 0 })).status).toBe(400);
    expect((await call('POST', '/api/demo/event', { type: 'nope' })).status).toBe(400);
    expect((await call('POST', '/api/demo/event', { type: 'location', legIndex: 9, step: 1 })).status).toBe(400);
  });

  it('POST /api/demo/reset：版本增加、时间线和行程清空、时钟回到下单时、保留模型选择、删除上传文件', async () => {
    await call('POST', '/api/models/override', { feature: 'planner', model: 'gpt-test-model' });
    await call('POST', '/api/demo/clock', { action: 'speed', speed: 60 });
    const media = app.ctx.mediaDir;
    writeFileSync(join(media, 'voice-1.webm'), 'x');
    mkdirSync(join(media, 'photos'), { recursive: true });
    writeFileSync(join(media, 'photos', 'a.jpg'), 'x');
    const ttsCache = join(app.ctx.config.dataDir, 'tts-cache');
    mkdirSync(ttsCache, { recursive: true });
    writeFileSync(join(ttsCache, 'keep.mp3'), 'x');

    const before = app.ctx.store.version;
    const r = await call('POST', '/api/demo/reset');
    expect(r.status).toBe(200);
    expect(r.body.version).toBeGreaterThan(before);
    expect(r.body.removedMedia).toBe(2);
    const state = app.ctx.store.get();
    expect(state.timeline).toEqual([]);
    expect(state.tripCard).toBeUndefined();
    expect(state.request).toBeUndefined();
    expect(state.clock).toMatchObject({ baseDemo: DEMO_START, speed: 1 });
    expect(state.modelOverrides).toEqual({ planner: 'gpt-test-model' });
    expect(existsSync(join(media, 'voice-1.webm'))).toBe(false);
    expect(existsSync(join(media, 'photos'))).toBe(false);
    expect(existsSync(join(ttsCache, 'keep.mp3'))).toBe(true);
    expect(r.body.presets).toEqual([{ key: 'order', label: '下单时', at: DEMO_START }]);
  });
});
