// POST /api/tripcard/send 的接口测试：真实演示数据编译的行程卡（主联系人妈妈，粤语；接站人张师傅），
// 演示时钟暂停在下单时 2026-10-26 20:00。假方言网关把文字改成“粤：原文”，假合成引擎返回 4 字节的 MP3。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TripCard } from '../../shared/types';
import { encodeWav } from '../../shared/wav';
import type { ModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { createOrder } from '../orders';
import { loadRealDataset } from '../orders/test-plan';
import { createInitialState, StateStore } from '../state/store';
import { compileTripCard } from '../tripcard';
import { DEMO_PAID_AT, demoTripCardInput } from '../tripcard/test-card';
import { FakeDialectGateway, fakeSpeech, yue, type FakeSpeech } from '../tripcard/test-dialect-gateway';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const ds = loadRealDataset();
const NOW = DEMO_PAID_AT;
const DELIVERED_TEXT = '行程卡已送达，等待妈妈打开';

let root: string;
let app: App;
let server: Server;
let base: string;
let gateway: FakeDialectGateway;
let tts: FakeSpeech;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-send-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const state = createInitialState({ baseDemo: NOW });
  state.clock.speed = 0;
  gateway = new FakeDialectGateway();
  tts = fakeSpeech(undefined, join(root, 'speech'));
  app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state, logger: quiet }),
    logger: quiet,
    scheduler: false,
    gateway: gateway as unknown as ModelGateway,
    speech: tts.speech,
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

/** 写入已支付的订单和刚编译的行程卡（未送出），清空时间线和接站消息 */
function withTripCard(mutate?: (card: TripCard) => void): void {
  const input = demoTripCardInput(ds);
  const order = createOrder({ plan: input.plan, packageType: input.request.packageType, packageName: '孝心旅行', paidAt: NOW, serial: 1 });
  const card = compileTripCard({ ...input, order });
  mutate?.(card);
  app.ctx.store.update((d) => {
    d.request = input.request;
    d.plan = input.plan;
    d.profile = [...input.profile];
    d.order = order;
    d.tripCard = card;
    d.timeline = [];
    d.pickupMessages = [];
  });
}

beforeEach(() => {
  withTripCard();
  gateway.calls.length = 0;
  tts.calls.length = 0;
});

async function send(body?: unknown) {
  const res = await fetch(`${base}/api/tripcard/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function uploadVoice(): Promise<string> {
  const res = await fetch(`${base}/api/media`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: new Uint8Array(encodeWav(new Int16Array(16000 * 3), 16000)),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

/** 送出后的共同结果：已送达、看护面板一条记录、接站人张师傅收到消息 */
function expectDelivered(body: Record<string, any>) {
  const s = app.ctx.store.get();
  const card = s.tripCard!;
  expect(card.delivered).toBe(true);
  expect(card.deliveredAt).toBe(NOW);
  expect(card.opened).toBe(false);
  expect(s.timeline).toEqual([{ id: expect.any(String), at: NOW, text: DELIVERED_TEXT, source: 'demo' }]);
  expect(s.pickupMessages).toEqual([{ at: NOW, to: '张师傅', text: card.pickupMessage!.text }]);
  expect(body).toEqual({
    ok: true,
    ...(card.message ? { message: card.message } : {}),
    deliveredAt: NOW,
    timeline: s.timeline[0],
    pickupMessage: s.pickupMessages[0],
  });
  return card;
}

describe('POST /api/tripcard/send', () => {
  it('还没有行程卡（未支付）时返回 409，不调用模型，状态不变', async () => {
    app.ctx.store.update((d) => {
      delete d.order;
      delete d.tripCard;
    });
    const before = app.ctx.store.version;
    const r = await send({ text: '爸妈玩得开心' });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ ok: false, error: '还没有行程卡，请先完成模拟支付' });
    expect(app.ctx.store.version).toBe(before);
    expect(gateway.calls).toHaveLength(0);
  });

  it('文字留言：改写成妈妈的粤语并合成朗读，和行程卡一起送出；朗读语音可以取回；重复送出返回 409', async () => {
    const text = '爸妈，结婚 40 周年快乐！北京见。';
    const r = await send({ text: `  ${text}\n` });
    expect(r.status).toBe(200);
    const card = expectDelivered(r.body);
    expect(card.message).toEqual({
      kind: 'text',
      text,
      dialectText: yue(text),
      audioUrl: expect.stringMatching(/^\/media\/tts\/[0-9a-f]{40}\.mp3$/),
    });
    expect(gateway.calls.map((c) => [c.feature, c.items])).toEqual([['dialect', [text]]]);
    expect(tts.calls).toEqual([{ text: yue(text), voice: 'zh-HK-HiuGaaiNeural' }]);
    const audio = await fetch(`${base}${card.message!.audioUrl}`);
    expect(audio.status).toBe(200);
    expect(audio.headers.get('content-type')).toBe('audio/mpeg');

    const before = app.ctx.store.version;
    const again = await send({ text: '再送一次' });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('行程卡已经送出了');
    expect(app.ctx.store.version).toBe(before);
    expect(gateway.calls).toHaveLength(1);
    expect(app.ctx.store.get().pickupMessages).toHaveLength(1);
  });

  it('文字留言按字符计数：100 字可以送出（表情算 1 个字），101 字返回 400 且状态不变', async () => {
    const before = app.ctx.store.version;
    const tooLong = await send({ text: '好'.repeat(101) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error).toBe('文字留言最多 100 字，现在有 101 字');
    expect(app.ctx.store.version).toBe(before);
    expect(gateway.calls).toHaveLength(0);

    const text = '想你们😊'.repeat(25);
    expect(text.length).toBe(125);
    const ok = await send({ text });
    expect(ok.status).toBe(200);
    expect(expectDelivered(ok.body).message).toMatchObject({ kind: 'text', text, dialectText: yue(text) });
  });

  it('语音留言：用 /api/media 返回的地址送出，不调用模型', async () => {
    const url = await uploadVoice();
    const r = await send({ audioUrl: url });
    expect(r.status).toBe(200);
    expect(expectDelivered(r.body).message).toEqual({ kind: 'voice', audioUrl: url });
    expect(gateway.calls).toHaveLength(0);
    expect(tts.calls).toHaveLength(0);
  });

  it('不留言也可以送出：请求体为空或留言为空白', async () => {
    const r = await send();
    expect(r.status).toBe(200);
    expect(expectDelivered(r.body).message).toBeUndefined();

    withTripCard();
    const blank = await send({ text: '   ', audioUrl: null });
    expect(blank.status).toBe(200);
    expect(expectDelivered(blank.body).message).toBeUndefined();
    expect(gateway.calls).toHaveLength(0);
  });

  it('文字和语音同时给出、参数类型不对时返回 400', async () => {
    const before = app.ctx.store.version;
    const url = await uploadVoice();
    const both = await send({ text: '爸妈好', audioUrl: url });
    expect(both.status).toBe(400);
    expect(both.body.error).toBe('文字留言和语音留言只能选一种');
    const wrongType = await send({ text: 123 });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.error).toMatch(/^请求参数不正确/);
    expect(app.ctx.store.version).toBe(before);
    expect(app.ctx.store.get().tripCard!.delivered).toBe(false);
  });

  it('语音留言的地址不是 media 目录中的录音时返回 400，状态不变', async () => {
    writeFileSync(join(app.ctx.mediaDir, 'notes.txt'), 'not audio');
    writeFileSync(join(app.ctx.config.dataDir, 'outside.wav'), 'x');
    const before = app.ctx.store.version;
    const cases: [string, string][] = [
      ['https://example.com/voice.wav', '语音留言的地址不正确，请重新录一段'],
      ['/media/../outside.wav', '语音留言的地址不正确，请重新录一段'],
      ['/media/..%2Foutside.wav', '语音留言的地址不正确，请重新录一段'],
      [`/media/tts/${'a'.repeat(40)}.mp3`, '语音留言的地址不正确，请重新录一段'],
      ['/media/notes.txt', '语音留言的地址不正确，请重新录一段'],
      ['/media/voice-missing.wav', '找不到这段语音留言，请重新录一段'],
    ];
    for (const [audioUrl, error] of cases) {
      const r = await send({ audioUrl });
      expect(r.status, audioUrl).toBe(400);
      expect(r.body.error, audioUrl).toBe(error);
    }
    expect(app.ctx.store.version).toBe(before);
  });

  it('方案没有接站安排时只送出行程卡，不发接站消息', async () => {
    withTripCard((card) => {
      delete card.pickupMessage;
    });
    const r = await send({});
    expect(r.status).toBe(200);
    const s = app.ctx.store.get();
    expect(s.tripCard!.delivered).toBe(true);
    expect(s.timeline.map((t) => t.text)).toEqual([DELIVERED_TEXT]);
    expect(s.pickupMessages).toEqual([]);
    expect(r.body.pickupMessage).toBeUndefined();
  });
});
