// POST /api/care/delay-action 和演示控制条触发的晚点事件（/api/demo/event）的接口测试：
// 真实演示数据编译的行程卡（去程 G66 18:00 到北京西站，张师傅接站），演示时钟暂停在车上；
// 方言改写用假网关（“粤：原文”），语音合成用假引擎，不连中转站和微软语音。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { selectNowCard } from '../../shared/now-card';
import type { DemoState } from '../../shared/types';
import type { ModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { loadRealDataset } from '../orders/test-plan';
import { createInitialState, StateStore } from '../state/store';
import { compileTripCard } from '../tripcard/compile';
import { demoTripCardInput } from '../tripcard/test-card';
import { FakeDialectGateway, fakeSpeech, yue } from '../tripcard/test-dialect-gateway';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const ds = loadRealDataset();
const input = demoTripCardInput(ds);
const card = compileTripCard(input);
const ON_TRAIN = '2026-10-28T15:00:00+08:00';

let root: string;
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-care-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web') }, root),
    models: ModelsConfigSchema.parse({}),
  };
  app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state: createInitialState({ baseDemo: ON_TRAIN }), logger: quiet }),
    logger: quiet,
    scheduler: false,
    gateway: new FakeDialectGateway() as unknown as ModelGateway,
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

/** 放入出行信息、方案和已打开的行程卡（去程已上车），时钟暂停在 at */
function seed(at = ON_TRAIN, patch: (d: DemoState) => void = () => {}) {
  app.ctx.store.update((d) => {
    d.clock = { baseDemo: at, baseReal: Date.now(), speed: 0 };
    d.request = structuredClone(input.request);
    d.plan = structuredClone(input.plan);
    d.tripCard = { ...structuredClone(card), delivered: true, opened: true, locationConsent: true };
    d.tripCard.legs[0]!.current = 3;
    d.timeline = [];
    d.notifications = [];
    d.pickupMessages = [];
    patch(d);
  });
}

async function call(path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const delayEvent = (minutes: number) => call('/api/demo/event', { type: 'delay', minutes });
const delayAction = (body: unknown) => call('/api/care/delay-action', body);
const state = () => app.ctx.store.get();

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('晚点处理接口', () => {
  beforeEach(() => seed());

  it('演示控制条触发晚点 20 分钟：两端同时收到；一键推后接站后同步给张师傅，长辈端用粤语说新的等候时间', async () => {
    const ev = await delayEvent(20);
    expect(ev.status).toBe(200);
    expect(ev.body.entry).toMatchObject({ text: 'G66 列车晚点 20 分钟', source: 'demo' });

    const n = state().notifications.find((x) => x.kind === 'delay')!;
    expect(n).toMatchObject({ handled: false, actions: ['postponePickup'] });
    expect(n.text).toContain('预计 18:20 到北京西站');
    expect(n.text).toContain('需要推后到 18:20');

    const comfort = '列车晚点约 20 分钟，预计 18:20 到北京西站。坐着休息，不用着急，张师傅会等你们。';
    expect(state().tripCard!.delayNotice).toMatchObject({ kind: 'comfort', mandarin: comfort });
    await waitFor(() => state().tripCard!.delayNotice?.ready === true);
    expect(state().tripCard!.delayNotice).toMatchObject({ dialect: yue(comfort), audioUrl: expect.stringMatching(/^\/media\/tts\//) });
    expect(selectNowCard(state(), ON_TRAIN).notice).toMatchObject({ kind: 'comfort', text: comfort, dialect: yue(comfort) });

    const before = app.ctx.store.version;
    const r = await delayAction({ notificationId: n.id, action: 'postponePickup' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      ok: true,
      action: 'postponePickup',
      changed: true,
      delayMin: 20,
      arriveAt: '2026-10-28T18:20:00+08:00',
      pickup: { name: '张师傅', meetAt: '2026-10-28T18:20:00+08:00' },
      entry: { text: '已推后接站到 18:20，已通知张师傅', source: 'demo' },
      notification: { id: n.id, handled: true },
    });
    // 之后长辈端的提示在后台合成完会再写一次状态，所以只比较处理前的版本
    expect(r.body.version).toBe(before + 1);
    expect(r.body.pickupMessage.text).toMatch(/^更新：张师傅您好，G66 列车晚点约 20 分钟，预计 18:20 到北京西站/);
    expect(state().pickupMessages).toEqual([r.body.pickupMessage]);
    expect(state().plan!.pickup!.meetAt).toBe('2026-10-28T18:20:00+08:00');

    const wait = state().tripCard!.delayNotice!;
    expect(wait.kind).toBe('pickup');
    expect(wait.mandarin).toContain('张师傅会在 18:20');
    await waitFor(() => state().tripCard!.delayNotice?.ready === true);
    expect(state().tripCard!.delayNotice!.dialect).toBe(yue(wait.mandarin));

    // 重复处理：不修改状态，版本号不变
    const v = app.ctx.store.version;
    expect((await delayAction({ action: 'postponePickup' })).body).toMatchObject({ ok: true, changed: false, version: v });
    expect(app.ctx.store.version).toBe(v);
    // 晚点不到 60 分钟：没有改签和调整当天安排
    expect((await delayAction({ action: 'rebook' })).status).toBe(409);
    expect((await delayAction({ action: 'adjustDay' })).status).toBe(409);
  });

  it('晚点 90 分钟：三个操作都可以确认执行', async () => {
    await delayEvent(90);
    const n = state().notifications.find((x) => x.kind === 'delay')!;
    expect(n.actions).toEqual(['postponePickup', 'rebook', 'adjustDay']);
    expect(n.text).toContain('改签方案（模拟）');
    expect(n.text).toContain('调整当天安排（模拟）');

    const rebook = await delayAction({ notificationId: n.id, action: 'rebook' });
    expect(rebook.body).toMatchObject({ changed: true, entry: { source: 'demo' } });
    expect(rebook.body.entry.text).toBe(`已确认改签方案（模拟）：${rebook.body.plan}`);
    const adjust = await delayAction({ action: 'adjustDay' });
    expect(adjust.body.changed).toBe(true);
    expect(adjust.body.plan).toContain('晚饭改在酒店附近');
    const postpone = await delayAction({ action: 'postponePickup' });
    expect(postpone.body.pickup.meetAt).toBe('2026-10-28T19:30:00+08:00');
    expect(state().notifications.find((x) => x.id === n.id)).toMatchObject({ handled: true });
    expect(state().notifications.find((x) => x.id === n.id)!.actions).toBeUndefined();
    expect(state().timeline.map((e) => e.text).slice(-3)).toEqual([
      rebook.body.entry.text,
      adjust.body.entry.text,
      '已推后接站到 19:30，已通知张师傅',
    ]);
  });

  it('参数不对 400；通知不存在 404；没有晚点或没有行程卡 409', async () => {
    expect((await delayAction({ action: 'fly' })).status).toBe(400);
    expect((await delayAction(undefined)).status).toBe(400);
    expect((await delayAction({ action: 'postponePickup', extra: 1 })).status).toBe(400);
    expect((await delayAction({ action: 'postponePickup' })).status).toBe(409);
    await delayEvent(30);
    expect((await delayAction({ action: 'postponePickup', notificationId: 'nt-none' })).status).toBe(404);
    app.ctx.store.update((d) => {
      delete d.tripCard;
    });
    const r = await delayAction({ action: 'postponePickup' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ ok: false, error: '还没有行程卡' });
  });
});

describe('通知标记为已处理', () => {
  beforeEach(() => seed());

  const handled = (id: string) => call(`/api/care/notifications/${encodeURIComponent(id)}/handled`);

  it('长辈呼叫后子女点“知道了”：标记为已处理；再点不修改状态；不存在 404', async () => {
    const callRes = await call('/api/elder/action', { action: 'call' });
    expect(callRes.status).toBe(200);
    const n = state().notifications.find((x) => x.kind === 'call')!;
    expect(n).toMatchObject({ handled: false, text: '妈妈正在呼叫你' });

    const before = app.ctx.store.version;
    const r = await handled(n.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, changed: true, version: before + 1, notification: { id: n.id, kind: 'call', handled: true } });
    expect(state().notifications.find((x) => x.id === n.id)!.handled).toBe(true);

    const again = await handled(n.id);
    expect(again.body).toMatchObject({ ok: true, changed: false, version: before + 1 });
    expect(app.ctx.store.version).toBe(before + 1);

    const missing = await handled('nt-none');
    expect(missing.status).toBe(404);
    expect(missing.body.ok).toBe(false);
  });

  it('晚点通知只改已处理，不去掉操作按钮', async () => {
    await delayEvent(90);
    const n = state().notifications.find((x) => x.kind === 'delay')!;
    const r = await handled(n.id);
    expect(r.body).toMatchObject({ changed: true, notification: { handled: true, actions: ['postponePickup', 'rebook', 'adjustDay'] } });
  });
});
