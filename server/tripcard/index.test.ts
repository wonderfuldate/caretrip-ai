// 支付成功后编译行程卡的接入测试：真实演示数据组装的方案，演示时钟暂停在 2026-10-28 12:30（去程车上），
// 经 POST /api/order/pay 支付后 state.tripCard 生成，早于此刻的提醒标为 skipped；随后在后台改写方言、预合成语音。
// 测试中不连中转站和微软语音：前三个用例的网关一直挂起到被取消（后台处理停在改写这一步），
// 最后一个用例用另一个应用、假方言网关和假合成引擎走完整个后台处理。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { compareIso } from '../../shared/time';
import { createModelGateway, type ModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { loadRealDataset } from '../orders/test-plan';
import { createInitialState, StateStore } from '../state/store';
import { compileTripCard, handleOrderPaid, processTripCard, registerTripCardCompiler, spokenEntries } from '.';
import { demoTripCardInput } from './test-card';
import { deferred, FakeDialectGateway, fakeSpeech, yue } from './test-dialect-gateway';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const ds = loadRealDataset();
const NOW = '2026-10-28T12:30:00+08:00';

interface Harness {
  root: string;
  app: App;
  server: Server;
  base: string;
}

async function start(gateway: (loaded: Parameters<typeof createModelGateway>[0]) => ModelGateway): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'xiaoxing-tripcard-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const state = createInitialState({ baseDemo: NOW });
  state.clock.speed = 0;
  const app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state, logger: quiet }),
    logger: quiet,
    scheduler: false,
    gateway: gateway(loaded),
    speech: fakeSpeech(undefined, join(root, 'speech')).speech,
  });
  const server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { root, app, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function stop(h: Harness | undefined): Promise<void> {
  if (!h) return;
  // 重置会取消挂起的后台处理
  h.app.ctx.store.reset();
  h.app.close();
  h.server.closeAllConnections();
  await new Promise<void>((resolve) => h.server.close(() => resolve()));
  rmSync(h.root, { recursive: true, force: true });
}

function withDemoPlan(app: App): void {
  const input = demoTripCardInput(ds);
  app.ctx.store.update((d) => {
    d.request = input.request;
    d.plan = input.plan;
    d.profile = [...input.profile];
    delete d.order;
    delete d.tripCard;
    d.timeline = [];
  });
}

/** 中转站请求一直挂起，直到被取消 */
const hangingGateway = (loaded: Parameters<typeof createModelGateway>[0]) =>
  createModelGateway(loaded, {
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
  });

describe('支付成功后编译行程卡', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await start(hangingGateway);
  });

  afterAll(async () => {
    await stop(h);
  });

  beforeEach(() => {
    // 删除订单：上一个用例挂起的后台处理随之取消
    withDemoPlan(h.app);
  });

  it('POST /api/order/pay 之后 state.tripCard 生成：未送出、未打开、未结束，方言和语音待完成', async () => {
    const res = await fetch(`${h.base}/api/order/pay`, { method: 'POST' });
    expect(res.status).toBe(200);
    const s = h.app.ctx.store.get();
    expect(s.order).toBeDefined();
    const card = s.tripCard!;
    expect(card).toBeDefined();
    expect(card).toMatchObject({
      orderId: s.order!.id,
      primaryElderId: 'mom',
      delivered: false,
      opened: false,
      tripEnded: false,
      compiled: { dialectDone: false, audioDone: false },
    });
    // 与直接调用编译器的结果相同（用事件里的方案、出行信息和状态中的画像，编译时间为支付时的演示时间）
    expect(card).toEqual(
      compileTripCard({ order: s.order!, plan: s.plan!, request: s.request!, profile: s.profile, dataset: ds, now: s.order!.paidAt }),
    );
    expect(card.legs.map((l) => l.steps.length)).toEqual([6, 6]);
    expect(card.pickupMessage?.to).toBe('张师傅');
    for (const r of card.reminders) expect(r.status, r.id).toBe(compareIso(r.triggerAt, NOW) < 0 ? 'skipped' : 'scheduled');
    expect(card.reminders.some((r) => r.status === 'skipped')).toBe(true);
    expect(card.reminders.some((r) => r.status === 'scheduled')).toBe(true);
  });

  it('监听只注册一次：重复注册返回同一个取消函数，支付一次只编译一次', async () => {
    expect(registerTripCardCompiler()).toBe(registerTripCardCompiler());
    let writes = 0;
    const off = h.app.ctx.store.subscribe((s) => {
      if (s.tripCard) writes += 1;
    });
    const res = await fetch(`${h.base}/api/order/pay`, { method: 'POST' });
    off();
    expect(res.status).toBe(200);
    expect(writes).toBe(1);
  });

  it('状态中的订单已经不是这一单时（如支付后马上重置）不写入行程卡', () => {
    const input = demoTripCardInput(ds);
    const before = h.app.ctx.store.version;
    handleOrderPaid({
      order: { id: 'TC-OLD', status: 'paid', paidAt: NOW, total: 0, packageType: 'gift', packageName: '孝心旅行', subOrders: [] },
      plan: input.plan,
      request: input.request,
      ctx: h.app.ctx,
    });
    expect(h.app.ctx.store.get().tripCard).toBeUndefined();
    expect(h.app.ctx.store.version).toBe(before);
  });
});

describe('支付成功后在后台改写方言、预合成语音', () => {
  const gateway = new FakeDialectGateway();
  let h: Harness;

  beforeAll(async () => {
    h = await start(() => gateway as unknown as ModelGateway);
  });

  afterAll(async () => {
    await stop(h);
  });

  it('支付接口不等后台处理；处理完成后各条内容有方言文字和语音，dialectDone、audioDone 为 true', async () => {
    withDemoPlan(h.app);
    const gate = deferred();
    gateway.gate = gate.promise;
    const res = await fetch(`${h.base}/api/order/pay`, { method: 'POST' });
    expect(res.status).toBe(200);
    const id = h.app.ctx.store.get().order!.id;
    expect(h.app.ctx.store.get().tripCard!.compiled).toEqual({ dialectDone: false, audioDone: false });
    expect(gateway.calls.length).toBeGreaterThan(0);

    gate.resolve();
    // 支付时已经开始的那一次
    const r = await processTripCard(h.app.ctx, id);
    expect(r.status).toBe('done');
    const card = h.app.ctx.store.get().tripCard!;
    expect(card.compiled).toMatchObject({ dialectDone: true, audioDone: true, audioFailed: 0 });
    for (const e of spokenEntries(card)) {
      expect(e.dialect).toBe(yue(e.mandarin));
      expect(e.audioUrl).toMatch(/^\/media\/tts\//);
    }
  });
});
