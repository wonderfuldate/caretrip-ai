// 接口客户端：JSON 请求、录音上传、统一的错误类型和超时（design.md 接口清单、Error Handling）。
// 服务端出错时返回 { ok: false, error }，error 是给用户看的中文，ApiError.message 直接用它。
export const DEFAULT_TIMEOUT_MS = 15_000;
/** 要等模型回答的接口（长辈问答、求助卡、翻译等）建议用的超时 */
export const LONG_TIMEOUT_MS = 60_000;

/** http：服务端返回了错误状态码；timeout：超时；network：连不上；aborted：调用方取消；parse：响应不是 JSON */
export type ApiErrorKind = 'http' | 'timeout' | 'network' | 'aborted' | 'parse';

export class ApiError extends Error {
  override readonly name = 'ApiError';
  /** HTTP 状态码；没有收到响应时为 0 */
  readonly status: number;
  readonly kind: ApiErrorKind;
  readonly method: string;
  readonly path: string;
  /** 服务端返回的响应体（JSON 解析后；解析不了时为文本） */
  readonly body?: unknown;

  constructor(message: string, init: { status: number; kind: ApiErrorKind; method: string; path: string; body?: unknown }) {
    super(message);
    this.status = init.status;
    this.kind = init.kind;
    this.method = init.method;
    this.path = init.path;
    if (init.body !== undefined) this.body = init.body;
  }
}

export type QueryValue = string | number | boolean | null | undefined;
export type Query = Record<string, QueryValue>;

export interface RequestOptions {
  /** 超时毫秒数，默认 15 秒 */
  timeoutMs?: number;
  signal?: AbortSignal;
  query?: Query;
  headers?: Record<string, string>;
}

export interface AudioRequestOptions extends RequestOptions {
  /** 默认用 Blob 的类型，没有时为 audio/wav */
  contentType?: string;
}

/** 拼接查询参数；值为 null 或 undefined 的参数省略 */
export function buildUrl(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === null || v === undefined) continue;
    params.append(k, String(v));
  }
  const qs = params.toString();
  if (!qs) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${qs}`;
}

function serverMessage(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'error' in body) {
    const e = (body as { error?: unknown }).error;
    if (typeof e === 'string' && e.trim() !== '') return e.trim();
  }
  return undefined;
}

/** 没有服务端文案时的默认错误提示 */
export function defaultHttpMessage(status: number): string {
  if (status === 502 || status === 503 || status === 504) return '服务暂时连不上，请稍后再试';
  if (status === 404) return '没有找到对应的内容';
  if (status === 413) return '内容太大，请缩短后再试';
  return `请求失败（HTTP ${status}）`;
}

/** 给界面显示的错误文字 */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return '出了点问题，请再试一次';
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ApiClient {
  request<T>(method: string, path: string, init?: RequestOptions & { body?: BodyInit; contentType?: string }): Promise<T>;
  get<T>(path: string, options?: RequestOptions): Promise<T>;
  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  patch<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  delete<T>(path: string, options?: RequestOptions): Promise<T>;
  /** 上传录音（Content-Type 为 audio/*），如 /api/elder/ask、/api/help/card、/api/help/reply、/api/media */
  postAudio<T>(path: string, audio: Blob, options?: AudioRequestOptions): Promise<T>;
}

export function createApiClient(fetchImpl: FetchLike = (input, init) => globalThis.fetch(input, init)): ApiClient {
  async function request<T>(
    method: string,
    path: string,
    init: RequestOptions & { body?: BodyInit; contentType?: string } = {},
  ): Promise<T> {
    const url = buildUrl(path, init.query);
    const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    if (init.signal) {
      if (init.signal.aborted) controller.abort();
      else init.signal.addEventListener('abort', onAbort, { once: true });
    }
    const fail = (kind: ApiErrorKind, message: string, status = 0, body?: unknown) =>
      new ApiError(message, { status, kind, method, path, body });
    const abortError = () =>
      timedOut
        ? fail('timeout', `请求超时（${Math.round(timeoutMs / 1000)} 秒没有响应），请再试一次`)
        : fail('aborted', '请求已取消');

    try {
      const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
      if (init.contentType) headers['content-type'] = init.contentType;
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method,
          headers,
          ...(init.body !== undefined ? { body: init.body } : {}),
          signal: controller.signal,
          cache: 'no-store',
          credentials: 'same-origin',
        });
      } catch {
        if (controller.signal.aborted) throw abortError();
        throw fail('network', '网络连接失败，请检查网络后再试');
      }

      let text: string;
      try {
        text = await res.text();
      } catch {
        if (controller.signal.aborted) throw abortError();
        throw fail('network', '读取响应失败，请再试一次', res.status);
      }
      let body: unknown;
      let parsed = true;
      if (text.trim() !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          parsed = false;
          body = text;
        }
      }
      if (!res.ok) {
        throw fail('http', serverMessage(body) ?? defaultHttpMessage(res.status), res.status, body);
      }
      if (!parsed) throw fail('parse', '服务返回的内容无法识别', res.status, body);
      return body as T;
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', onAbort);
    }
  }

  const json = (body: unknown): { body?: BodyInit; contentType?: string } =>
    body === undefined ? {} : { body: JSON.stringify(body), contentType: 'application/json' };

  return {
    request,
    get: (path, options) => request('GET', path, options),
    post: (path, body, options) => request('POST', path, { ...options, ...json(body) }),
    patch: (path, body, options) => request('PATCH', path, { ...options, ...json(body) }),
    delete: (path, options) => request('DELETE', path, options),
    postAudio: (path, audio, options = {}) =>
      request('POST', path, { ...options, body: audio, contentType: options.contentType ?? (audio.type || 'audio/wav') }),
  };
}

/** 页面共用的接口客户端（同源请求） */
export const api: ApiClient = createApiClient();
