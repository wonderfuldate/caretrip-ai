import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { createDataset } from '../dataset';
import { makeRawDataset } from '../dataset/test-fixture';
import { createInitialState, StateStore } from '../state/store';
import { onTripRequestSubmitted, type TripRequestSubmittedEvent } from './trip';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let root: string;
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-trip-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  // 演示时钟：2026-10-26 20:00（周一），暂停
  const state = createInitialState({ baseDemo: '2026-10-26T20:00:00+08:00' });
  state.clock.speed = 0;
  app = createApp({
    loaded,
    dataset: createDataset(makeRawDataset()),
    store: new StateStore({ state, logger: quiet }),
    logger: quiet,
    scheduler: false,
    // 提交出行信息后规划助手会自动开始初版方案：测试中不调用中转站，请求一直挂起到被取消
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
  // 重置会取消挂起的规划请求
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

function postJson(path: string, body: unknown) {
  return json(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function demoRequest(): Record<string, any> {
  return structuredClone(makeRawDataset().demoStory.request);
}

describe('GET /api/catalog', () => {
  it('返回套餐、城市和目的地', async () => {
    const r = await json('/api/catalog');
    expect(r.status).toBe(200);
    expect(r.body.packages.map((p: { id: string }) => p.id)).toEqual(['gift', 'visit']);
    expect(r.body.cities.map((c: { city: string }) => c.city).sort()).toEqual(['北京', '广州', '杭州'].sort());
    const bj = r.body.destinations.find((d: { id: string }) => d.id === 'beijing');
    expect(bj).toEqual({
      id: 'beijing',
      city: '北京',
      summary: '看天安门、逛故宫',
      elderReasons: ['长辈心心念念的地方'],
      featuredAttractions: [{ id: 'bj-palace-museum', name: '故宫博物院' }],
    });
  });
});

describe('POST /api/trip-request', () => {
  it('校验失败返回 400 和字段错误，状态不变', async () => {
    const before = app.ctx.store.version;
    const body = demoRequest();
    body.elders[1].phone = '1380000000';
    body.departDate = '2026-10-25';
    const r = await postJson('/api/trip-request', body);
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
    expect(r.body.errors).toHaveProperty('elders.1.phone');
    expect(r.body.errors).toHaveProperty('departDate');
    expect(app.ctx.store.version).toBe(before);

    const empty = await json('/api/trip-request', { method: 'POST' });
    expect(empty.status).toBe(400);
    expect(empty.body.errors).toHaveProperty('origin');
  });

  it('去程日期按演示时钟当天判断', async () => {
    app.ctx.store.update((d) => {
      d.clock = { baseDemo: '2026-10-29T08:00:00+08:00', baseReal: Date.now(), speed: 0 };
    });
    const r = await postJson('/api/trip-request', demoRequest());
    expect(r.status).toBe(400);
    expect(r.body.errors.departDate).toMatch(/2026-10-29/);
    app.ctx.store.update((d) => {
      d.clock = { baseDemo: '2026-10-26T20:00:00+08:00', baseReal: Date.now(), speed: 0 };
    });
  });

  it('成功后写入 request、生成画像、清空上一次规划，保留时钟和模型切换，并通知监听', async () => {
    app.ctx.store.update((d) => {
      d.chat = [{ role: 'child', text: '上一次的对话', at: '2026-10-26T20:00:00+08:00' }];
      d.profile = [{ id: 'old', elderId: 'mom', dimension: 'mobility', text: '旧画像', source: 'answer' }];
      d.careAsked = { answered: ['mom:mobility'], skipped: [] };
      d.notifications = [{ id: 'n1', kind: 'remind', text: '旧通知', at: '2026-10-26T20:00:00+08:00', handled: false }];
      d.timeline = [{ id: 't1', at: '2026-10-26T20:00:00+08:00', text: '旧进度', source: 'demo' }];
      d.pickupMessages = [{ at: '2026-10-26T20:00:00+08:00', to: '张师傅', text: '旧消息' }];
      d.modelOverrides = { planner: 'gpt-test' };
    });
    const clockBefore = app.ctx.store.get().clock;
    const events: TripRequestSubmittedEvent[] = [];
    const off = onTripRequestSubmitted((e) => {
      events.push(e);
    });
    const offBad = onTripRequestSubmitted(() => {
      throw new Error('监听出错不影响接口');
    });

    const r = await postJson('/api/trip-request', demoRequest());
    off();
    offBad();
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.request).toMatchObject({ origin: '广州', destination: '北京', departDate: '2026-10-28', returnDate: '2026-11-01' });

    const s = app.ctx.store.get();
    expect(s.request).toEqual(r.body.request);
    expect(s.profile).toEqual([
      { id: 'form-mom-language', elderId: 'mom', dimension: 'language', text: '会讲粤语', source: 'form' },
      { id: 'form-dad-language', elderId: 'dad', dimension: 'language', text: '会讲粤语', source: 'form' },
      { id: 'form-mom-companion', elderId: 'mom', dimension: 'companion', text: '和爸爸一起出行', source: 'form' },
    ]);
    expect(s.chat).toEqual([]);
    expect(s.careAsked).toEqual({ answered: [], skipped: [] });
    expect(s.pendingQuestions).toEqual([]);
    expect(s.notifications).toEqual([]);
    expect(s.timeline).toEqual([]);
    expect(s.pickupMessages).toEqual([]);
    expect(s.plan).toBeUndefined();
    expect(s.order).toBeUndefined();
    expect(s.tripCard).toBeUndefined();
    expect(s.modelOverrides).toEqual({ planner: 'gpt-test' });
    expect(s.clock).toEqual(clockBefore);

    expect(events).toHaveLength(1);
    expect(events[0]!.request).toEqual(s.request);
    expect(events[0]!.ctx).toBe(app.ctx);
  });

  it('只填游玩天数时补出返程日期', async () => {
    const body = demoRequest();
    delete body.returnDate;
    body.days = 3;
    const r = await postJson('/api/trip-request', body);
    expect(r.status).toBe(200);
    expect(r.body.request).toMatchObject({ departDate: '2026-10-28', returnDate: '2026-10-30', days: 3 });
  });
});
