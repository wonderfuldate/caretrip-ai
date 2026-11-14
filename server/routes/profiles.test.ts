import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Order } from '../../shared/types';
import { createModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { createDataset } from '../dataset';
import { makeRawDataset } from '../dataset/test-fixture';
import { buildTurnContext } from '../planner/context';
import { profilesFileOf } from '../profiles/store';
import { createInitialState, StateStore } from '../state/store';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let root: string;
let dataDir: string;
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-profiles-api-'));
  dataDir = join(root, 'data');
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: dataDir, WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const state = createInitialState({ baseDemo: '2026-10-26T20:00:00+08:00' });
  state.clock.speed = 0;
  app = createApp({
    loaded,
    dataset: createDataset(makeRawDataset()),
    store: new StateStore({ state, logger: quiet }),
    logger: quiet,
    scheduler: false,
    // 提交出行信息后会自动开始初版方案：测试中不调用中转站，请求一直挂起到被取消
    gateway: createModelGateway(loaded, {
      logger: quiet,
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    }),
  });
  server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  app?.ctx.store.reset();
  app?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

async function json(path: string, init?: RequestInit) {
  const res = await fetch(`${base}${path}`, init);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const send = (method: string, path: string, body?: unknown) =>
  json(path, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });

const demoRequest = () => structuredClone(makeRawDataset().demoStory.request);
const MOM = encodeURIComponent('陈秀英|13800000001');
const DAD = encodeURIComponent('林国强|13800000002');

const order: Order = {
  id: 'TC202610260001',
  status: 'paid',
  paidAt: '2026-10-26T20:30:00+08:00',
  total: 100,
  packageType: 'gift',
  packageName: '孝心旅行',
  subOrders: [],
};

/** 提交出行信息，再模拟回答过的追问和下单 */
async function submitAndOrder() {
  expect((await send('POST', '/api/trip-request', demoRequest())).status).toBe(200);
  app.ctx.store.update((d) => {
    delete d.planning;
    d.profile.push(
      { id: 'p1', elderId: 'mom', dimension: 'mobility', text: '膝盖不好，爬不了台阶', source: 'answer' },
      { id: 'p2', elderId: 'mom', dimension: 'health', text: '早晚吃降压药', source: 'answer' },
      { id: 'p3', elderId: 'dad', dimension: 'routine', text: '午饭后要午睡', source: 'inferred' },
    );
    d.order = structuredClone(order);
  });
}

describe('/api/profiles', () => {
  it('没有订单时不能保存', async () => {
    expect((await send('POST', '/api/profiles/save')).status).toBe(409);
    expect((await send('POST', '/api/profiles/decline')).status).toBe(409);
    expect((await json('/api/profiles')).body).toEqual({ ok: true, elders: [] });
  });

  it('不保存：记下已询问', async () => {
    await submitAndOrder();
    expect((await send('POST', '/api/profiles/decline')).status).toBe(200);
    expect(app.ctx.store.get().profileSave).toMatchObject({ asked: true, saved: false });
    expect(existsSync(profilesFileOf(dataDir))).toBe(false);
  });

  it('保存后一键重置不清空，再次提交时自动带出并跳过已清楚的追问', async () => {
    const r = await send('POST', '/api/profiles/save', {});
    expect(r.status).toBe(200);
    expect(r.body.saved).toEqual(['陈秀英|13800000001', '林国强|13800000002']);
    expect(app.ctx.store.get().profileSave).toMatchObject({ asked: true, saved: true });
    const list = (await json('/api/profiles')).body.elders as { key: string; items: { text: string; source: string }[] }[];
    // 表单生成的条目（会讲粤语、和爸爸一起出行）不保存
    expect(list.map((e) => [e.key, e.items.map((i) => i.text)])).toEqual([
      ['陈秀英|13800000001', ['膝盖不好，爬不了台阶', '早晚吃降压药']],
      ['林国强|13800000002', ['午饭后要午睡']],
    ]);
    const onDisk = readFileSync(profilesFileOf(dataDir), 'utf8');

    expect((await send('POST', '/api/demo/reset')).status).toBe(200);
    expect(readFileSync(profilesFileOf(dataDir), 'utf8')).toBe(onDisk);
    expect(app.ctx.store.get().profileSave).toBeUndefined();

    expect((await send('POST', '/api/trip-request', demoRequest())).status).toBe(200);
    const s = app.ctx.store.get();
    expect(s.profile.filter((p) => p.saved).map((p) => [p.elderId, p.dimension, p.text, p.source])).toEqual([
      ['mom', 'mobility', '膝盖不好，爬不了台阶', 'answer'],
      ['mom', 'health', '早晚吃降压药', 'answer'],
      ['dad', 'routine', '午饭后要午睡', 'inferred'],
    ]);
    expect(s.careAsked.answered).toEqual(['mom:mobility', 'mom:health', 'dad:routine']);
    expect(s.chat).toEqual([
      expect.objectContaining({ role: 'progress', text: '已带出妈妈、爸爸上次的出行画像（3 条），请确认是否仍然准确' }),
    ]);
    const context = buildTurnContext(s, 'initial', '', { now: '2026-10-26T20:00:00+08:00' });
    expect(context).toContain('膝盖不好，爬不了台阶（子女回答，上次出行保存）');
    expect(context).toContain('以下画像来自上次出行，已保存：妈妈·行动能力、妈妈·健康与用药、爸爸·作息');
  });

  it('修改和删除立即写盘，删除后再提交不再带出', async () => {
    const patched = await send('PATCH', `/api/profiles/${MOM}/items/1`, { text: '早上 8 点吃降压药' });
    expect(patched.status).toBe(200);
    expect(patched.body.elders[0].items[1]).toMatchObject({ text: '早上 8 点吃降压药', source: 'answer' });
    expect(JSON.parse(readFileSync(profilesFileOf(dataDir), 'utf8')).elders[0].items[1].text).toBe('早上 8 点吃降压药');

    expect((await send('PATCH', `/api/profiles/${MOM}/items/9`, { text: 'x' })).status).toBe(404);
    expect((await send('PATCH', `/api/profiles/${MOM}/items/0`, { text: '  ' })).status).toBe(400);
    expect((await send('DELETE', `/api/profiles/nobody`)).status).toBe(404);

    const removed = await send('DELETE', `/api/profiles/${MOM}/items/0`);
    expect(removed.body.elders[0].items.map((i: { text: string }) => i.text)).toEqual(['早上 8 点吃降压药']);

    // 删除爸爸的全部画像：再提交时只带出妈妈剩下的一条，爸爸的作息照常追问
    expect((await send('DELETE', `/api/profiles/${DAD}`)).body.elders).toHaveLength(1);
    expect((await send('POST', '/api/trip-request', demoRequest())).status).toBe(200);
    let s = app.ctx.store.get();
    expect(s.profile.filter((p) => p.saved).map((p) => p.text)).toEqual(['早上 8 点吃降压药']);
    expect(s.careAsked.answered).toEqual(['mom:health']);

    // 删除最后一条时整位长辈的画像一起删除
    expect((await send('DELETE', `/api/profiles/${MOM}/items/0`)).body.elders).toEqual([]);
    expect((await send('POST', '/api/trip-request', demoRequest())).status).toBe(200);
    s = app.ctx.store.get();
    expect(s.profile.some((p) => p.saved)).toBe(false);
    expect(s.careAsked.answered).toEqual([]);
    expect(s.chat).toEqual([]);
  });
});
