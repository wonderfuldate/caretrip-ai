// 小型路由器：GET/POST/PATCH/PUT/DELETE、路径参数（如 /api/profile/:id）、统一的 JSON 响应和错误处理。
// 约定：handler 返回值不为 undefined 时按 200 JSON 发送；返回 undefined 且没有自行响应时发送 { ok: true }。
// 抛出 HttpError 时返回对应状态码和 { ok: false, error }；抛出 zod 校验错误时返回 400；其他异常返回 500，不泄露堆栈。
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const METHODS: readonly Method[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export const DEFAULT_JSON_LIMIT = 1024 * 1024;
export const DEFAULT_RAW_LIMIT = 8 * 1024 * 1024;

/** 带状态码的错误；message 会返回给前端，写给用户看得懂的中文 */
export class HttpError extends Error {
  readonly status: number;
  /** 合并进错误响应体的额外字段 */
  readonly extra?: Record<string, unknown>;
  /** 额外的响应头，如 405 的 Allow */
  readonly headers?: Record<string, string>;

  constructor(status: number, message: string, options: { extra?: Record<string, unknown>; headers?: Record<string, string> } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (options.extra) this.extra = options.extra;
    if (options.headers) this.headers = options.headers;
  }
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** 去掉末尾斜杠后的路径 */
  path: string;
  /** 路径参数，已做 URL 解码 */
  params: Record<string, string>;
  query: URLSearchParams;
}

export type RouteHandler = (c: RouteContext) => unknown;

interface Route {
  method: Method;
  pattern: string;
  segments: { kind: 'static' | 'param'; value: string }[];
  /** 静态段优先于参数段：'1' 表示静态段，'0' 表示参数段，同长度的路由按字符串比较 */
  rank: string;
  handler: RouteHandler;
}

export type MatchResult =
  | { kind: 'found'; route: Route; params: Record<string, string> }
  | { kind: 'method'; allow: string[] }
  | { kind: 'none' };

function splitPath(path: string): string[] {
  return path.split('/').filter((s) => s !== '');
}

/** /api/x/ → /api/x；根路径保持 / */
export function normalizePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
}

export class Router {
  private readonly routes: Route[] = [];

  get(pattern: string, handler: RouteHandler): this {
    return this.on('GET', pattern, handler);
  }
  post(pattern: string, handler: RouteHandler): this {
    return this.on('POST', pattern, handler);
  }
  put(pattern: string, handler: RouteHandler): this {
    return this.on('PUT', pattern, handler);
  }
  patch(pattern: string, handler: RouteHandler): this {
    return this.on('PATCH', pattern, handler);
  }
  delete(pattern: string, handler: RouteHandler): this {
    return this.on('DELETE', pattern, handler);
  }

  on(method: Method, pattern: string, handler: RouteHandler): this {
    if (!METHODS.includes(method)) throw new Error(`不支持的方法：${method}`);
    if (!pattern.startsWith('/')) throw new Error(`路由必须以 / 开头：${pattern}`);
    const segments = splitPath(pattern).map((s) => {
      if (s.startsWith(':')) {
        const name = s.slice(1);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`路径参数名不合法：${pattern}`);
        return { kind: 'param' as const, value: name };
      }
      return { kind: 'static' as const, value: s };
    });
    const shape = segments.map((s) => (s.kind === 'static' ? s.value : ':')).join('/');
    const dup = this.routes.find(
      (r) => r.method === method && r.segments.map((s) => (s.kind === 'static' ? s.value : ':')).join('/') === shape,
    );
    if (dup) throw new Error(`路由重复注册：${method} ${pattern}（已有 ${dup.pattern}）`);
    this.routes.push({
      method,
      pattern,
      segments,
      rank: segments.map((s) => (s.kind === 'static' ? '1' : '0')).join(''),
      handler,
    });
    return this;
  }

  /** 已注册的路由，便于调试 */
  list(): { method: Method; pattern: string }[] {
    return this.routes.map((r) => ({ method: r.method, pattern: r.pattern }));
  }

  /** 按方法和路径查找路由；HEAD 按 GET 处理。路径参数解码失败时抛出 400 */
  match(method: string, path: string): MatchResult {
    const parts = splitPath(path);
    const wanted = method === 'HEAD' ? 'GET' : method;
    let best: { route: Route; params: Record<string, string> } | undefined;
    const allow = new Set<string>();
    for (const route of this.routes) {
      if (route.segments.length !== parts.length) continue;
      const params = matchSegments(route, parts);
      if (!params) continue;
      if (route.method !== wanted) {
        allow.add(route.method);
        if (route.method === 'GET') allow.add('HEAD');
        continue;
      }
      if (!best || route.rank > best.route.rank) best = { route, params };
    }
    if (best) return { kind: 'found', route: best.route, params: decodeParams(best.params) };
    if (allow.size > 0) return { kind: 'method', allow: [...allow].sort() };
    return { kind: 'none' };
  }

  /**
   * 处理请求。没有任何路由匹配该路径时返回 false，由调用方继续处理（静态文件或 404）；
   * 其余情况（包括 405 和 handler 出错）都会发送响应并返回 true。
   */
  async handle(req: IncomingMessage, res: ServerResponse, url?: URL): Promise<boolean> {
    const u = url ?? new URL(req.url ?? '/', 'http://localhost');
    const path = normalizePath(u.pathname);
    let match: MatchResult;
    try {
      match = this.match(req.method ?? 'GET', path);
    } catch (err) {
      sendError(res, err, req);
      return true;
    }
    if (match.kind === 'none') return false;
    if (match.kind === 'method') {
      sendError(
        res,
        new HttpError(405, `该接口不支持 ${req.method} 方法`, { headers: { allow: match.allow.join(', ') } }),
        req,
      );
      return true;
    }
    try {
      const result = await match.route.handler({ req, res, url: u, path, params: match.params, query: u.searchParams });
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 200, result === undefined ? { ok: true } : result);
      }
    } catch (err) {
      sendError(res, err, req);
    }
    return true;
  }
}

function matchSegments(route: Route, parts: string[]): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i += 1) {
    const seg = route.segments[i]!;
    const part = parts[i]!;
    if (seg.kind === 'static') {
      if (seg.value !== part) return undefined;
    } else {
      params[seg.value] = part;
    }
  }
  return params;
}

function decodeParams(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      throw new HttpError(400, `路径参数 ${k} 不合法`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 响应
// ---------------------------------------------------------------------------

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : data);
}

export function sendText(res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : text);
}

/** 把异常转成 JSON 错误响应；已经开始发送时只能断开连接 */
export function sendError(res: ServerResponse, err: unknown, req?: IncomingMessage): void {
  let status = 500;
  let body: Record<string, unknown> = { ok: false, error: '服务内部错误' };
  let headers: Record<string, string> = {};
  if (err instanceof HttpError) {
    status = err.status;
    body = { ...err.extra, ok: false, error: err.message };
    headers = { ...err.headers };
  } else if (err instanceof z.ZodError) {
    status = 400;
    body = { ok: false, error: `请求参数不正确：${z.prettifyError(err)}` };
  } else {
    console.error(`[xiaoxing] 接口出错 ${req?.method ?? ''} ${req?.url ?? ''}`, err);
  }
  if (status >= 500 && err instanceof HttpError) {
    console.error(`[xiaoxing] 接口出错 ${req?.method ?? ''} ${req?.url ?? ''}：${err.message}`);
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendJson(res, status, body, headers);
}

// ---------------------------------------------------------------------------
// 请求体
// ---------------------------------------------------------------------------

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${Math.round((n / 1024 / 1024) * 10) / 10}MB`;
  if (n >= 1024) return `${Math.round(n / 1024)}KB`;
  return `${n}B`;
}

/** 读取原始请求体（上传语音和照片用），默认上限 8MB，超过时抛出 413 */
export function readRaw(req: IncomingMessage, limitBytes = DEFAULT_RAW_LIMIT): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HttpError(413, `请求内容超过 ${formatBytes(limitBytes)}`);
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limitBytes) {
      // 丢弃剩余数据，让客户端能读到 413 响应
      req.resume();
      reject(tooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        fail(tooLarge());
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    const onError = (err: Error) => fail(new HttpError(400, `读取请求内容失败：${err.message}`));
    const onClose = () => {
      if (!req.complete) fail(new HttpError(400, '请求内容没有传完'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

/**
 * 读取 JSON 请求体，默认上限 1MB。超限返回 413，不是合法 JSON 返回 400；
 * 请求体为空时返回 undefined（由调用方的 zod 校验报 400）。
 */
export async function readJson(req: IncomingMessage, limitBytes = DEFAULT_JSON_LIMIT): Promise<unknown> {
  const buf = await readRaw(req, limitBytes);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, '请求内容不是合法的 JSON');
  }
}
