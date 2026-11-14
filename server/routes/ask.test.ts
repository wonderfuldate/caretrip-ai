// POST /api/elder/ask 的接口测试：真实 HTTP 服务和演示数据编译的行程卡，假的模型网关，
// 真实的 SpeechService 配假的识别和合成引擎（不加载 SenseVoice、不访问微软语音）。每个用例用独立的应用和临时目录。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pickFaq } from '../../shared/now-card';
import type { DemoState } from '../../shared/types';
import { encodeWav } from '../../shared/wav';
import type { ModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { demoQaState } from '../elder/test-qa-fixture';
import { loadRealDataset } from '../orders/test-plan';
import { FakeGateway, fakeResult } from '../planner/test-fake-gateway';
import { SpeechService } from '../speech';
import { StateStore } from '../state/store';
import { EDGE_TTS } from '../tripcard/test-dialect-gateway';

const ds = loadRealDataset();
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const TOUR_DAY = '2026-10-29T07:30:00+08:00';
const YUE_VOICE = 'zh-HK-HiuGaaiNeural';
const TTS_URL_RE = /^\/media\/tts\/[0-9a-f]{40}\.mp3$/;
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

async function start(state: DemoState | null = demoQaState(ds, TOUR_DAY)): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'xiaoxing-ask-'));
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
  const initial = state ?? demoQaState(ds, TOUR_DAY);
  if (!state) delete initial.tripCard;
  x.app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state: initial, logger: quiet }),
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

async function askAudio(x: Harness, query = '') {
  const res = await fetch(`${x.base}/api/elder/ask${query}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: WAV });
  return { status: res.status, body: (await res.json()) as AnyObj };
}

async function askJson(x: Harness, body: unknown) {
  const res = await fetch(`${x.base}/api/elder/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as AnyObj };
}

const modelJson = (answerDialect: string, answerMandarin: string, unsure = false) =>
  fakeResult([], JSON.stringify({ answerDialect, answerMandarin, unsure }));

const lastTimeline = (x: Harness) => x.app.ctx.store.get().timeline.at(-1);

describe('常见问题按钮', () => {
  it('faqId 命中：直接返回预生成的方言答案和语音，不调用模型，写入时间线', async () => {
    const x = await start();
    const f = pickFaq(x.app.ctx.store.get().tripCard!.faq, 'faq-today', '2026-10-29')!;
    const r = await askJson(x, { faqId: 'faq-today' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      ok: true,
      recognized: true,
      source: 'faq',
      faqId: 'faq-today',
      question: '今日去边度？',
      answerDialect: f.answerDialect,
      answerMandarin: f.answerMandarin,
      unsure: false,
      audioUrl: f.audioUrl,
      ms: expect.any(Number),
    });
    expect(f.date).toBe('2026-10-29');
    expect(x.gateway.requests).toHaveLength(0);
    expect(x.tts).toHaveLength(0);
    expect(lastTimeline(x)).toMatchObject({ source: 'elder', text: `妈妈点了常见问题“今天去哪里？几点出门？”。AI 回答：${f.answerMandarin}` });
  });

  it('语音还没预合成好时现场合成一次；编号不存在时返回 404', async () => {
    const state = demoQaState(ds, TOUR_DAY);
    for (const f of state.tripCard!.faq) if (f.id === 'faq-weather') delete f.audioUrl;
    const x = await start(state);
    const r = await askJson(x, { faqId: 'faq-weather' });
    expect(r.status).toBe(200);
    expect(r.body.audioUrl).toMatch(TTS_URL_RE);
    expect(x.tts).toEqual([{ text: r.body.answerDialect, voice: YUE_VOICE }]);
    expect(x.gateway.requests).toHaveLength(0);

    const missing = await askJson(x, { faqId: 'faq-nope' });
    expect(missing).toMatchObject({ status: 404, body: { ok: false, error: '没有这个常见问题' } });
  });
});

describe('自由提问', () => {
  it('录音识别成功 → 模型 JSON → 返回回答并合成方言语音；出行资料里有当天行程和天气', async () => {
    const x = await start();
    x.asrQueue.push('今日去边度？');
    x.gateway.push(modelJson('今日去故宫，08:20 出门。', '今天去故宫，08:20 出门。'));
    const r = await askAudio(x);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      ok: true,
      recognized: true,
      source: 'model',
      question: '今日去边度？',
      answerDialect: '今日去故宫，08:20 出门。',
      answerMandarin: '今天去故宫，08:20 出门。',
      unsure: false,
      audioUrl: expect.stringMatching(TTS_URL_RE),
      ms: expect.any(Number),
    });
    expect(x.asrHints).toEqual(['yue']);
    expect(x.tts).toEqual([{ text: '今日去故宫，08:20 出门。', voice: YUE_VOICE }]);

    expect(x.gateway.requests).toHaveLength(1);
    const req = x.gateway.requests[0]!.request;
    const w = ds.getWeather('北京', '2026-10-29')!;
    expect(req.developer).toContain('只依据下面【出行资料】回答');
    expect(req.developer).toContain('【今天的安排】10月29日周四');
    expect(req.developer).toContain('故宫博物院');
    expect(req.developer).toContain(`${w.tempLow}～${w.tempHigh}℃`);
    expect(req.developer).toContain('膝盖不好');
    expect(req.input).toBe('长辈的问题（语音识别结果，可能有同音错字）：今日去边度？');
    expect(req.textFormat?.name).toBe('elder_answer');
    expect(lastTimeline(x)).toMatchObject({ source: 'elder', text: '妈妈问：“今日去边度？”。AI 回答：今天去故宫，08:20 出门。' });
  });

  it('模型说不确定：回答讲明不确定，引导用求助卡或打给女儿', async () => {
    const x = await start();
    x.asrQueue.push('附近有冇好食嘅？');
    x.gateway.push(modelJson('资料入面冇餐厅。', '资料里没有餐厅。', true));
    const r = await askAudio(x);
    expect(r.body).toMatchObject({ recognized: true, unsure: true });
    expect(r.body.answerDialect).toBe('呢个我唔确定。资料入面冇餐厅。你可以点“求助”问工作人员，或者打俾女儿。');
    expect(r.body.answerMandarin).toBe('这个我不确定。资料里没有餐厅。您可以点“求助”问工作人员，或者打给女儿。');
    expect(x.tts[0]!.text).toBe(r.body.answerDialect);
    expect(lastTimeline(x)!.text).toContain('AI 回答（不确定）：这个我不确定。');
  });

  it('模型输出不是 JSON：纯文字当作回答；坏掉的 JSON 按不确定兜底', async () => {
    const x = await start();
    x.gateway.push(fakeResult([], '今日去故宫，08:20 出门。'), fakeResult([], '{"answerDialect":"今日'));
    const plain = await askJson(x, { text: '今日去边度' });
    expect(plain.body).toMatchObject({
      recognized: true,
      answerDialect: '今日去故宫，08:20 出门。',
      answerMandarin: '今日去故宫，08:20 出门。',
      unsure: false,
    });
    const broken = await askJson(x, { text: '今日去边度' });
    expect(broken.body).toMatchObject({ recognized: true, unsure: true });
    expect(broken.body.answerDialect).toContain('唔确定');
    expect(broken.body.answerDialect).toContain('打俾女儿');
  });

  it('浏览器已识别：?text= 跳过服务端识别；语音合成失败时只返回文字', async () => {
    const x = await start();
    x.ttsFail = true;
    x.gateway.push(modelJson('北京今日 6～15 度，着厚外套。', '北京今天 6～15 度，穿厚外套。'));
    const r = await askAudio(x, `?text=${encodeURIComponent('北京冻唔冻')}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ recognized: true, question: '北京冻唔冻', unsure: false });
    expect(r.body).not.toHaveProperty('audioUrl');
    expect(x.asrHints).toEqual([]);
    expect(x.tts).toHaveLength(1);
    expect(x.gateway.requests[0]!.request.input).toContain('北京冻唔冻');
  });
});

describe('没听清楚', () => {
  it('识别为空或太短：方言请再说一遍，给 3～4 个当天的常见问题按钮，不调用模型', async () => {
    const x = await start();
    x.asrQueue.push('', '嗯。');
    const empty = await askAudio(x);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({
      ok: true,
      recognized: false,
      reason: 'empty',
      retryDialect: '我冇听清楚，唔该再讲一次。或者点下面嘅问题。',
      retryMandarin: '我没听清楚，请再说一次。也可以点下面的问题。',
      retryAudioUrl: expect.stringMatching(TTS_URL_RE),
      faqs: [
        { id: 'faq-today', label: '今日去边度？' },
        { id: 'faq-weather', label: '冻唔冻？着咩衫？' },
        { id: 'faq-hotel', label: '我哋住边度？' },
        { id: 'faq-medicine', label: '几时食药？' },
      ],
      ms: expect.any(Number),
    });
    const short = await askAudio(x);
    expect(short.body).toMatchObject({ recognized: false, reason: 'empty', question: '嗯。' });
    expect(short.body.faqs).toHaveLength(4);
    expect(x.gateway.requests).toHaveLength(0);
    // “请再说一次”只合成一次，第二次命中缓存
    expect(x.tts).toEqual([{ text: '我冇听清楚，唔该再讲一次。或者点下面嘅问题。', voice: YUE_VOICE }]);
    expect(x.app.ctx.store.get().timeline).toHaveLength(0);
  });

  it('识别出错、浏览器没识别到、模型出错：都请长辈再说一遍', async () => {
    const x = await start();
    x.asrQueue.push(new Error('模型文件不存在'));
    expect((await askAudio(x)).body).toMatchObject({ recognized: false, reason: 'asrError' });

    expect((await askJson(x, { text: '' })).body).toMatchObject({ recognized: false, reason: 'empty' });

    x.gateway.push(new Error('请求超时'));
    const r = await askJson(x, { text: '我哋几点出门' });
    expect(r.body).toMatchObject({ recognized: false, reason: 'modelError', question: '我哋几点出门' });
    expect(r.body.faqs.length).toBeGreaterThanOrEqual(3);
    expect(r.body.faqs.length).toBeLessThanOrEqual(4);
    expect(x.app.ctx.store.get().timeline).toHaveLength(0);
  });
});

describe('请求校验', () => {
  it('还没有行程卡时返回 409；JSON 里没有 faqId 和 text 时返回 400', async () => {
    const x = await start(null);
    const r = await askJson(x, { faqId: 'faq-today' });
    expect(r).toMatchObject({ status: 409, body: { ok: false, error: '还没有收到行程卡，暂时不能提问' } });
    expect((await askJson(x, {})).status).toBe(400);
    expect(x.gateway.requests).toHaveLength(0);
  });
});
