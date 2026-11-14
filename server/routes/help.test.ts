// 求助卡接口的测试：真实 HTTP 服务和演示数据编译的行程卡，假的模型网关，
// 真实的 SpeechService 配假的识别和合成引擎（不加载 SenseVoice、不访问微软语音）。每个用例用独立的应用和临时目录。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DemoState } from '../../shared/types';
import { encodeWav } from '../../shared/wav';
import type { ModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { STAFF_RETRY_MANDARIN } from '../elder/help';
import { demoQaState } from '../elder/test-qa-fixture';
import { loadRealDataset } from '../orders/test-plan';
import { FakeGateway, fakeResult } from '../planner/test-fake-gateway';
import { SpeechService } from '../speech';
import { StateStore } from '../state/store';
import { EDGE_TTS } from '../tripcard/test-dialect-gateway';

const ds = loadRealDataset();
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const DEPART_AT = '2026-10-28T09:00:00+08:00';
const ARRIVE_AT = '2026-10-28T18:10:00+08:00';
const YUE_VOICE = 'zh-HK-HiuGaaiNeural';
const TTS_URL_RE = /^\/media\/tts\/[0-9a-f]{40}\.mp3$/;
const SHOW_CARD = '求助卡写好咗，将手机俾工作人员睇。';
const PICKUP_CARD = '您好，我们只会讲粤语，听不太懂普通话。接我们的张师傅在北广场地下停车场 B2 层网约车上车区等我们，请问怎么走过去？谢谢！';
const PICKUP_NEED = '接我们的张师傅在北广场地下停车场 B2 层网约车上车区等我们，请问怎么走过去？';
type AnyObj = Record<string, any>;

interface Harness {
  root: string;
  app: App;
  server: Server;
  base: string;
  gateway: FakeGateway;
  /** 识别引擎依次返回的结果（字符串或抛出的错误） */
  asrQueue: (string | Error)[];
  asrHints: (string | undefined)[];
  tts: { text: string; voice: string }[];
  ttsFail: boolean;
}

let h: Harness | undefined;

/** 演示状态：时钟停在 at，去程陪行到第 step 步（下标）；trip 为 false 时没有行程卡 */
function stateAt(at: string, step: number, trip = true): DemoState {
  const s = demoQaState(ds, at);
  s.tripCard!.legs.find((l) => l.direction === 'outbound')!.current = step;
  if (!trip) delete s.tripCard;
  return s;
}

async function start(state: DemoState = stateAt(ARRIVE_AT, 5)): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'xiaoxing-help-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const x = { root, asrQueue: [], asrHints: [], tts: [], ttsFail: false, gateway: new FakeGateway() } as unknown as Harness;
  const speech = new SpeechService({
    rootDir: root,
    dataDir: join(root, 'speech'),
    tts: EDGE_TTS,
    logger: quiet,
    asrEngine: async (_wav, hint) => {
      x.asrHints.push(hint);
      const next = x.asrQueue.shift();
      if (next === undefined) throw new Error('测试没有准备识别结果');
      if (next instanceof Error) throw next;
      return { text: next, lang: 'yue' };
    },
    ttsEngine: async (text, voice) => {
      x.tts.push({ text, voice });
      if (x.ttsFail) throw new Error('微软语音连不上');
      return new Uint8Array([0xff, 0xf3, 1, 2]);
    },
  });
  x.app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state, logger: quiet }),
    gateway: x.gateway as unknown as ModelGateway,
    speech,
    logger: quiet,
    scheduler: false,
  });
  x.server = createServer(x.app.handler);
  await new Promise<void>((resolve) => x.server.listen(0, '127.0.0.1', resolve));
  x.base = `http://127.0.0.1:${(x.server.address() as AddressInfo).port}`;
  h = x;
  return x;
}

afterEach(async () => {
  if (!h) return;
  const x = h;
  h = undefined;
  x.app.close();
  x.server.closeAllConnections();
  await new Promise<void>((resolve) => x.server.close(() => resolve()));
  rmSync(x.root, { recursive: true, force: true });
  expect(x.gateway.remaining, '假网关还有没用完的回放步骤').toBe(0);
  expect(x.asrQueue, '还有没用完的识别结果').toHaveLength(0);
});

/** 1 秒静音的 16kHz WAV（识别结果由假引擎决定） */
const WAV = new Uint8Array(encodeWav(new Int16Array(16000), 16000));

async function postAudio(x: Harness, path: string, query = '') {
  const res = await fetch(`${x.base}${path}${query}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: WAV });
  return { status: res.status, body: (await res.json()) as AnyObj };
}

async function postJson(x: Harness, path: string, body: unknown) {
  const res = await fetch(`${x.base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as AnyObj };
}

const cardJson = (cardMandarin: string, needMandarin: string, needDialect: string) =>
  fakeResult([], JSON.stringify({ cardMandarin, needMandarin, needDialect }));
const replyJson = (dialect: string, mandarin: string) => fakeResult([], JSON.stringify({ dialect, mandarin }));

const stateOf = (x: Harness) => x.app.ctx.store.get();

describe('GET /api/help/presets', () => {
  it('按场景给 4 个按钮（粤语文字和普通话原文）；没有行程卡时 409', async () => {
    const x = await start(stateAt(DEPART_AT, 2));
    const res = await fetch(`${x.base}/api/help/presets`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      scene: 'rail',
      phase: 'depart',
      presets: [
        { id: 'rail-gate', label: '揾检票口', labelMandarin: '找检票口' },
        { id: 'any-toilet', label: '揾洗手间', labelMandarin: '找卫生间' },
        { id: 'any-lost', label: '我荡失路', labelMandarin: '我迷路了' },
        { id: 'any-call', label: '帮我打电话', labelMandarin: '帮我打电话' },
      ],
    });
  });

  it('到站出站时给找出口和找接站的人；没有行程卡时 409', async () => {
    const x = await start();
    const r = (await (await fetch(`${x.base}/api/help/presets`)).json()) as AnyObj;
    expect(r).toMatchObject({ scene: 'rail', phase: 'arrive' });
    expect(r.presets.map((p: AnyObj) => p.id)).toEqual(['rail-exit', 'rail-pickup', 'any-toilet', 'any-lost']);
    x.app.ctx.store.update((d) => {
      delete d.tripCard;
    });
    expect((await fetch(`${x.base}/api/help/presets`)).status).toBe(409);
  });
});

describe('POST /api/help/card 常用求助', () => {
  it('presetId：套用模板生成求助卡，不调用模型；写入状态、时间线和求助通知', async () => {
    const x = await start();
    const r = await postJson(x, '/api/help/card', { presetId: 'rail-pickup' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      ok: true,
      recognized: true,
      card: {
        id: expect.stringMatching(/^help-/),
        at: expect.any(String),
        source: 'preset',
        presetId: 'rail-pickup',
        label: '找接站的人',
        text: PICKUP_CARD,
        need: PICKUP_NEED,
        dialectName: '粤语',
        dialectNote: '老人只会讲粤语。请按住下面的按钮说普通话，手机会翻译成粤语读给他们听。',
        elderDialect: SHOW_CARD,
        elderAudioUrl: expect.stringMatching(TTS_URL_RE),
      },
      elderDialect: SHOW_CARD,
      elderAudioUrl: r.body.card.elderAudioUrl,
      ms: expect.any(Number),
    });
    expect(x.gateway.requests).toHaveLength(0);
    expect(x.tts).toEqual([{ text: SHOW_CARD, voice: YUE_VOICE }]);

    const s = stateOf(x);
    expect(s.help).toEqual({ orderId: s.tripCard!.orderId, card: r.body.card, replies: [] });
    const text = `爸妈正在向工作人员求助：${PICKUP_NEED}`;
    expect(s.timeline.at(-1)).toMatchObject({ source: 'elder', text, at: r.body.card.at });
    expect(s.notifications.at(-1)).toMatchObject({ kind: 'help', handled: false, text, at: r.body.card.at });
  });

  it('连点同一个常用求助：已有一条未处理的同样求助时不再多一条通知；处理后再求助才新增', async () => {
    const x = await start();
    const helpOf = () => stateOf(x).notifications.filter((n) => n.kind === 'help');
    expect((await postJson(x, '/api/help/card', { presetId: 'rail-pickup' })).status).toBe(200);
    expect((await postJson(x, '/api/help/card', { presetId: 'rail-pickup' })).status).toBe(200);
    expect(helpOf()).toHaveLength(1);
    x.app.ctx.store.update((d) => {
      for (const n of d.notifications) n.handled = true;
    });
    expect((await postJson(x, '/api/help/card', { presetId: 'rail-pickup' })).status).toBe(200);
    expect(helpOf()).toHaveLength(2);
    expect(helpOf().filter((n) => !n.handled)).toHaveLength(1);
  });

  it('编号不存在时 404；没有行程卡时 409；JSON 里没有 presetId 和 text 时 400', async () => {
    const x = await start();
    expect(await postJson(x, '/api/help/card', { presetId: 'nope' })).toMatchObject({
      status: 404,
      body: { ok: false, error: '没有这个求助按钮' },
    });
    expect((await postJson(x, '/api/help/card', {})).status).toBe(400);
    x.app.ctx.store.update((d) => {
      delete d.tripCard;
    });
    expect(await postJson(x, '/api/help/card', { presetId: 'rail-pickup' })).toMatchObject({
      status: 409,
      body: { ok: false, error: '还没有收到行程卡，暂时不能求助' },
    });
    expect(stateOf(x).help).toBeUndefined();
  });
});

describe('POST /api/help/card 长辈说出需求', () => {
  it('录音 → 识别（提示粤语）→ 模型 JSON → 普通话求助卡、方言复述和语音；写入看护面板', async () => {
    const x = await start();
    x.asrQueue.push('专车喺边度上车啊？');
    x.gateway.push(
      cardJson(
        '您好，我们只会讲粤语，听不太懂普通话。请问接站专车在哪里上车？司机姓张。谢谢！',
        '请问接站专车在哪里上车？司机姓张。',
        '你想问接站专车喺边度上车',
      ),
    );
    const r = await postAudio(x, '/api/help/card');
    expect(r.status).toBe(200);
    const elderDialect = `你想问接站专车喺边度上车。${SHOW_CARD}`;
    expect(r.body).toMatchObject({
      recognized: true,
      card: {
        source: 'model',
        text: '您好，我们只会讲粤语，听不太懂普通话。请问接站专车在哪里上车？司机姓张。谢谢！',
        need: '请问接站专车在哪里上车？司机姓张。',
        heard: '专车喺边度上车啊？',
        elderDialect,
      },
      elderDialect,
      elderAudioUrl: expect.stringMatching(TTS_URL_RE),
    });
    expect(r.body.card).not.toHaveProperty('presetId');
    expect(x.asrHints).toEqual(['yue']);
    expect(x.tts).toEqual([{ text: elderDialect, voice: YUE_VOICE }]);

    const req = x.gateway.requests[0]!.request;
    expect(req.textFormat?.name).toBe('help_card');
    expect(req.developer).toContain('【当前情况】');
    expect(req.developer).toContain('北京西站');
    expect(req.developer).toContain('张师傅');
    expect(req.input).toBe('长辈说的话（语音识别结果，可能有同音错字）：专车喺边度上车啊？');

    const s = stateOf(x);
    const text = '爸妈正在向工作人员求助：请问接站专车在哪里上车？司机姓张。';
    expect(s.timeline.at(-1)).toMatchObject({ source: 'elder', text });
    expect(s.notifications.at(-1)).toMatchObject({ kind: 'help', text });
    expect(s.help?.card.id).toBe(r.body.card.id);
  });

  it('浏览器已识别（?text=）：卡片缺开场和谢谢时补上；模型出错时用通用模板写进原话', async () => {
    const x = await start();
    x.gateway.push(cardJson('请问出租车在哪里坐？', '请问出租车在哪里坐？', ''));
    const r = await postAudio(x, '/api/help/card', `?text=${encodeURIComponent('的士喺边度搭')}`);
    expect(r.body.card).toMatchObject({ source: 'model', text: '您好，我们只会讲粤语。请问出租车在哪里坐？谢谢！', elderDialect: SHOW_CARD });
    expect(x.asrHints).toEqual([]);

    x.gateway.push(new Error('请求超时'));
    const fb = await postJson(x, '/api/help/card', { text: '专车喺边度上车啊？' });
    expect(fb.status).toBe(200);
    expect(fb.body.card).toMatchObject({
      source: 'fallback',
      text: '您好，我们只会讲粤语，听不太懂普通话。我们想问：专车喺边度上车啊。请您帮帮我们。谢谢！',
      need: '我们想问：专车喺边度上车啊。请您帮帮我们。',
      heard: '专车喺边度上车啊？',
    });
    expect(stateOf(x).notifications.filter((n) => n.kind === 'help')).toHaveLength(2);
  });

  it('识别为空或太短、识别出错：方言请再讲一次，附 4 个常用求助按钮，不调用模型、不写状态', async () => {
    const x = await start();
    const before = stateOf(x);
    x.asrQueue.push('', new Error('模型文件不存在'));
    const empty = await postAudio(x, '/api/help/card');
    expect(empty.body).toEqual({
      ok: true,
      recognized: false,
      reason: 'empty',
      retryDialect: '我冇听清楚，唔该再讲一次。或者点下面嘅按钮。',
      retryMandarin: '我没听清楚，请再说一次。也可以点下面的按钮。',
      retryAudioUrl: expect.stringMatching(TTS_URL_RE),
      presets: [
        { id: 'rail-exit', label: '揾出口', labelMandarin: '找出口' },
        { id: 'rail-pickup', label: '揾接站嘅人', labelMandarin: '找接站的人' },
        { id: 'any-toilet', label: '揾洗手间', labelMandarin: '找卫生间' },
        { id: 'any-lost', label: '我荡失路', labelMandarin: '我迷路了' },
      ],
      ms: expect.any(Number),
    });
    expect((await postAudio(x, '/api/help/card')).body).toMatchObject({ recognized: false, reason: 'asrError' });
    expect((await postJson(x, '/api/help/card', { text: '嗯。' })).body).toMatchObject({ recognized: false, reason: 'empty', heard: '嗯。' });
    expect(x.gateway.requests).toHaveLength(0);
    const after = stateOf(x);
    expect(after.help).toBeUndefined();
    expect(after.timeline).toEqual(before.timeline);
    expect(after.notifications).toEqual(before.notifications);
  });
});

describe('POST /api/help/reply 工作人员回答', () => {
  async function withCard(): Promise<Harness> {
    const x = await start();
    expect((await postJson(x, '/api/help/card', { presetId: 'rail-pickup' })).status).toBe(200);
    x.tts.length = 0;
    return x;
  }

  it('按住说普通话：识别（提示普通话）→ 翻译成粤语 → 合成；记入求助和时间线', async () => {
    const x = await withCard();
    const heard = '从北出站口出去右转坐电梯下到B2层就是网约车上车区';
    const mandarin = '从北出站口出去右转，坐电梯下到 B2 层就是网约车上车区。';
    const dialect = '由北出站口出去，转右，坐电梯落到 B2 层，就系网约车上车嘅地方。';
    x.asrQueue.push(heard);
    x.gateway.push(replyJson(dialect, mandarin));
    const r = await postAudio(x, '/api/help/reply');
    expect(r.status).toBe(200);
    const s = stateOf(x);
    expect(r.body).toEqual({
      ok: true,
      recognized: true,
      cardId: s.help!.card.id,
      reply: {
        id: expect.stringMatching(/^hr-/),
        at: expect.any(String),
        heard,
        mandarin,
        dialect,
        audioUrl: expect.stringMatching(TTS_URL_RE),
        typed: false,
        translated: true,
      },
      mandarin,
      dialect,
      audioUrl: r.body.reply.audioUrl,
      ms: expect.any(Number),
    });
    expect(x.asrHints).toEqual(['cmn']);
    expect(x.tts).toEqual([{ text: dialect, voice: YUE_VOICE }]);
    const req = x.gateway.requests[0]!.request;
    expect(req.textFormat?.name).toBe('help_reply');
    expect(req.developer).toContain(`求助卡上写的是：${PICKUP_CARD}`);
    expect(req.input).toBe(`工作人员的回答（语音识别结果，可能有同音错字）：${heard}`);
    expect(s.help!.replies).toEqual([r.body.reply]);
    expect(s.timeline.at(-1)).toMatchObject({ source: 'elder', text: `工作人员回答：${mandarin}` });
  });

  it('文字输入框：直接翻译；语音合成失败时只返回文字；模型出错时用普通话原文朗读', async () => {
    const x = await withCard();
    x.ttsFail = true;
    x.gateway.push(replyJson('行前 50 米，转左。', '往前走 50 米，左转。'));
    const typed = await postJson(x, '/api/help/reply', { text: '往前走50米左转' });
    expect(typed.status).toBe(200);
    expect(typed.body).toMatchObject({ recognized: true, mandarin: '往前走 50 米，左转。', dialect: '行前 50 米，转左。' });
    expect(typed.body).not.toHaveProperty('audioUrl');
    expect(typed.body.reply).toMatchObject({ typed: true, translated: true });
    expect(x.gateway.requests[0]!.request.input).toBe('工作人员的回答（工作人员手打的文字）：往前走50米左转');

    x.ttsFail = false;
    x.gateway.push(new Error('请求超时'));
    const fb = await postJson(x, '/api/help/reply', { text: '在B2层' });
    expect(fb.body).toMatchObject({ recognized: true, mandarin: '在B2层', dialect: '在B2层', audioUrl: expect.stringMatching(TTS_URL_RE) });
    expect(fb.body.reply).toMatchObject({ translated: false });
    expect(x.tts.at(-1)).toEqual({ text: '在B2层', voice: YUE_VOICE });
    expect(stateOf(x).help!.replies).toHaveLength(2);
  });

  it('识别为空或出错：请工作人员再说一遍，并提供文字输入框；不调用模型、不记入', async () => {
    const x = await withCard();
    x.asrQueue.push('', new Error('识别失败'));
    const empty = await postAudio(x, '/api/help/reply');
    expect(empty.body).toEqual({
      ok: true,
      recognized: false,
      reason: 'empty',
      retryMandarin: STAFF_RETRY_MANDARIN,
      allowText: true,
      ms: expect.any(Number),
    });
    expect((await postAudio(x, '/api/help/reply')).body).toMatchObject({ recognized: false, reason: 'asrError', allowText: true });
    expect((await postJson(x, '/api/help/reply', { text: '  ' })).body).toMatchObject({ recognized: false, reason: 'empty' });
    expect(x.gateway.requests).toHaveLength(0);
    expect(stateOf(x).help!.replies).toEqual([]);
  });

  it('还没有求助卡时 409', async () => {
    const x = await start();
    expect(await postJson(x, '/api/help/reply', { text: '往前走' })).toMatchObject({
      status: 409,
      body: { ok: false, error: '还没有求助卡，请先在长辈端点“求助”' },
    });
    expect(x.gateway.requests).toHaveLength(0);
  });
});
