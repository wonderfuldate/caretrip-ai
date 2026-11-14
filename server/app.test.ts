import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { SnapshotMessage } from '../shared/types';
import { createApp, loadAppDataset, mergeCallLogs, type App } from './app';
import { ModelsConfigSchema, resolveAppConfig } from './config';
import { loadDatasetFromDir } from './dataset';
import { parseRange } from './http/static';

/** 仓库中的演示数据 server/data */
const REPO_DATA_DIR = fileURLToPath(new URL('./data', import.meta.url));

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let root: string;
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-app-'));
  const webDir = join(root, 'web');
  mkdirSync(join(webDir, 'assets'), { recursive: true });
  writeFileSync(join(webDir, 'child.html'), '<!doctype html><title>child</title>');
  writeFileSync(join(webDir, 'elder.html'), '<!doctype html><title>elder</title>');
  writeFileSync(join(webDir, 'assets', 'app-abc.js'), 'console.log(1)');
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: webDir, OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  // 临时根目录下没有 server/data，直接传入仓库中的演示数据
  app = createApp({ loaded, logger: quiet, dataset: loadDatasetFromDir(REPO_DATA_DIR) });
  writeFileSync(join(app.ctx.mediaDir, 'clip.mp3'), Buffer.from('0123456789'));
  server = createServer(app.handler);
  app.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  app?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

async function json(path: string, init?: RequestInit) {
  const res = await fetch(`http://${base}${path}`, init);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function postJson(path: string, body: unknown) {
  return json(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

/** 连接 /ws，收集收到的快照 */
function openWs(): Promise<{ ws: WebSocket; messages: SnapshotMessage[]; next: () => Promise<SnapshotMessage> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}/ws`);
    const messages: SnapshotMessage[] = [];
    const waiters: ((m: SnapshotMessage) => void)[] = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as SnapshotMessage;
      messages.push(msg);
      waiters.shift()?.(msg);
    });
    ws.on('error', reject);
    ws.on('open', () =>
      resolve({
        ws,
        messages,
        next: () => new Promise((r) => waiters.push(r)),
      }),
    );
  });
}

describe('演示数据集', () => {
  it('ctx.dataset 已载入；首次启动的演示时钟从演示故事的下单时开始', () => {
    const story = app.ctx.dataset.getDemoStory();
    expect(story.demoStartAt).toBe('2026-10-26T20:00:00+08:00');
    expect(app.ctx.store.get().clock.baseDemo).toBe(story.demoStartAt);
  });

  it('数据目录不存在时抛错并写明目录', () => {
    const config = resolveAppConfig({}, join(root, 'no-such-root'));
    expect(() => loadAppDataset(config)).toThrow(/演示数据载入失败（.*no-such-root.*）/);
  });
});

describe('基础接口', () => {
  it('GET /api/health', async () => {
    const r = await json('/api/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, service: 'xiaoxing', version: 0 });
  });

  it('GET /api/state 返回当前快照', async () => {
    const r = await json('/api/state');
    expect(r.body.version).toBe(app.ctx.store.version);
    expect(r.body.state.modelOverrides).toEqual({});
  });

  it('GET /api/models 包含功能解析结果、语音提供方和调用记录，不含密钥', async () => {
    const res = await fetch(`http://${base}/api/models`);
    const text = await res.text();
    expect(text).not.toContain('sk-test');
    const body = JSON.parse(text);
    expect(body.features.map((f: { feature: string }) => f.feature)).toContain('planner');
    expect(body.speech.tts.provider).toBe('edge');
    expect(Array.isArray(body.calls)).toBe(true);
  });

  it('未知接口返回 JSON 404', async () => {
    const r = await json('/api/nope');
    expect(r.status).toBe(404);
    expect(r.body.ok).toBe(false);
  });
});

describe('POST /api/models/override 与 /ws 推送', () => {
  it('连接即收到快照；切换模型后版本增加并推送新快照；清除后恢复', async () => {
    const client = await openWs();
    const first = client.messages[0] ?? (await client.next());
    expect(first.type).toBe('snapshot');
    expect(first.version).toBe(app.ctx.store.version);
    expect(Math.abs(first.serverNow - Date.now())).toBeLessThan(5000);

    const nextSnap = client.next();
    const r = await postJson('/api/models/override', { feature: 'planner', model: 'gpt-test-model' });
    expect(r.body).toMatchObject({ ok: true, feature: 'planner', override: 'gpt-test-model' });
    expect(r.body.resolved).toMatchObject({ model: 'gpt-test-model', source: 'override' });
    const snap = await nextSnap;
    expect(snap.version).toBe(first.version + 1);
    expect(snap.serverNow).toBeGreaterThanOrEqual(first.serverNow);
    expect(snap.state.modelOverrides).toEqual({ planner: 'gpt-test-model' });

    const state = await json('/api/state');
    expect(state.body.version).toBe(first.version + 1);
    expect(app.ctx.gateway.resolve('planner').model).toBe('gpt-test-model');

    await postJson('/api/models/override', { feature: 'planner', model: null });
    expect(app.ctx.store.get().modelOverrides).toEqual({});
    client.ws.close();
  });

  it('同一轮事件循环中的多次更新合并成一次推送', async () => {
    const client = await openWs();
    if (client.messages.length === 0) await client.next();
    const before = app.ctx.store.version;
    app.ctx.store.update(() => {});
    app.ctx.store.update(() => {});
    app.ctx.store.update(() => {});
    const snap = await client.next();
    expect(snap.version).toBe(before + 3);
    await new Promise((r) => setTimeout(r, 50));
    expect(client.messages).toHaveLength(2);
    client.ws.close();
  });

  it('功能键或提供方不合法时返回 400', async () => {
    expect((await postJson('/api/models/override', { feature: 'nope', model: 'x' })).status).toBe(400);
    expect((await postJson('/api/models/override', { feature: 'tts', model: 'nope' })).status).toBe(400);
    expect((await postJson('/api/models/override', { model: 'x' })).status).toBe(400);
    const ok = await postJson('/api/models/override', { feature: 'tts', model: 'browser' });
    expect(ok.body.resolved).toMatchObject({ provider: 'browser', source: 'override' });
    await postJson('/api/models/override', { feature: 'tts', model: '' });
    expect(app.ctx.store.get().modelOverrides).toEqual({});
  });
});

describe('页面和静态资源', () => {
  it('/child、/elder 返回页面，/assets 长期缓存', async () => {
    const child = await fetch(`http://${base}/child`);
    expect(child.status).toBe(200);
    expect(child.headers.get('content-type')).toMatch(/text\/html/);
    expect(await child.text()).toContain('child');
    expect((await fetch(`http://${base}/elder/`)).status).toBe(200);
    const asset = await fetch(`http://${base}/assets/app-abc.js`);
    expect(asset.headers.get('cache-control')).toMatch(/immutable/);
  });

  it('页面没有构建时返回 503', async () => {
    const r = await fetch(`http://${base}/`);
    expect(r.status).toBe(503);
  });

  it('不允许越界访问', async () => {
    expect((await fetch(`http://${base}/..%2F..%2Fpackage.json`)).status).toBe(404);
    expect((await fetch(`http://${base}/media/..%2Fstate.json`)).status).toBe(404);
    expect((await fetch(`http://${base}/media/tts/../../x.mp3`)).status).toBe(404);
  });

  it('媒体文件支持 Range 请求', async () => {
    const full = await fetch(`http://${base}/media/clip.mp3`);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('audio/mpeg');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(await full.text()).toBe('0123456789');

    const part = await fetch(`http://${base}/media/clip.mp3`, { headers: { range: 'bytes=2-4' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10');
    expect(await part.text()).toBe('234');

    const bad = await fetch(`http://${base}/media/clip.mp3`, { headers: { range: 'bytes=20-' } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe('bytes */10');
  });

  it('静态资源只接受 GET 和 HEAD', async () => {
    expect((await fetch(`http://${base}/child`, { method: 'POST' })).status).toBe(405);
  });
});

describe('parseRange', () => {
  it('解析单段范围', () => {
    expect(parseRange('bytes=0-1', 10)).toEqual({ start: 0, end: 1 });
    expect(parseRange('bytes=5-', 10)).toEqual({ start: 5, end: 9 });
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange('bytes=8-100', 10)).toEqual({ start: 8, end: 9 });
  });

  it('超出文件时不可满足，格式不对或多段时忽略', () => {
    expect(parseRange('bytes=10-', 10)).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', 10)).toBe('unsatisfiable');
    expect(parseRange(undefined, 10)).toBeUndefined();
    expect(parseRange('bytes=5-2', 10)).toBeUndefined();
    expect(parseRange('bytes=0-1,3-4', 10)).toBeUndefined();
    expect(parseRange('items=0-1', 10)).toBeUndefined();
  });
});

describe('mergeCallLogs', () => {
  it('合并模型和语音调用记录，按时间倒序，最多 50 条', () => {
    const model = Array.from({ length: 30 }, (_, i) => ({
      id: `call-${i}`,
      at: new Date(Date.UTC(2026, 9, 26, 0, 0, i * 2)).toISOString(),
      feature: 'planner' as const,
      model: 'm',
      api: 'responses' as const,
      ms: 1,
      ok: true,
    }));
    const speech = Array.from({ length: 30 }, (_, i) => ({
      id: `speech-${i}`,
      at: new Date(Date.UTC(2026, 9, 26, 0, 0, i * 2 + 1)).toISOString(),
      feature: 'tts' as const,
      provider: 'edge',
      model: 'v',
      ms: 1,
      ok: true,
    }));
    const merged = mergeCallLogs(model, speech);
    expect(merged).toHaveLength(50);
    expect(merged[0]).toMatchObject({ id: 'speech-29', kind: 'speech' });
    expect(merged[1]).toMatchObject({ id: 'call-29', kind: 'model' });
    for (let i = 1; i < merged.length; i += 1) expect(merged[i - 1]!.at >= merged[i]!.at).toBe(true);
  });
});
