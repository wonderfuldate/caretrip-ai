import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cs64Digest, prefixedSha256, secMsGecV2FromString } from './edge-gec-v2';
import {
  buildEdgeTtsHeaders,
  buildEdgeTtsUrl,
  buildSsml,
  DEFAULT_CHROMIUM_VERSION,
  escapeXml,
  generateSecMsGec,
  generateSecMsGecV2,
  jsDateString,
  parseBinaryMessage,
  parseHttpDate,
  parseTextMessage,
  removeIncompatibleChars,
  secMsGecTicks,
  speechConfigMessage,
  ssmlMessage,
  TRUSTED_CLIENT_TOKEN,
} from './edge-tts';

/** 独立算一遍：按 Windows 文件时间的定义用 Date 推算，避免和实现共用同一段代码 */
function referenceTicks(unixSeconds: number): string {
  const winEpochMs = Date.UTC(1601, 0, 1); // 负数
  const winSeconds = Math.floor((unixSeconds * 1000 - winEpochMs) / 1000);
  const fiveMinutes = Math.floor(winSeconds / 300) * 300;
  return `${fiveMinutes}0000000`; // 秒 × 10^7
}

describe('Sec-MS-GEC', () => {
  it('固定时间得到固定刻度和哈希', () => {
    // 2024-10-15T13:46:40Z
    expect(secMsGecTicks(1_729_000_000).toString()).toBe('133734735000000000');
    expect(generateSecMsGec(1_729_000_000)).toBe('800E5C04D7AC3B2331982220B68336C582B3D21326884A7E773FCD23D40434B0');
  });

  it('同一个 5 分钟窗口内结果相同，跨窗口后变化', () => {
    // 窗口起点是 Windows 秒数 13373473500，对应 Unix 1728999900
    expect(generateSecMsGec(1_728_999_900)).toBe(generateSecMsGec(1_729_000_199.9));
    expect(secMsGecTicks(1_728_999_899).toString()).toBe('133734732000000000');
    expect(generateSecMsGec(1_728_999_899)).toBe('1ACB4A47D4E6BF8FA2A0FE53D67169459423C358328AFEF7B2CC4FFA26A4CDFC');
  });

  it('与独立推算的结果一致', () => {
    for (const t of [0, 1_600_000_000, 1_729_000_000, 1_761_234_567.89, 1_900_000_123]) {
      const ticks = referenceTicks(t);
      expect(secMsGecTicks(t).toString()).toBe(ticks);
      const expected = createHash('sha256').update(ticks + TRUSTED_CLIENT_TOKEN).digest('hex').toUpperCase();
      expect(generateSecMsGec(t)).toBe(expected);
      expect(generateSecMsGec(t)).toMatch(/^[0-9A-F]{64}$/);
    }
  });
});

describe('Sec-MS-GEC v2', () => {
  // 回归值：由本实现算出，同一实现生成的令牌已在 2026-10-23 通过微软服务的握手（v1 令牌同时返回 403）
  it('固定时间得到固定令牌', () => {
    expect(generateSecMsGecV2(1_729_000_000)).toBe('0320C1824EFA1E37-5D9752F2CE07FB361D5CBA387109ACDAA0DFBC93C80E04FBAF7CA32731B95A16');
    expect(generateSecMsGecV2(1_728_999_899)).toBe('F4F3354EA32607B8-1072A3569085BE6324E8FD4FF2E34A658975C0CF26D61F59E07FD1066666DC9E');
  });

  it('输入与 v1 相同：五分钟窗口内不变，格式为 16 位-64 位大写十六进制', () => {
    expect(generateSecMsGecV2(1_728_999_900)).toBe(generateSecMsGecV2(1_729_000_199));
    expect(generateSecMsGecV2(1_729_000_000)).toBe(secMsGecV2FromString(`133734735000000000${TRUSTED_CLIENT_TOKEN}`));
    expect(generateSecMsGecV2(1_761_234_567)).toMatch(/^[0-9A-F]{16}-[0-9A-F]{64}$/);
  });

  it('SHA-256 部分带固定前缀，与普通 SHA-256 不同；数据不足 7 字节时报错', () => {
    const data = new TextEncoder().encode(`133734735000000000${TRUSTED_CLIENT_TOKEN}`);
    const plain = createHash('sha256').update(data).digest('hex').toUpperCase();
    const digest = prefixedSha256(data);
    expect(Buffer.from(digest).toString('hex').toUpperCase()).not.toBe(plain);
    expect(digest.byteLength).toBe(32);
    expect(cs64Digest(data, digest).every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffffffff)).toBe(true);
    expect(() => prefixedSha256(new Uint8Array(6))).toThrow();
  });

  it('跨多个分组的长输入也能计算', () => {
    const long = new TextEncoder().encode('x'.repeat(200));
    expect(Buffer.from(prefixedSha256(long)).toString('hex')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('连接地址和请求头', () => {
  it('地址包含令牌、校验参数、版本号和去掉横线的连接编号', () => {
    const url = new URL(buildEdgeTtsUrl({ secMsGec: 'ABC', chromiumVersion: '130.0.2849.68', gecVersion: 1, connectionId: '0123456789abcdef0123456789abcdef' }));
    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('speech.platform.bing.com');
    expect(url.pathname).toBe('/consumer/speech/synthesize/readaloud/edge/v1');
    expect(url.searchParams.get('TrustedClientToken')).toBe(TRUSTED_CLIENT_TOKEN);
    expect(url.searchParams.get('Sec-MS-GEC')).toBe('ABC');
    expect(url.searchParams.get('Sec-MS-GEC-Version')).toBe('1-130.0.2849.68');
    expect(url.searchParams.get('ConnectionId')).toBe('0123456789abcdef0123456789abcdef');
  });

  it('默认使用 v2 版本号', () => {
    const url = new URL(buildEdgeTtsUrl({ secMsGec: 'A-B', chromiumVersion: DEFAULT_CHROMIUM_VERSION, connectionId: 'c' }));
    expect(url.searchParams.get('Sec-MS-GEC-Version')).toBe(`2-${DEFAULT_CHROMIUM_VERSION}`);
    expect(url.searchParams.get('Sec-MS-GEC')).toBe('A-B');
  });

  it('请求头模仿 Edge 扩展', () => {
    const h = buildEdgeTtsHeaders('130.0.2849.68');
    expect(h.Origin).toBe('chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold');
    expect(h.Pragma).toBe('no-cache');
    expect(h['Cache-Control']).toBe('no-cache');
    expect(h['User-Agent']).toContain('Edg/130.0.0.0');
    expect(h.Cookie).toMatch(/^muid=[0-9A-F]{32};$/);
  });

  it('解析响应头 Date', () => {
    expect(parseHttpDate('Tue, 15 Oct 2024 13:46:40 GMT')).toBe(1_729_000_000);
    expect(parseHttpDate('not a date')).toBeUndefined();
    expect(parseHttpDate(undefined)).toBeUndefined();
  });
});

describe('SSML', () => {
  it('转义 XML 特殊字符', () => {
    expect(escapeXml(`a & b < c > d "e" 'f'`)).toBe('a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;');
  });

  it('替换服务不接受的控制字符', () => {
    expect(removeIncompatibleChars('a\u000bb\u0001c\nd\te')).toBe('a b c\nd\te');
  });

  it('包含声音和语速，文字已转义', () => {
    const ssml = buildSsml({ text: '记住带<身份证> & 降压药', voice: 'zh-HK-HiuGaaiNeural', rate: '-20%' });
    expect(ssml).toBe(
      "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
        "<voice name='zh-HK-HiuGaaiNeural'>" +
        "<prosody pitch='+0Hz' rate='-20%' volume='+0%'>" +
        '记住带&lt;身份证&gt; &amp; 降压药' +
        '</prosody></voice></speak>',
    );
  });
});

describe('文本消息', () => {
  it('X-Timestamp 是 JavaScript 风格的 UTC 时间', () => {
    expect(jsDateString(new Date(Date.UTC(2024, 9, 5, 3, 4, 5)))).toBe('Sat Oct 05 2024 03:04:05 GMT+0000 (Coordinated Universal Time)');
  });

  it('speech.config 指定 MP3 输出格式', () => {
    const msg = speechConfigMessage('TS');
    const { headers, body } = parseTextMessage(msg);
    expect(headers).toEqual({ 'X-Timestamp': 'TS', 'Content-Type': 'application/json; charset=utf-8', Path: 'speech.config' });
    expect(JSON.parse(body).context.synthesis.audio.outputFormat).toBe('audio-24khz-48kbitrate-mono-mp3');
  });

  it('ssml 消息带请求编号和时间戳', () => {
    const msg = ssmlMessage('rid', 'TS', '<speak/>');
    expect(msg).toBe('X-RequestId:rid\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:TSZ\r\nPath:ssml\r\n\r\n<speak/>');
    expect(parseTextMessage(msg).headers.Path).toBe('ssml');
    expect(parseTextMessage(msg).body).toBe('<speak/>');
  });

  it('解析服务端的 turn.end 消息', () => {
    const { headers, body } = parseTextMessage('X-RequestId:abc\r\nContent-Type:application/json; charset=utf-8\r\nPath:turn.end\r\n\r\n{}');
    expect(headers.Path).toBe('turn.end');
    expect(headers['X-RequestId']).toBe('abc');
    expect(body).toBe('{}');
  });
});

describe('二进制消息', () => {
  function binaryMessage(headerText: string, audio: number[]): Uint8Array {
    const header = new TextEncoder().encode(headerText);
    const out = new Uint8Array(2 + header.length + audio.length);
    out[0] = header.length >> 8;
    out[1] = header.length & 0xff;
    out.set(header, 2);
    out.set(audio, 2 + header.length);
    return out;
  }

  it('前 2 字节是大端头部长度，之后是音频', () => {
    const header = 'X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nX-StreamId:1\r\nPath:audio\r\n';
    const msg = parseBinaryMessage(binaryMessage(header, [0xff, 0xf3, 0x44, 0xc4]));
    expect(msg.headers.Path).toBe('audio');
    expect(msg.headers['Content-Type']).toBe('audio/mpeg');
    expect(Array.from(msg.body)).toEqual([0xff, 0xf3, 0x44, 0xc4]);
  });

  it('头部超过 255 字节时正确读取高位', () => {
    const header = `X-RequestId:${'a'.repeat(300)}\r\nPath:audio\r\n`;
    const msg = parseBinaryMessage(binaryMessage(header, [1, 2]));
    expect(msg.headers.Path).toBe('audio');
    expect(Array.from(msg.body)).toEqual([1, 2]);
  });

  it('没有音频数据的结束消息正文为空', () => {
    const msg = parseBinaryMessage(binaryMessage('Path:audio\r\n', []));
    expect(msg.body.byteLength).toBe(0);
  });

  it('长度不对时报错', () => {
    expect(() => parseBinaryMessage(new Uint8Array([0]))).toThrow();
    expect(() => parseBinaryMessage(new Uint8Array([0, 10, 1, 2]))).toThrow(/头部长度/);
  });
});
