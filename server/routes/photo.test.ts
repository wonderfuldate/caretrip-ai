// 拍照问路接口的测试：真实 HTTP 服务、演示数据编译的行程卡和 server/data/photos 的预置照片（拷到临时根目录），
// 假的模型网关，真实的 SpeechService 配假的合成引擎（不访问微软语音）。每个用例用独立的应用和临时目录。
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { DemoState } from '../../shared/types';
import type { InputContentPart, InputItem, ModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { MAX_PHOTO_BYTES, PHOTO_UNCLEAR } from '../elder/photo';
import { demoQaState } from '../elder/test-qa-fixture';
import { loadRealDataset } from '../orders/test-plan';
import { FakeGateway, fakeResult } from '../planner/test-fake-gateway';
import { SpeechService } from '../speech';
import { StateStore } from '../state/store';
import { EDGE_TTS } from '../tripcard/test-dialect-gateway';

const ds = loadRealDataset();
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const PHOTOS_SRC = fileURLToPath(new URL('../data/photos', import.meta.url));
/** 去程到站后出站：北京西站，陪行在“出站” */
const ARRIVE_AT = '2026-10-28T18:30:00+08:00';
const YUE_VOICE = 'zh-HK-HiuGaaiNeural';
const TTS_URL_RE = /^\/media\/tts\/[0-9a-f]{40}\.mp3$/;
const NORTH_EXIT = 'bj-west-north-exit-2';
type AnyObj = Record<string, any>;

interface Harness {
  root: string;
  app: App;
  server: Server;
  base: string;
  gateway: FakeGateway;
  tts: { text: string; voice: string }[];
}

let h: Harness | undefined;

function arriveState(): DemoState {
  const s = demoQaState(ds, ARRIVE_AT);
  const leg = s.tripCard!.legs.find((l) => l.direction === 'outbound')!;
  leg.current = leg.steps.findIndex((x) => x.key === 'exit');
  return s;
}

/** state 为 null 时没有行程卡 */
async function start(state: DemoState | null = arriveState()): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'xiaoxing-photo-'));
  cpSync(PHOTOS_SRC, join(root, 'server', 'data', 'photos'), { recursive: true });
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const x = { root, tts: [], gateway: new FakeGateway() } as unknown as Harness;
  const speech = new SpeechService({
    rootDir: root,
    dataDir: join(root, 'speech'),
    tts: EDGE_TTS,
    logger: quiet,
    asrEngine: async () => {
      throw new Error('拍照问路不用语音识别');
    },
    ttsEngine: async (text, voice) => {
      x.tts.push({ text, voice });
      return new Uint8Array([0xff, 0xf3, 1, 2]);
    },
  });
  const initial = state ?? arriveState();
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
});

async function postJson(x: Harness, body: unknown) {
  const res = await fetch(`${x.base}/api/elder/photo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as AnyObj };
}

async function postImage(x: Harness, bytes: Uint8Array<ArrayBuffer>, type = 'image/jpeg') {
  const res = await fetch(`${x.base}/api/elder/photo`, { method: 'POST', headers: { 'content-type': type }, body: bytes });
  return { status: res.status, body: (await res.json()) as AnyObj };
}

const modelJson = (o: { signText: string; matched: boolean; directionMandarin: string; directionDialect: string }) => fakeResult([], JSON.stringify(o));

/** 发给模型的 user 消息内容 */
function userParts(x: Harness, i = 0): InputContentPart[] {
  const input = x.gateway.requests[i]!.request.input as InputItem[];
  expect(input).toHaveLength(1);
  const msg = input[0] as { role: string; content: InputContentPart[] };
  expect(msg.role).toBe('user');
  return msg.content;
}

const NORTH_JPG = new Uint8Array(readFileSync(join(PHOTOS_SRC, `${NORTH_EXIT}.jpg`)));

describe('预置照片', () => {
  it('GET /api/elder/photo/presets 列出 photos.json 里的照片（不需要行程卡）', async () => {
    const x = await start(null);
    const res = await fetch(`${x.base}/api/elder/photo/presets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AnyObj;
    expect(body.ok).toBe(true);
    expect(body.presets.length).toBeGreaterThanOrEqual(4);
    expect(body.presets[0]).toEqual({ id: NORTH_EXIT, title: '北京西站·北2出站口', url: `/photos/${NORTH_EXIT}.jpg`, scene: 'rail' });
    expect(new Set(body.presets.map((p: AnyObj) => p.scene))).toEqual(new Set(['rail', 'airport', 'attraction']));
  });

  it('GET /photos/:file 返回图片；不是简单文件名、不是图片或不存在时 404', async () => {
    const x = await start(null);
    const ok = await fetch(`${x.base}/photos/${NORTH_EXIT}.jpg`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/jpeg');
    expect(ok.headers.get('cache-control')).toContain('max-age');
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(NORTH_JPG);
    for (const p of ['/photos/..%2F..%2Fstations.json', '/photos/..%5Cstations.json', '/photos/photos.json', '/photos/CREDITS.md', '/photos/nope.jpg']) {
      expect((await fetch(`${x.base}${p}`)).status, p).toBe(404);
    }
  });
});

describe('POST /api/elder/photo', () => {
  it('预置照片：模型 JSON → 方言回答和语音，写入 lastPhotoAnswer、照片记录和时间线；资料里有当前车站，输入里有照片', async () => {
    const x = await start();
    x.gateway.push(
      modelJson({
        signText: '北2出站口',
        matched: true,
        directionMandarin: '往前走，从北2出站口出站，张师傅在外面等。',
        directionDialect: '向前行，喺北2出站口出站，张师傅喺出面等。',
      }),
    );
    const r = await postJson(x, { presetId: NORTH_EXIT });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      ok: true,
      id: expect.stringMatching(/^photo-answer-/),
      at: ARRIVE_AT,
      orderId: 'TC202610260001',
      realAt: expect.any(Number),
      photoUrl: `/photos/${NORTH_EXIT}.jpg`,
      matched: true,
      dialect: '向前行，喺北2出站口出站，张师傅喺出面等。',
      mandarin: '往前走，从北2出站口出站，张师傅在外面等。',
      audioUrl: expect.stringMatching(TTS_URL_RE),
      signText: '北2出站口',
      presetId: NORTH_EXIT,
      title: '北京西站·北2出站口',
      ms: expect.any(Number),
    });
    expect(x.tts).toEqual([{ text: r.body.dialect, voice: YUE_VOICE }]);

    const state = x.app.ctx.store.get();
    const { ok: _ok, ms: _ms, ...answer } = r.body;
    expect(state.lastPhotoAnswer).toEqual(answer);
    expect(state.photos).toEqual([
      { id: expect.stringMatching(/^photo-/), url: `/photos/${NORTH_EXIT}.jpg`, at: ARRIVE_AT, date: '2026-10-28', presetId: NORTH_EXIT, title: '北京西站·北2出站口' },
    ]);
    expect(state.timeline.at(-1)).toMatchObject({ source: 'elder', text: '妈妈拍照问路：北2出站口 → 往前走，从北2出站口出站，张师傅在外面等。' });

    expect(x.gateway.requests).toHaveLength(1);
    const req = x.gateway.requests[0]!.request;
    expect(req.textFormat?.name).toBe('photo_direction');
    expect(req.developer).toContain('只依据照片和下面的【当前情况】【车站、机场和景点资料】回答');
    expect(req.developer).toContain('广州话');
    expect(req.developer).toContain('刚到北京西站');
    expect(req.developer).toMatch(/当前陪行步骤：第 \d 步/);
    expect(req.developer).toContain('- 北京西站（高铁站）：出站：');
    expect(req.developer).toContain('北出站口接站区');
    const pickup = x.app.ctx.store.get().plan!.pickup!;
    expect(req.developer).toContain(pickup.name);
    const [text, image] = userParts(x);
    expect(text).toMatchObject({ type: 'input_text' });
    expect((text as { text: string }).text).toContain('参考：牌子上的文字可能是：北2出站口');
    expect(image).toMatchObject({ type: 'input_image', detail: 'low' });
    expect((image as { image_url: string }).image_url).toBe(`data:image/jpeg;base64,${Buffer.from(NORTH_JPG).toString('base64')}`);
  });

  it('游玩日的故宫照片：资料里带故宫的入口和代步设施', async () => {
    const x = await start(demoQaState(ds, '2026-10-29T09:30:00+08:00'));
    x.gateway.push(modelJson({ signText: '← 故宫检票处', matched: true, directionMandarin: '往左走去检票处。', directionDialect: '向左边行去检票处。' }));
    const r = await postJson(x, { presetId: 'palace-museum-meridian-signs' });
    expect(r.body).toMatchObject({ matched: true, dialect: '向左边行去检票处。' });
    const dev = x.gateway.requests[0]!.request.developer!;
    expect(dev).toContain('- 故宫博物院（景点）：入口：');
    expect(dev).toContain('代步：');
  });

  it('matched 为 false：固定回答“看不清楚”，引导用求助卡', async () => {
    const x = await start();
    x.gateway.push(modelJson({ signText: '麦当劳', matched: false, directionMandarin: '', directionDialect: '' }));
    const r = await postJson(x, { presetId: NORTH_EXIT });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ matched: false, dialect: PHOTO_UNCLEAR.yue, mandarin: PHOTO_UNCLEAR.mandarin, signText: '麦当劳' });
    expect(r.body.audioUrl).toMatch(TTS_URL_RE);
    expect(x.app.ctx.store.get().lastPhotoAnswer).toMatchObject({ matched: false, dialect: PHOTO_UNCLEAR.yue });
    expect(x.app.ctx.store.get().timeline.at(-1)!.text).toBe(`妈妈拍照问路：麦当劳 → ${PHOTO_UNCLEAR.mandarin}`);
  });

  it('模型出错或输出不是 JSON：同样回答“看不清楚”', async () => {
    const x = await start();
    x.gateway.push(new Error('调用超时（超过 15 秒）'), fakeResult([], '我看不太清'));
    for (let i = 0; i < 2; i += 1) {
      const r = await postJson(x, { presetId: NORTH_EXIT });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ matched: false, dialect: PHOTO_UNCLEAR.yue, mandarin: PHOTO_UNCLEAR.mandarin });
      expect(r.body.signText).toBeUndefined();
    }
    expect(x.app.ctx.store.get().photos).toHaveLength(2);
    expect(x.app.ctx.store.get().timeline.at(-1)!.text).toBe(`妈妈拍照问路：没认出牌子 → ${PHOTO_UNCLEAR.mandarin}`);
  });

  it('上传照片：存进 media 目录并记入照片，模型看原图（不带文字参考）', async () => {
    const x = await start();
    x.gateway.push(modelJson({ signText: '↑ 北2出站口', matched: true, directionMandarin: '往前走。', directionDialect: '向前行。' }));
    const r = await postImage(x, NORTH_JPG);
    expect(r.status).toBe(200);
    expect(r.body.photoUrl).toMatch(/^\/media\/photo-[0-9a-f-]{36}\.jpg$/);
    expect(r.body.presetId).toBeUndefined();
    const files = readdirSync(x.app.ctx.mediaDir).filter((f) => f.startsWith('photo-'));
    expect(files).toEqual([r.body.photoUrl.slice('/media/'.length)]);
    expect(new Uint8Array(readFileSync(join(x.app.ctx.mediaDir, files[0]!)))).toEqual(NORTH_JPG);
    expect(x.app.ctx.store.get().photos).toEqual([{ id: expect.any(String), url: r.body.photoUrl, at: ARRIVE_AT, date: '2026-10-28' }]);
    const served = await fetch(`${x.base}${r.body.photoUrl}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/jpeg');

    const [text, image] = userParts(x);
    expect((text as { text: string }).text).not.toContain('参考');
    expect(image).toMatchObject({ type: 'input_image', detail: 'auto' });
  });

  it('错误：超过 5MB 413，类型不对 415，内容与类型不符 415，预置照片不存在 404，没有行程卡 409', async () => {
    const x = await start();
    const big = new Uint8Array(MAX_PHOTO_BYTES + 1);
    big.set([0xff, 0xd8, 0xff]);
    expect((await postImage(x, big)).status).toBe(413);
    expect((await postImage(x, new Uint8Array([1, 2, 3]), 'text/plain')).status).toBe(415);
    expect((await postImage(x, new Uint8Array([0x47, 0x49, 0x46, 0x38]), 'image/gif')).status).toBe(415);
    expect((await postImage(x, NORTH_JPG, 'image/png')).status).toBe(415);
    expect(await postJson(x, { presetId: 'nope' })).toMatchObject({ status: 404, body: { ok: false, error: '没有这张预置照片' } });
    expect((await postJson(x, {})).status).toBe(400);
    expect(x.gateway.requests).toHaveLength(0);
    expect(readdirSync(x.app.ctx.mediaDir).filter((f) => f.startsWith('photo-'))).toEqual([]);
    expect(x.app.ctx.store.get().lastPhotoAnswer).toBeUndefined();
  });

  it('没有行程卡时 409，上传的照片也不保存', async () => {
    const x = await start(null);
    expect((await postJson(x, { presetId: NORTH_EXIT })).status).toBe(409);
    expect((await postImage(x, NORTH_JPG)).status).toBe(409);
    expect(existsSync(x.app.ctx.mediaDir) ? readdirSync(x.app.ctx.mediaDir).filter((f) => f.startsWith('photo-')) : []).toEqual([]);
  });
});
