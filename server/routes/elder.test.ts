// POST /api/elder/action 的接口测试：真实演示数据编译的行程卡，演示时钟暂停；
// 方言改写用假网关（“粤：原文”），语音合成用假引擎，不连中转站和微软语音。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
/** 去程出门时间：现在卡片为陪行步骤 */
const TRAVEL_NOW = card.legs[0]!.leaveAt;

let root: string;
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-elder-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web') }, root),
    models: ModelsConfigSchema.parse({}),
  };
  app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state: createInitialState({ baseDemo: TRAVEL_NOW }), logger: quiet }),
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

/** 放入出行信息、方案和已送出未打开的行程卡，时钟暂停在 at */
function seed(at: string, patch: (d: DemoState) => void = () => {}) {
  app.ctx.store.update((d) => {
    d.clock = { baseDemo: at, baseReal: Date.now(), speed: 0 };
    d.request = structuredClone(input.request);
    d.plan = structuredClone(input.plan);
    d.tripCard = { ...structuredClone(card), delivered: true, opened: false };
    d.timeline = [];
    d.notifications = [];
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

const action = (body: unknown) => call('/api/elder/action', body);

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('POST /api/elder/action', () => {
  beforeEach(() => seed(TRAVEL_NOW));

  it('没有行程卡时 409；未知操作和缺参数时 400', async () => {
    app.ctx.store.update((d) => {
      delete d.tripCard;
    });
    expect((await action({ action: 'open' })).status).toBe(409);
    expect((await action({ action: 'fly' })).status).toBe(400);
    expect((await action({ action: 'consent' })).status).toBe(400);
    expect((await action(undefined)).status).toBe(400);
  });

  it('打开、不共享位置、“我到了”推进步骤、呼叫：状态和看护面板同步', async () => {
    const opened = await action({ action: 'open' });
    expect(opened.status).toBe(200);
    expect(opened.body).toMatchObject({ ok: true, changed: true, entry: { text: '妈妈已打开行程卡，还没有选择是否共享位置', source: 'elder' } });
    expect(opened.body.version).toBe(app.ctx.store.version);

    // 重复打开不修改状态，版本号不变
    const v = app.ctx.store.version;
    expect((await action({ action: 'open' })).body).toMatchObject({ ok: true, changed: false, version: v });
    expect(app.ctx.store.version).toBe(v);

    await action({ action: 'consent', agree: false });
    expect(app.ctx.store.get().tripCard!.locationConsent).toBe(false);
    // 未共享位置：位置事件不推进，“我到了”推进
    expect((await call('/api/demo/event', { type: 'location', step: 3 })).body.advanced).toBe(false);
    const step = await action({ action: 'arrived' });
    expect(step.body).toMatchObject({ resolved: 'step', legIndex: 0, step: 1, entry: { text: '妈妈已到第 2/6 步「进站」', source: 'elder' } });
    expect(app.ctx.store.get().tripCard!.legs[0]!.current).toBe(1);

    const rang = await action({ action: 'call' });
    expect(rang.body.notification).toMatchObject({ kind: 'call', text: '妈妈正在呼叫你', handled: false });
    expect(app.ctx.store.get().notifications.filter((n) => !n.handled)).toHaveLength(1);
  });

  it('ack：已展示的提醒确认后为 acked；不存在的提醒 404', async () => {
    const id = app.ctx.store.get().tripCard!.reminders[0]!.id;
    app.ctx.store.update((d) => {
      d.tripCard!.reminders[0]!.status = 'shown';
    });
    const r = await action({ action: 'ack', reminderId: id });
    expect(r.body).toMatchObject({ changed: true, entry: { source: 'elder' } });
    expect(r.body.entry.text).toMatch(/^妈妈已确认：/);
    expect(app.ctx.store.get().tripCard!.reminders[0]!.status).toBe('acked');
    expect((await action({ action: 'ack', reminderId: 'no-such' })).status).toBe(404);
  });

  it('会合后到酒店：报平安、本程结束，给长辈的话在后台改写成粤语并合成语音', async () => {
    const met = await action({ action: 'met' });
    expect(met.body.notification).toMatchObject({ kind: 'safe', text: '爸妈已和张师傅会合，正在去酒店' });
    const checkin = await action({ action: 'hotel' });
    expect(checkin.body).toMatchObject({ resolved: 'checkin', legEnded: true, tripEnded: false });
    expect(checkin.body.notification.text).toBe(`爸妈已入住${input.plan.hotel!.name}`);

    const mandarin = '已经通知了女儿，你们到酒店了，好好休息。';
    await waitFor(() => app.ctx.store.get().tripCard!.endNotice?.ready === true);
    expect(app.ctx.store.get().tripCard!.endNotice).toMatchObject({ mandarin, dialect: yue(mandarin), ready: true });
    expect(app.ctx.store.get().tripCard!.endNotice!.audioUrl).toMatch(/^\/media\/tts\//);
  });

  it('演示控制触发的入住事件同样报平安、结束本程', async () => {
    const r = await call('/api/demo/event', { type: 'checkin' });
    expect(r.status).toBe(200);
    expect(r.body.entry).toMatchObject({ text: `爸妈已入住${input.plan.hotel!.name}`, source: 'demo' });
    const s = app.ctx.store.get();
    expect(s.notifications.map((n) => [n.kind, n.text])).toEqual([['safe', `爸妈已入住${input.plan.hotel!.name}`]]);
    expect(s.tripCard!.legs[0]!.endedAt).toBe(TRAVEL_NOW);
    await waitFor(() => app.ctx.store.get().tripCard!.endNotice?.ready === true);
  });

  it('游玩日：“我到了”标记到达景点，“到酒店了”报平安', async () => {
    seed('2026-10-29T10:00:00+08:00');
    const a = await action({ action: 'arrived' });
    expect(a.body).toMatchObject({ resolved: 'attraction', entry: { text: '爸妈已到达故宫博物院', source: 'elder' } });
    const h = await action({ action: 'hotel' });
    expect(h.body).toMatchObject({ resolved: 'hotel', notification: { kind: 'safe', text: '爸妈已回到酒店休息' } });
    expect(app.ctx.store.get().tripCard!.dayProgress).toMatchObject([
      { date: '2026-10-29', attractions: [{ attractionId: 'bj-palace-museum' }], backHotelAt: '2026-10-29T10:00:00+08:00' },
    ]);
  });
});
