// 自定义 HTTP 语音服务的最小适配器：对接公司内部或其他方言语音服务。
// 地址和字段名写在 config/models.json 的 asr.options / tts.options 里，例如：
//   "asr": { "provider": "custom-http", "options": { "url": "http://host/asr", "textField": "result.text" } }
//   "tts": { "provider": "custom-http", "voices": { "yue": "cantonese-female" }, "options": { "url": "http://host/tts" } }
// 请求统一是 POST JSON；音频用 base64 放在 JSON 字段里。TTS 响应可以直接是音频字节，也可以是带 base64 字段的 JSON。
import { z } from 'zod';

const DEFAULT_TIMEOUT_MS = 20_000;

const HeadersSchema = z.record(z.string(), z.string()).default({});

export const CustomAsrOptionsSchema = z.object({
  url: z.url(),
  headers: HeadersSchema,
  /** 请求里放 base64 WAV 的字段 */
  audioField: z.string().default('audio'),
  /** 请求里放语言提示的字段 */
  hintField: z.string().default('lang'),
  /** 响应里识别文字的字段，支持 a.b.c 形式的路径 */
  textField: z.string().default('text'),
  /** 响应里语言的字段；没有时返回提示语言 */
  langField: z.string().default('lang'),
  timeoutMs: z.number().int().positive().default(DEFAULT_TIMEOUT_MS),
});

export const CustomTtsOptionsSchema = z.object({
  url: z.url(),
  headers: HeadersSchema,
  textField: z.string().default('text'),
  voiceField: z.string().default('voice'),
  rateField: z.string().default('rate'),
  /** 响应是 JSON 时，放 base64 音频的字段 */
  audioField: z.string().default('audio'),
  timeoutMs: z.number().int().positive().default(DEFAULT_TIMEOUT_MS),
});

export type CustomAsrOptions = z.infer<typeof CustomAsrOptionsSchema>;
export type CustomTtsOptions = z.infer<typeof CustomTtsOptionsSchema>;

/** 按 a.b.c 路径取值 */
export function getByPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function parseOptions<T>(schema: z.ZodType<T>, raw: unknown, what: string): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) throw new Error(`custom-http ${what} 配置不正确：\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<Response> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`custom-http 返回 HTTP ${res.status}${detail ? '：' + detail : ''}`);
  }
  return res;
}

export class CustomHttpAsr {
  private readonly options: CustomAsrOptions;

  constructor(rawOptions: unknown) {
    this.options = parseOptions(CustomAsrOptionsSchema, rawOptions, 'asr');
  }

  async transcribe(wav: Uint8Array, hint?: string): Promise<{ text: string; lang: string }> {
    const o = this.options;
    const body: Record<string, unknown> = { [o.audioField]: Buffer.from(wav).toString('base64') };
    if (hint) body[o.hintField] = hint;
    const res = await postJson(o.url, o.headers, body, o.timeoutMs);
    const json: unknown = await res.json();
    const text = getByPath(json, o.textField);
    if (typeof text !== 'string') throw new Error(`custom-http 识别结果里没有字符串字段 ${o.textField}`);
    const lang = getByPath(json, o.langField);
    return { text: text.trim(), lang: typeof lang === 'string' ? lang : (hint ?? '') };
  }
}

export class CustomHttpTts {
  private readonly options: CustomTtsOptions;

  constructor(rawOptions: unknown) {
    this.options = parseOptions(CustomTtsOptionsSchema, rawOptions, 'tts');
  }

  async synthesize(text: string, voice: string, rate?: string): Promise<Uint8Array> {
    const o = this.options;
    const body: Record<string, unknown> = { [o.textField]: text, [o.voiceField]: voice };
    if (rate) body[o.rateField] = rate;
    const res = await postJson(o.url, o.headers, body, o.timeoutMs);
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('json')) {
      const audio = getByPath(await res.json(), o.audioField);
      if (typeof audio !== 'string' || audio === '') throw new Error(`custom-http 合成结果里没有 base64 字段 ${o.audioField}`);
      return new Uint8Array(Buffer.from(audio, 'base64'));
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error('custom-http 没有返回音频');
    return bytes;
  }
}
