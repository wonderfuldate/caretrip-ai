// 回忆短片接口（任务 13.2）的测试：真实 HTTP 服务、演示数据编译的行程卡、server/data/memory 的预置照片（拷到临时根目录），
// 假的模型网关，真实的 SpeechService 配假的合成引擎。每个用例用独立的应用和临时目录。
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { DemoState } from '../../shared/types';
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
const MEMORY_SRC = fileURLToPath(new URL('../data/memory', import.meta.url));
type AnyObj = Record<string, any>;

interface Harness {
  root: string;
  app: App;
  server: Server;
  base: string;
  gateway: FakeGateway;
}

let h: Harness | undefined;

function endedState(): DemoState {
  const s = demoQaState(ds, '2026-11-01T19:00:00+08:00');
  s.tripCard!.tripEnded = true;
  return s;
}

async function start(state: DemoState = endedState()): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'xiaoxing-memory-'));
  cpSync(MEMORY_SRC, join(root, 'server', 'data', 'memory'), { recursive: true });
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const gateway = new FakeGateway();
  const speech = new SpeechService({
    rootDir: root,
    dataDir: join(root, 'speech'),
    tts: EDGE_TTS,
    logger: quiet,
    asrEngine: async () => {
      throw new Error('回忆短片不用语音识别');
    },
    ttsEngine: async () => new Uint8Array([0xff, 0xf3, 1, 2]),
  });
  const app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state, logger: quiet }),
    gateway: gateway as unknown as ModelGateway,
    speech,
    logger: quiet,
    scheduler: false,
  });
  const server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const x = { root, app, server, gateway, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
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

const narration = (n: number) =>
  fakeResult([], JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ dialect: `旁白${i + 1}`, mandarin: `字幕${i + 1}` })) }));

async function call(x: Harness, method: 'GET' | 'POST', path: string) {
  const res = await fetch(`${x.base}${path}`, { method });
  return { status: res.status, body: (await res.json()) as AnyObj };
}

describe('回忆短片接口', () => {
  it('GET /api/memory 没有时为 null；POST /api/memory/generate 生成后两边一致；一键重置清掉', async () => {
    const x = await start();
    expect(await call(x, 'GET', '/api/memory')).toEqual({ status: 200, body: { ok: true, memory: null } });

    x.gateway.push(narration(6));
    const g = await call(x, 'POST', '/api/memory/generate');
    expect(g.status).toBe(200);
    expect(g.body.memory).toMatchObject({ status: 'ready', title: '爸妈北京之旅' });
    expect(g.body.memory.scenes.map((s: AnyObj) => s.dateLabel)).toEqual(['10月28日', '10月29日', '10月30日', '10月31日', '11月1日', '11月1日']);
    expect((await call(x, 'GET', '/api/memory')).body.memory).toEqual(g.body.memory);

    // 场景里的预置照片和语音都能取到
    const photo = await fetch(`${x.base}${g.body.memory.scenes[1].photoUrl}`);
    expect(photo.status).toBe(200);
    const audio = await fetch(`${x.base}${g.body.memory.scenes[1].audioUrl}`);
    expect(audio.status).toBe(200);

    // 重复生成换成新的一段
    x.gateway.push(narration(6));
    const again = await call(x, 'POST', '/api/memory/generate');
    expect(again.body.memory.id).not.toBe(g.body.memory.id);

    expect((await fetch(`${x.base}/api/demo/reset`, { method: 'POST' })).status).toBe(200);
    expect(x.app.ctx.store.get().memory).toBeUndefined();
    expect((await call(x, 'GET', '/api/memory')).body.memory).toBeNull();
  });

  it('没有行程卡时 409', async () => {
    const s = endedState();
    delete s.tripCard;
    const x = await start(s);
    const r = await call(x, 'POST', '/api/memory/generate');
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ ok: false, error: expect.stringContaining('行程卡') });
    expect(x.gateway.requests).toHaveLength(0);
  });

  it('GET /memory-photos/:file 返回图片；路径穿越、非图片或不存在时 404', async () => {
    const x = await start();
    const ok = await fetch(`${x.base}/memory-photos/temple-of-heaven.jpg`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(new Uint8Array(readFileSync(join(MEMORY_SRC, 'temple-of-heaven.jpg'))));
    for (const p of ['/memory-photos/..%2F..%2Fstations.json', '/memory-photos/..%5Cmemory.json', '/memory-photos/memory.json', '/memory-photos/CREDITS.md', '/memory-photos/nope.jpg']) {
      expect((await fetch(`${x.base}${p}`)).status, p).toBe(404);
    }
  });
});
