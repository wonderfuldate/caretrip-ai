import { describe, expect, it } from 'vitest';
import { ApiError, buildUrl, createApiClient, errorMessage } from './api';

interface Call {
  url: string;
  init: RequestInit;
}

function client(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const api = createApiClient(async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  });
  return { api, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('buildUrl', () => {
  it('拼接查询参数，省略空值并编码', () => {
    expect(buildUrl('/api/elder/ask')).toBe('/api/elder/ask');
    expect(buildUrl('/api/elder/ask', { text: '几点出门？', lang: undefined, n: 2, b: false, x: null })).toBe(
      '/api/elder/ask?text=%E5%87%A0%E7%82%B9%E5%87%BA%E9%97%A8%EF%BC%9F&n=2&b=false',
    );
    expect(buildUrl('/a?x=1', { y: 'z' })).toBe('/a?x=1&y=z');
    expect(buildUrl('/a', {})).toBe('/a');
  });
});

describe('createApiClient', () => {
  it('GET 解析 JSON', async () => {
    const { api, calls } = client(() => json(200, { ok: true, version: 3 }));
    await expect(api.get<{ version: number }>('/api/state')).resolves.toEqual({ ok: true, version: 3 });
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it('POST、PATCH 发送 JSON 请求体', async () => {
    const { api, calls } = client(() => json(200, { ok: true }));
    await api.post('/api/chat', { text: '换成高铁' });
    await api.patch('/api/profile/p1', { text: '膝盖不好' }, { query: { a: 1 } });
    await api.delete('/api/profile/p1');
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ['POST', '/api/chat'],
      ['PATCH', '/api/profile/p1?a=1'],
      ['DELETE', '/api/profile/p1'],
    ]);
    expect(calls[0]!.init.body).toBe('{"text":"换成高铁"}');
    expect((calls[0]!.init.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect((calls[2]!.init.headers as Record<string, string>)['content-type']).toBeUndefined();
  });

  it('postAudio 上传录音，Content-Type 为 audio/wav，并带上查询参数', async () => {
    const { api, calls } = client(() => json(200, { ok: true, recognized: true }));
    const wav = new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' });
    await api.postAudio('/api/elder/ask', wav, { query: { text: '几点出门' } });
    expect(calls[0]!.url).toBe(`/api/elder/ask?text=${encodeURIComponent('几点出门')}`);
    expect(calls[0]!.init.body).toBe(wav);
    expect((calls[0]!.init.headers as Record<string, string>)['content-type']).toBe('audio/wav');

    await api.postAudio('/api/media', new Blob([new Uint8Array(4)]));
    expect((calls[1]!.init.headers as Record<string, string>)['content-type']).toBe('audio/wav');
  });

  it('服务端出错时抛出 ApiError，带状态码和服务端的错误文案', async () => {
    const { api } = client(() => json(409, { ok: false, error: '还没有行程卡' }));
    const err = await api.post('/api/elder/ask', { faqId: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, kind: 'http', method: 'POST', path: '/api/elder/ask', message: '还没有行程卡' });
    expect((err as ApiError).body).toEqual({ ok: false, error: '还没有行程卡' });
    expect(errorMessage(err)).toBe('还没有行程卡');
  });

  it('没有服务端文案时给出默认提示', async () => {
    const { api } = client(() => new Response('<html>Bad Gateway</html>', { status: 502 }));
    await expect(api.get('/api/state')).rejects.toMatchObject({ status: 502, kind: 'http', message: '服务暂时连不上，请稍后再试' });
  });

  it('成功但响应不是 JSON 时抛出 parse 错误；空响应返回 undefined', async () => {
    const { api } = client(({ url }) => (url === '/empty' ? new Response('', { status: 200 }) : new Response('oops', { status: 200 })));
    await expect(api.get('/x')).rejects.toMatchObject({ kind: 'parse', status: 200 });
    await expect(api.get('/empty')).resolves.toBeUndefined();
  });

  it('连不上时抛出 network 错误', async () => {
    const { api } = client(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(api.get('/api/state')).rejects.toMatchObject({ kind: 'network', status: 0 });
  });

  it('超时后中止请求，抛出 timeout 错误', async () => {
    const { api, calls } = client(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const err = await api.get('/api/slow', { timeoutMs: 30 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'timeout', status: 0 });
    expect((err as ApiError).message).toContain('超时');
    expect(calls[0]!.init.signal?.aborted).toBe(true);
  });

  it('调用方取消时抛出 aborted 错误', async () => {
    const { api } = client(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const controller = new AbortController();
    const p = api.get('/api/slow', { signal: controller.signal });
    controller.abort();
    await expect(p).rejects.toMatchObject({ kind: 'aborted' });
  });
});
