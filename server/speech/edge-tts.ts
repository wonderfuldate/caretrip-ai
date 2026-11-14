// 微软在线神经语音（Edge 浏览器“大声朗读”使用的服务）。
// 一次合成 = 一条 WebSocket 连接：发送 speech.config 和 ssml 两条文本消息，收集 Path:audio 的二进制消息，收到 turn.end 结束。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { secMsGecV2FromString } from './edge-gec-v2';

export const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
export const EDGE_TTS_WSS_URL = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
/**
 * Sec-MS-GEC-Version 里的 Chromium 版本（与开源项目 edge-tts 当前使用的一致），
 * 可在 config/models.json 的 tts.options.chromiumVersion 覆盖。
 */
export const DEFAULT_CHROMIUM_VERSION = '143.0.3650.75';
/**
 * 校验参数版本：2026-10 起服务端只接受 v2，v1 一律 403。
 * 可在 tts.options.gecVersion 设为 1 回退（协议再变时便于对比）。
 */
export type SecMsGecVersion = 1 | 2;
export const DEFAULT_GEC_VERSION: SecMsGecVersion = 2;
export const DEFAULT_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
export const DEFAULT_TIMEOUT_MS = 20_000;
/** Windows 文件时间（1601-01-01 起）与 Unix 时间（1970-01-01 起）相差的秒数 */
export const WIN_EPOCH_OFFSET_SECONDS = 11_644_473_600;
/** 服务端对单次 SSML 的大小有限制，超过时直接报错，由调用方拆成多段 */
export const MAX_SSML_TEXT_BYTES = 4096;

// ---------------------------------------------------------------------------
// Sec-MS-GEC 校验参数
// ---------------------------------------------------------------------------

/** Unix 秒数 → 向下取整到 5 分钟的 Windows 文件时间刻度（100 纳秒为 1 刻度） */
export function secMsGecTicks(unixSeconds: number): bigint {
  const winSeconds = Math.floor(unixSeconds) + WIN_EPOCH_OFFSET_SECONDS;
  const rounded = winSeconds - (winSeconds % 300);
  return BigInt(rounded) * 10_000_000n;
}

/** v1：Sec-MS-GEC = SHA-256(刻度十进制字符串 + TrustedClientToken) 的大写十六进制 */
export function generateSecMsGec(unixSeconds: number, token: string = TRUSTED_CLIENT_TOKEN): string {
  return createHash('sha256').update(`${secMsGecTicks(unixSeconds).toString()}${token}`, 'ascii').digest('hex').toUpperCase();
}

/** v2：同样的输入字符串，输出 "<CS64 16 位>-<SHA-256 64 位>"，算法见 edge-gec-v2.ts */
export function generateSecMsGecV2(unixSeconds: number, token: string = TRUSTED_CLIENT_TOKEN): string {
  return secMsGecV2FromString(`${secMsGecTicks(unixSeconds).toString()}${token}`);
}

export function buildEdgeTtsUrl(params: {
  secMsGec: string;
  chromiumVersion: string;
  connectionId: string;
  gecVersion?: SecMsGecVersion;
  baseUrl?: string;
}): string {
  const q = new URLSearchParams({
    TrustedClientToken: TRUSTED_CLIENT_TOKEN,
    'Sec-MS-GEC': params.secMsGec,
    'Sec-MS-GEC-Version': `${params.gecVersion ?? DEFAULT_GEC_VERSION}-${params.chromiumVersion}`,
    ConnectionId: params.connectionId,
  });
  return `${params.baseUrl ?? EDGE_TTS_WSS_URL}?${q.toString()}`;
}

export function buildEdgeTtsHeaders(chromiumVersion: string): Record<string, string> {
  const major = chromiumVersion.split('.')[0];
  return {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`,
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US,en;q=0.9',
    Cookie: `muid=${randomBytes(16).toString('hex').toUpperCase()};`,
  };
}

/** 解析 HTTP 响应头 Date（RFC 7231 格式），返回 Unix 秒数 */
export function parseHttpDate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms / 1000;
}

// ---------------------------------------------------------------------------
// 消息格式
// ---------------------------------------------------------------------------

/** XML 转义，供 SSML 使用 */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 服务不接受部分控制字符（如垂直制表符），替换成空格 */
export function removeIncompatibleChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ');
}

export interface SsmlOptions {
  text: string;
  voice: string;
  /** 如 -20% */
  rate?: string;
  pitch?: string;
  volume?: string;
}

export function buildSsml(opts: SsmlOptions): string {
  const text = escapeXml(removeIncompatibleChars(opts.text));
  return (
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
    `<voice name='${escapeXml(opts.voice)}'>` +
    `<prosody pitch='${escapeXml(opts.pitch ?? '+0Hz')}' rate='${escapeXml(opts.rate ?? '+0%')}' volume='${escapeXml(opts.volume ?? '+0%')}'>` +
    text +
    '</prosody></voice></speak>'
  );
}

/** Edge 发出的 X-Timestamp 是 JavaScript Date.toString() 风格的 UTC 时间 */
export function jsDateString(date: Date = new Date()): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${days[date.getUTCDay()]} ${months[date.getUTCMonth()]} ${p(date.getUTCDate())} ${date.getUTCFullYear()} ` +
    `${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`
  );
}

export function speechConfigMessage(timestamp: string, outputFormat: string = DEFAULT_OUTPUT_FORMAT): string {
  const config = {
    context: {
      synthesis: {
        audio: {
          metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
          outputFormat,
        },
      },
    },
  };
  return (
    `X-Timestamp:${timestamp}\r\n` +
    'Content-Type:application/json; charset=utf-8\r\n' +
    'Path:speech.config\r\n\r\n' +
    `${JSON.stringify(config)}\r\n`
  );
}

export function ssmlMessage(requestId: string, timestamp: string, ssml: string): string {
  // X-Timestamp 末尾的 Z 与 Edge 浏览器发出的一致
  return (
    `X-RequestId:${requestId}\r\n` +
    'Content-Type:application/ssml+xml\r\n' +
    `X-Timestamp:${timestamp}Z\r\n` +
    'Path:ssml\r\n\r\n' +
    ssml
  );
}

function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split('\r\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return headers;
}

/** 文本消息：头部和正文之间用空行分隔 */
export function parseTextMessage(text: string): { headers: Record<string, string>; body: string } {
  const sep = text.indexOf('\r\n\r\n');
  const head = sep >= 0 ? text.slice(0, sep) : text;
  return { headers: parseHeaderLines(head), body: sep >= 0 ? text.slice(sep + 4) : '' };
}

/** 二进制消息：前 2 字节是大端的头部长度，随后是头部文字，再往后是音频数据 */
export function parseBinaryMessage(data: Uint8Array): { headers: Record<string, string>; body: Uint8Array } {
  if (data.byteLength < 2) throw new Error('语音服务返回的二进制消息太短');
  const headerLength = (data[0] << 8) | data[1];
  if (2 + headerLength > data.byteLength) throw new Error('语音服务返回的二进制消息头部长度不正确');
  const headerText = new TextDecoder().decode(data.subarray(2, 2 + headerLength));
  return { headers: parseHeaderLines(headerText), body: data.subarray(2 + headerLength) };
}

// ---------------------------------------------------------------------------
// 合成
// ---------------------------------------------------------------------------

export interface EdgeTtsOptions {
  chromiumVersion?: string;
  gecVersion?: SecMsGecVersion;
  timeoutMs?: number;
  outputFormat?: string;
  /** 测试或代理时替换服务地址 */
  baseUrl?: string;
}

export interface EdgeSynthesizeOptions {
  voice: string;
  rate?: string;
  pitch?: string;
  volume?: string;
}

export class EdgeTtsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly serverDate?: string,
  ) {
    super(message);
    this.name = 'EdgeTtsError';
  }
}

export class EdgeTts {
  private readonly chromiumVersion: string;
  private readonly gecVersion: SecMsGecVersion;
  private readonly timeoutMs: number;
  private readonly outputFormat: string;
  private readonly baseUrl: string;
  /** 本机时钟与服务器时钟的差（秒），收到 403 后用响应头 Date 校正 */
  private clockSkewSeconds = 0;

  constructor(options: EdgeTtsOptions = {}) {
    this.chromiumVersion = options.chromiumVersion ?? DEFAULT_CHROMIUM_VERSION;
    this.gecVersion = options.gecVersion ?? DEFAULT_GEC_VERSION;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.outputFormat = options.outputFormat ?? DEFAULT_OUTPUT_FORMAT;
    this.baseUrl = options.baseUrl ?? EDGE_TTS_WSS_URL;
  }

  /** 合成一段文字，返回 MP3 字节。403 时用服务器时间校正时钟后重试一次。 */
  async synthesize(text: string, options: EdgeSynthesizeOptions): Promise<Uint8Array> {
    if (text.trim() === '') throw new EdgeTtsError('合成的文字为空');
    if (Buffer.byteLength(escapeXml(removeIncompatibleChars(text)), 'utf8') > MAX_SSML_TEXT_BYTES) {
      throw new EdgeTtsError(`文字太长（${text.length} 字），请拆成多段再合成`);
    }
    const ssml = buildSsml({ text, ...options });
    try {
      return await this.once(ssml);
    } catch (err) {
      if (err instanceof EdgeTtsError && err.status === 403) {
        const server = parseHttpDate(err.serverDate);
        if (server !== undefined) {
          this.clockSkewSeconds += server - this.now();
          return await this.once(ssml);
        }
      }
      throw err;
    }
  }

  private now(): number {
    return Date.now() / 1000 + this.clockSkewSeconds;
  }

  private once(ssml: string): Promise<Uint8Array> {
    const now = this.now();
    const url = buildEdgeTtsUrl({
      secMsGec: this.gecVersion === 2 ? generateSecMsGecV2(now) : generateSecMsGec(now),
      chromiumVersion: this.chromiumVersion,
      gecVersion: this.gecVersion,
      connectionId: randomUUID().replace(/-/g, ''),
      baseUrl: this.baseUrl,
    });
    return new Promise<Uint8Array>((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: buildEdgeTtsHeaders(this.chromiumVersion),
        handshakeTimeout: Math.min(10_000, this.timeoutMs),
      });
      const chunks: Uint8Array[] = [];
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.removeAllListeners();
          ws.on('error', () => undefined);
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
        } catch {
          // 关闭失败不影响结果
        }
        if (err) {
          reject(err);
          return;
        }
        const total = chunks.reduce((n, c) => n + c.byteLength, 0);
        if (total === 0) {
          reject(new EdgeTtsError('语音服务没有返回音频'));
          return;
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          out.set(c, offset);
          offset += c.byteLength;
        }
        resolve(out);
      };
      const timer = setTimeout(() => finish(new EdgeTtsError(`语音合成超时（${this.timeoutMs / 1000} 秒）`)), this.timeoutMs);

      ws.on('unexpected-response', (_req, res) => {
        const date = res.headers.date;
        res.resume();
        finish(new EdgeTtsError(`语音服务拒绝连接：HTTP ${res.statusCode}`, res.statusCode, Array.isArray(date) ? date[0] : date));
      });
      ws.on('error', (err) => finish(new EdgeTtsError(`语音服务连接出错：${err.message}`)));
      ws.on('close', (code, reason) => {
        finish(new EdgeTtsError(`语音服务提前关闭连接（${code}${reason.length ? ' ' + reason.toString() : ''}）`));
      });
      ws.on('open', () => {
        const ts = jsDateString(new Date(this.now() * 1000));
        ws.send(speechConfigMessage(ts, this.outputFormat));
        ws.send(ssmlMessage(randomUUID().replace(/-/g, ''), ts, ssml));
      });
      ws.on('message', (data, isBinary) => {
        try {
          const buf = toUint8Array(data);
          if (isBinary) {
            const msg = parseBinaryMessage(buf);
            if (msg.headers.Path === 'audio' && msg.body.byteLength > 0) chunks.push(new Uint8Array(msg.body));
            return;
          }
          const msg = parseTextMessage(new TextDecoder().decode(buf));
          if (msg.headers.Path === 'turn.end') finish();
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }
}

function toUint8Array(data: WebSocket.RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
