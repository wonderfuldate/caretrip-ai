import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { HttpError, readJson, readRaw, Router, sendJson } from './router';

function makeRouter(): Router {
  const router = new Router();
  router.get('/api/profile/:id', ({ params }) => ({ ok: true, kind: 'param', id: params.id }));
  router.get('/api/profile/export', () => ({ ok: true, kind: 'static' }));
  router.patch('/api/profile/:id', async ({ req, params }) => ({ ok: true, id: params.id, body: await readJson(req) }));
  router.delete('/api/profile/:id', () => undefined);
  router.get('/api/items/:a/sub/:b', ({ params, query }) => ({ ok: true, params, q: query.get('q') }));
  router.post('/api/echo', async ({ req }) => ({ ok: true, body: await readJson(req, 64) }));
  router.post('/api/raw', async ({ req }) => ({ ok: true, size: (await readRaw(req, 16)).length }));
  router.post('/api/fail', () => {
    throw new HttpError(409, '已经下过单了', { extra: { orderId: 'o1' } });
  });
  router.post('/api/crash', () => {
    throw new Error('secret internal detail');
  });
  router.post('/api/zod', async ({ req }) => z.object({ name: z.string() }).parse(await readJson(req)));
  router.get('/api/custom', ({ res }) => {
    sendJson(res, 201, { ok: true, custom: true });
  });
  return router;
}

let server: Server;
let base: string;

beforeAll(async () => {
  const router = makeRouter();
  server = createServer((req, res) => {
    void router.handle(req, res).then((handled) => {
      if (!handled) sendJson(res, 404, { ok: false, error: 'fallback' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string, body?: string | Uint8Array<ArrayBuffer>) {
  const res = await fetch(base + path, { method, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

describe('Router.match', () => {
  it('静态段优先于参数段，与注册顺序无关', () => {
    const router = makeRouter();
    const m = router.match('GET', '/api/profile/export');
    expect(m.kind === 'found' && m.route.pattern).toBe('/api/profile/export');
    const p = router.match('GET', '/api/profile/p1');
    expect(p.kind === 'found' && p.params).toEqual({ id: 'p1' });
  });

  it('同一方法和路径重复注册时报错', () => {
    const router = new Router();
    router.get('/api/x/:id', () => 1);
    expect(() => router.get('/api/x/:other', () => 2)).toThrow(/重复/);
  });
});

describe('Router.handle', () => {
  it('解析并解码路径参数和查询参数', async () => {
    const r = await call('GET', '/api/items/%E5%A6%88%E5%A6%88/sub/b%201?q=hi');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, params: { a: '妈妈', b: 'b 1' }, q: 'hi' });
  });

  it('末尾斜杠和 HEAD 请求按 GET 处理', async () => {
    expect((await call('GET', '/api/profile/p1/')).json).toEqual({ ok: true, kind: 'param', id: 'p1' });
    const head = await fetch(`${base}/api/profile/p1`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('PATCH 读取 JSON，DELETE 返回 undefined 时发送 { ok: true }', async () => {
    expect((await call('PATCH', '/api/profile/p2', JSON.stringify({ text: '膝盖不好' }))).json).toEqual({
      ok: true,
      id: 'p2',
      body: { text: '膝盖不好' },
    });
    expect((await call('DELETE', '/api/profile/p2')).json).toEqual({ ok: true });
  });

  it('路径存在但方法不对时返回 405 和 Allow', async () => {
    const r = await call('POST', '/api/profile/p1');
    expect(r.status).toBe(405);
    expect(r.json.ok).toBe(false);
    expect(r.headers.get('allow')).toBe('DELETE, GET, HEAD, PATCH');
  });

  it('没有路由匹配时交给调用方处理', async () => {
    const r = await call('GET', '/api/nothing');
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ ok: false, error: 'fallback' });
  });

  it('HttpError 返回对应状态码、错误信息和额外字段', async () => {
    const r = await call('POST', '/api/fail');
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ ok: false, error: '已经下过单了', orderId: 'o1' });
  });

  it('其他异常返回 500，不泄露错误细节', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('POST', '/api/crash');
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(r.json).toEqual({ ok: false, error: '服务内部错误' });
  });

  it('zod 校验失败返回 400', async () => {
    const r = await call('POST', '/api/zod', JSON.stringify({ name: 1 }));
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/请求参数不正确/);
    expect((await call('POST', '/api/zod', JSON.stringify({ name: '妈妈' }))).json).toEqual({ name: '妈妈' });
  });

  it('handler 自行发送响应时不再重复发送', async () => {
    const r = await call('GET', '/api/custom');
    expect(r.status).toBe(201);
    expect(r.json).toEqual({ ok: true, custom: true });
  });
});

describe('readJson 与 readRaw', () => {
  it('合法 JSON 原样返回，空请求体返回 undefined', async () => {
    expect((await call('POST', '/api/echo', '{"a":[1,2]}')).json).toEqual({ ok: true, body: { a: [1, 2] } });
    expect((await call('POST', '/api/echo')).json).toEqual({ ok: true });
  });

  it('非法 JSON 返回 400', async () => {
    const r = await call('POST', '/api/echo', '{not json');
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/JSON/);
  });

  it('超过上限返回 413（声明了长度）', async () => {
    const r = await call('POST', '/api/echo', JSON.stringify({ text: 'x'.repeat(100) }));
    expect(r.status).toBe(413);
    expect(r.json.ok).toBe(false);
  });

  it('超过上限返回 413（分块传输，没有声明长度）', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/raw`, { method: 'POST', headers: { 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.write(Buffer.alloc(10));
      req.write(Buffer.alloc(10));
      req.end();
    });
    expect(status).toBe(413);
    expect((await call('POST', '/api/raw', new Uint8Array(16))).json).toEqual({ ok: true, size: 16 });
  });
});
