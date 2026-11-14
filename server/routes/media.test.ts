// POST /api/media（语音留言上传）和 /media/ 取回的接口测试：不连中转站和微软语音。
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeWav } from '../../shared/wav';
import type { ModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { loadRealDataset } from '../orders/test-plan';
import { createInitialState, StateStore } from '../state/store';
import { FakeDialectGateway, fakeSpeech } from '../tripcard/test-dialect-gateway';
import { MEDIA_AUDIO_LIMIT } from './media';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let root: string;
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-media-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  app = createApp({
    loaded,
    dataset: loadRealDataset(),
    store: new StateStore({ state: createInitialState(), logger: quiet }),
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

async function upload(body: Uint8Array | string, contentType: string) {
  const res = await fetch(`${base}/api/media`, {
    method: 'POST',
    headers: { 'content-type': contentType },
    // 复制成 ArrayBuffer 支撑的 Uint8Array（fetch 的 BodyInit 类型要求）
    body: typeof body === 'string' ? body : new Uint8Array(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const mediaFiles = () => readdirSync(app.ctx.mediaDir);

/** 16 位单声道静音 WAV */
const silentWav = (seconds: number, rate = 16000) => encodeWav(new Int16Array(Math.round(seconds * rate)), rate);

describe('POST /api/media', () => {
  it('WAV 录音：保存到 media 目录，返回地址和时长，可以从 /media/ 取回', async () => {
    const wav = silentWav(2);
    const r = await upload(wav, 'audio/wav');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      ok: true,
      url: expect.stringMatching(/^\/media\/voice-[0-9a-f-]{36}\.wav$/),
      contentType: 'audio/wav',
      bytes: wav.length,
      durationSec: 2,
    });
    const name = (r.body.url as string).slice('/media/'.length);
    expect(new Uint8Array(readFileSync(join(app.ctx.mediaDir, name)))).toEqual(wav);

    const got = await fetch(`${base}${r.body.url}`);
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('audio/wav');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(wav);
  });

  it('webm 录音（带 codecs 参数）保存为 .webm，按 audio/webm 取回', async () => {
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
    const r = await upload(webm, 'audio/webm;codecs=opus');
    expect(r.status).toBe(200);
    expect(r.body.url).toMatch(/^\/media\/voice-[0-9a-f-]{36}\.webm$/);
    expect(r.body.contentType).toBe('audio/webm');
    expect(r.body.durationSec).toBeUndefined();
    const got = await fetch(`${base}${r.body.url}`);
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('audio/webm');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(webm);
  });

  it('30 秒的 WAV 可以上传，超过 30 秒的返回 400', async () => {
    const ok = await upload(silentWav(30, 8000), 'audio/wav');
    expect(ok.status).toBe(200);
    expect(ok.body.durationSec).toBe(30);

    const before = mediaFiles().length;
    const long = await upload(silentWav(32, 8000), 'audio/wav');
    expect(long.status).toBe(400);
    expect(long.body).toMatchObject({ ok: false, error: '语音留言最长 30 秒，这段有 32 秒' });
    expect(mediaFiles()).toHaveLength(before);
  });

  it('不是录音的类型返回 415，不保存文件', async () => {
    const before = mediaFiles().length;
    const html = await upload('<script>alert(1)</script>', 'text/html');
    expect(html.status).toBe(415);
    expect(html.body.error).toBe('只能上传录音（Content-Type 应为 audio/*）');
    const flac = await upload(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), 'audio/flac');
    expect(flac.status).toBe(415);
    expect(flac.body.error).toBe('不支持的录音格式：audio/flac');
    expect(mediaFiles()).toHaveLength(before);
  });

  it('空录音、内容与类型不符、WAV 无法解析时返回 400', async () => {
    const before = mediaFiles().length;
    expect((await upload(new Uint8Array(0), 'audio/webm')).body.error).toBe('录音是空的，请重新录一段');
    const fake = await upload('<html>not audio</html>', 'audio/wav');
    expect(fake.status).toBe(400);
    expect(fake.body.error).toBe('录音内容与类型 audio/wav 不符');
    // 有 RIFF/WAVE 文件头，但没有 fmt 和 data 块
    const broken = await upload(new Uint8Array([...'RIFF'].map((c) => c.charCodeAt(0)).concat([4, 0, 0, 0], [...'WAVE'].map((c) => c.charCodeAt(0)))), 'audio/wav');
    expect(broken.status).toBe(400);
    expect(broken.body.error).toMatch(/^录音文件无法识别/);
    expect(mediaFiles()).toHaveLength(before);
  });

  it('超过 2MB 返回 413', async () => {
    const big = new Uint8Array(MEDIA_AUDIO_LIMIT + 1);
    big.set(silentWav(0.1));
    const r = await upload(big, 'audio/wav');
    expect(r.status).toBe(413);
    expect(r.body.error).toBe('请求内容超过 2MB');
  });
});

describe('GET /media/{文件名}', () => {
  it('只提供 media 目录下的简单文件名，越界和隐藏文件返回 404', async () => {
    // media 目录的上一级（数据目录）里放一个文件
    writeFileSync(join(app.ctx.config.dataDir, 'secret.txt'), 'secret');
    writeFileSync(join(app.ctx.mediaDir, '.hidden.wav'), 'x');
    for (const path of ['/media/..%2Fsecret.txt', '/media/%2e%2e%2fsecret.txt', '/media/..%5Csecret.txt', '/media/.hidden.wav', '/media/voice-missing.wav']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain('secret');
    }
    // 未经客户端规范化的原始路径
    const raw = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      get(`${base}/media/../secret.txt`, { path: '/media/../secret.txt' }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      }).on('error', reject);
    });
    expect(raw.status).toBe(404);
    expect(raw.body).not.toContain('secret');
    expect(existsSync(join(app.ctx.config.dataDir, 'secret.txt'))).toBe(true);
  });
});
