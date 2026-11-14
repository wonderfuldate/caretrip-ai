// POST /api/order/pay 的接口测试：真实演示数据组装的方案，演示时钟暂停在 2026-10-26 20:00。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { buildSubOrders } from '../orders';
import { assembleDemoPlan, demoRequestOf, loadRealDataset } from '../orders/test-plan';
import { createInitialState, StateStore } from '../state/store';
import { fakeSpeech } from '../tripcard/test-dialect-gateway';
import { onOrderPaid, type OrderPaidEvent } from './order';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const ds = loadRealDataset();
const PAID_AT = '2026-10-26T20:00:00+08:00';

let root: string;
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-order-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const state = createInitialState({ baseDemo: PAID_AT });
  state.clock.speed = 0;
  app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state, logger: quiet }),
    logger: quiet,
    scheduler: false,
    // 支付成功后行程卡在后台改写方言：测试中不调用中转站，请求一直挂起到被取消（不会走到语音合成）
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
    speech: fakeSpeech(undefined, join(root, 'speech')).speech,
  });
  server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  // 重置会取消挂起的后台处理
  app?.ctx.store.reset();
  app?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  app.ctx.store.update((d) => {
    delete d.request;
    delete d.plan;
    delete d.order;
    delete (d as { planning?: unknown }).planning;
    d.timeline = [];
  });
});

async function pay() {
  const res = await fetch(`${base}/api/order/pay`, { method: 'POST' });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function withDemoPlan(): void {
  const request = demoRequestOf(ds);
  const plan = assembleDemoPlan(ds, request);
  app.ctx.store.update((d) => {
    d.request = request;
    d.plan = plan;
  });
}

describe('POST /api/order/pay', () => {
  it('没有方案时返回 409，状态不变', async () => {
    const before = app.ctx.store.version;
    const r = await pay();
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ ok: false, error: expect.stringContaining('方案') });
    expect(app.ctx.store.version).toBe(before);
  });

  it('AI 正在调整方案时返回 409', async () => {
    withDemoPlan();
    app.ctx.store.update((d) => {
      (d as { planning?: unknown }).planning = { busy: true };
    });
    const r = await pay();
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('AI 正在调整方案，请稍后再付款');
    expect(app.ctx.store.get().order).toBeUndefined();
  });

  it('支付成功：写入订单和时间线，通知监听；重复下单返回 409', async () => {
    withDemoPlan();
    const events: OrderPaidEvent[] = [];
    const off = onOrderPaid((e) => {
      events.push(e);
    });
    const offBad = onOrderPaid(() => {
      throw new Error('监听出错不影响接口');
    });
    const offReject = onOrderPaid(() => Promise.reject(new Error('异步监听出错不影响接口')));

    const r = await pay();
    off();
    offBad();
    offReject();
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const s = app.ctx.store.get();
    expect(r.body.order).toEqual(s.order);
    expect(s.order).toMatchObject({
      status: 'paid',
      paidAt: PAID_AT,
      total: 9031,
      packageType: 'gift',
      packageName: '孝心旅行',
    });
    expect(s.order!.id).toMatch(/^TC20261026\d{4}$/);
    expect(s.order!.subOrders).toEqual(buildSubOrders(s.plan!));
    expect(s.order!.subOrders).toHaveLength(18);
    expect(s.timeline.at(-1)).toMatchObject({ at: PAID_AT, text: '已模拟支付 9031 元', source: 'demo' });

    expect(events).toHaveLength(1);
    expect(events[0]!.order).toEqual(s.order);
    expect(events[0]!.plan).toEqual(s.plan);
    expect(events[0]!.request).toEqual(s.request);
    expect(events[0]!.ctx).toBe(app.ctx);

    const before = app.ctx.store.version;
    const again = await pay();
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('已经下过单了');
    expect(app.ctx.store.version).toBe(before);
    expect(app.ctx.store.get().order!.id).toBe(s.order!.id);
  });
});
