// 独立路由 + 内存状态 + 假语音引擎，不读取真实数据集或调用外部模型。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Router, sendJson } from '../http/router';
import { SpeechService, type TtsEngine } from '../speech';
import { StateStore } from '../state/store';
import { deferred, EDGE_TTS, fakeSpeech } from '../tripcard/test-dialect-gateway';
import { register } from './speech';

interface Harness {
  root: string;
  server: Server;
  base: string;
  speech: SpeechService;
  calls: ReturnType<typeof fakeSpeech>['calls'];
  store: StateStore;
  before: ReturnType<StateStore['get']>;
  onState: ReturnType<typeof vi.fn>;
  logger: { log: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
}

let h: Harness | undefined;

async function start(options: { engine?: TtsEngine; browser?: boolean } = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'xiaoxing-speech-route-'));
  const fake = fakeSpeech(options.engine, root);
  const speech = options.browser
    ? new SpeechService({ rootDir: root, dataDir: root, asr: { provider: 'browser' }, tts: { provider: 'browser' } })
    : fake.speech;
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const store = new StateStore({ logger });
  const onState = vi.fn();
  store.subscribe(onState);
  const context = { speech, logger, store };
  const router = new Router();
  register(router, context);
  const server = createServer((req, res) => {
    void router.handle(req, res).then((handled) => {
      if (!handled) sendJson(res, 404, { ok: false });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  h = {
    root, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    speech, calls: fake.calls, store, before: store.get(), onState, logger,
  };
  return h;
}

afterEach(async () => {
  if (!h) return;
  const x = h;
  h = undefined;
  x.server.closeAllConnections();
  await new Promise<void>((resolve) => x.server.close(() => resolve()));
  x.store.close();
  rmSync(x.root, { recursive: true, force: true });
  expect(x.store.get()).toBe(x.before);
  expect(x.onState).not.toHaveBeenCalled();
});

async function post(x: Harness, body: unknown) {
  const res = await fetch(`${x.base}/api/speech`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as { ok: boolean; audioUrl?: string; error?: string } };
}

describe('POST /api/speech', () => {
  it('修剪文字，按方言使用配置声音，并返回合成音频地址', async () => {
    const engine = vi.fn<TtsEngine>(async () => new Uint8Array([0xff, 0xf3, 1, 2]));
    const x = await start({ engine });
    const yue = await post(x, { text: '  听听怎么走  ', lang: 'yue' });
    const cmn = await post(x, { text: '听听怎么走', lang: 'cmn' });
    for (const result of [yue, cmn]) {
      expect(result).toEqual({ status: 200, body: { ok: true, audioUrl: expect.stringMatching(/^\/media\/tts\/[0-9a-f]{40}\.mp3$/) } });
      const file = x.speech.ttsFileForUrl(result.body.audioUrl!);
      expect([...readFileSync(file!)]).toEqual([0xff, 0xf3, 1, 2]);
    }
    expect(yue.body.audioUrl).not.toBe(cmn.body.audioUrl);
    expect(engine.mock.calls).toEqual([
      ['听听怎么走', EDGE_TTS.voices.yue, EDGE_TTS.rate],
      ['听听怎么走', EDGE_TTS.voices.cmn, EDGE_TTS.rate],
    ]);
  });

  it('允许修剪后正好 2000 字的文字', async () => {
    const x = await start();
    const text = '字'.repeat(2000);
    expect((await post(x, { text: ` ${text} `, lang: 'cmn' })).status).toBe(200);
    expect(x.calls).toEqual([{ text, voice: EDGE_TTS.voices.cmn }]);
  });

  it.each([
    ['空白', { text: ' \n\t ', lang: 'yue' }],
    ['空字符串', { text: '', lang: 'yue' }],
    ['过长', { text: '字'.repeat(2001), lang: 'yue' }],
    ['非字符串', { text: 123, lang: 'cmn' }],
    ['缺少文字', { lang: 'cmn' }],
    ['不支持的方言', { text: '你好', lang: 'en' }],
    ['缺少方言', { text: '你好' }],
  ])('%s 返回 400，不调用合成引擎', async (_name, body) => {
    const x = await start();
    const result = await post(x, body);
    expect(result).toMatchObject({ status: 400, body: { ok: false, error: expect.any(String) } });
    expect(x.calls).toHaveLength(0);
  });

  it('无效 JSON 沿用路由器的 400 错误响应', async () => {
    const x = await start();
    const res = await fetch(`${x.base}/api/speech`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: expect.any(String) });
    expect(x.calls).toHaveLength(0);
  });

  it('重复和并发请求复用 SpeechService 缓存，仅合成一次', async () => {
    const gate = deferred<Uint8Array>();
    const x = await start({ engine: () => gate.promise });
    const synthesize = vi.spyOn(x.speech, 'synthesize');
    const body = { text: '同一段路线说明', lang: 'yue' };
    const first = post(x, body);
    const second = post(x, body);
    try {
      await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
      expect(x.calls).toHaveLength(1);
    } finally {
      gate.resolve(new Uint8Array([0xff, 0xf3, 1, 2]));
    }
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(a.body.audioUrl).toBeDefined();
    expect(b).toEqual(a);
    expect(await post(x, body)).toEqual(a);
    expect(x.calls).toHaveLength(1);
  });

  it('浏览器语音配置返回无 URL 的成功响应，供前端朗读', async () => {
    const x = await start({ browser: true });
    expect(await post(x, { text: '浏览器朗读', lang: 'yue' })).toEqual({ status: 200, body: { ok: true } });
    expect(x.calls).toHaveLength(0);
    expect(x.logger.warn).not.toHaveBeenCalled();
  });

  it('合成失败时返回无 URL 的成功响应，不泄露提供方异常', async () => {
    const x = await start({ engine: async () => { throw new Error('private provider failure'); } });
    expect(await post(x, { text: '失败后仍可朗读', lang: 'cmn' })).toEqual({ status: 200, body: { ok: true } });
    expect(x.calls).toHaveLength(1);
    expect(x.logger.warn).toHaveBeenCalledOnce();
  });
});
