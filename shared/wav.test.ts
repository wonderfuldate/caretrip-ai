import { describe, expect, it } from 'vitest';
import { decodeWav, downsample, encodeWav, floatToInt16, int16ToFloat, resample } from './wav';

/** 手工拼一个 WAV：可指定声道数、位深、编码，以及插在 fmt 和 data 之间的额外块 */
function buildWav(opts: {
  sampleRate: number;
  channels: number;
  bits?: number;
  format?: number;
  frames: number[][];
  extraChunks?: { id: string; body: Uint8Array }[];
  dataSizeOverride?: number;
}): Uint8Array {
  const bits = opts.bits ?? 16;
  const bytesPerSample = bits / 8;
  const dataBytes = opts.frames.length * opts.channels * bytesPerSample;
  const extra = opts.extraChunks ?? [];
  const extraBytes = extra.reduce((n, c) => n + 8 + c.body.length + (c.body.length % 2), 0);
  const total = 12 + 24 + extraBytes + 8 + dataBytes;
  const view = new DataView(new ArrayBuffer(total));
  const ascii = (o: number, s: string) => [...s].forEach((ch, i) => view.setUint8(o + i, ch.charCodeAt(0)));
  ascii(0, 'RIFF');
  view.setUint32(4, total - 8, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, opts.format ?? 1, true);
  view.setUint16(22, opts.channels, true);
  view.setUint32(24, opts.sampleRate, true);
  view.setUint32(28, opts.sampleRate * opts.channels * bytesPerSample, true);
  view.setUint16(32, opts.channels * bytesPerSample, true);
  view.setUint16(34, bits, true);
  let o = 36;
  for (const c of extra) {
    ascii(o, c.id);
    view.setUint32(o + 4, c.body.length, true);
    new Uint8Array(view.buffer).set(c.body, o + 8);
    o += 8 + c.body.length + (c.body.length % 2);
  }
  ascii(o, 'data');
  view.setUint32(o + 4, opts.dataSizeOverride ?? dataBytes, true);
  o += 8;
  for (const frame of opts.frames) {
    for (const v of frame) {
      if (bits === 16) view.setInt16(o, v, true);
      else view.setUint8(o, v);
      o += bytesPerSample;
    }
  }
  return new Uint8Array(view.buffer);
}

describe('encodeWav', () => {
  it('写出 44 字节标准文件头和小端 16 位采样', () => {
    const bytes = encodeWav(new Int16Array([0, 1, -1, 32767, -32768]), 16000);
    expect(bytes.byteLength).toBe(44 + 10);
    const view = new DataView(bytes.buffer);
    const ascii = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4));
    expect(ascii(0)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 10);
    expect(ascii(8)).toBe('WAVE');
    expect(ascii(12)).toBe('fmt ');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // 单声道
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(28, true)).toBe(32000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(36)).toBe('data');
    expect(view.getUint32(40, true)).toBe(10);
    expect([0, 1, 2, 3, 4].map((i) => view.getInt16(44 + i * 2, true))).toEqual([0, 1, -1, 32767, -32768]);
  });

  it('浮点采样按 32768 换算并截断到 16 位范围', () => {
    const bytes = encodeWav(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]), 16000);
    const view = new DataView(bytes.buffer);
    const values = Array.from({ length: 7 }, (_, i) => view.getInt16(44 + i * 2, true));
    expect(values).toEqual([0, 16384, -16384, 32767, -32768, 32767, -32768]);
  });

  it('采样率不合法时报错', () => {
    expect(() => encodeWav(new Int16Array(1), 0)).toThrow(/采样率/);
    expect(() => encodeWav(new Int16Array(1), 16000.5)).toThrow(/采样率/);
  });
});

describe('decodeWav', () => {
  it('解析 encodeWav 的结果：采样率、声道数和采样值一致', () => {
    const pcm = new Int16Array([0, 100, -100, 32767, -32768, 12345]);
    const decoded = decodeWav(encodeWav(pcm, 16000));
    expect(decoded.sampleRate).toBe(16000);
    expect(decoded.channels).toBe(1);
    expect(Array.from(floatToInt16(decoded.samples))).toEqual(Array.from(pcm));
  });

  it('双声道取两个声道的平均值', () => {
    const wav = buildWav({ sampleRate: 48000, channels: 2, frames: [[1000, 3000], [-200, 200], [32767, 32767]] });
    const decoded = decodeWav(wav);
    expect(decoded.channels).toBe(2);
    expect(decoded.sampleRate).toBe(48000);
    expect(Array.from(floatToInt16(decoded.samples))).toEqual([2000, 0, 32767]);
  });

  it('跳过 LIST 等非 data 块（含奇数长度的填充字节）', () => {
    const wav = buildWav({
      sampleRate: 16000,
      channels: 1,
      frames: [[7], [-7]],
      extraChunks: [{ id: 'LIST', body: new Uint8Array([1, 2, 3]) }, { id: 'fact', body: new Uint8Array(4) }],
    });
    const decoded = decodeWav(wav);
    expect(Array.from(floatToInt16(decoded.samples))).toEqual([7, -7]);
  });

  it('data 块长度写成 0 或超出文件时按实际剩余字节读取', () => {
    for (const size of [0, 0xffffffff]) {
      const wav = buildWav({ sampleRate: 16000, channels: 1, frames: [[1], [2], [3]], dataSizeOverride: size });
      expect(Array.from(floatToInt16(decodeWav(wav).samples))).toEqual([1, 2, 3]);
    }
  });

  it('接受 ArrayBuffer 和带偏移的 Uint8Array', () => {
    const wav = encodeWav(new Int16Array([5, 6]), 8000);
    expect(decodeWav(wav.buffer as ArrayBuffer).samples.length).toBe(2);
    const padded = new Uint8Array(wav.byteLength + 3);
    padded.set(wav, 3);
    expect(Array.from(floatToInt16(decodeWav(padded.subarray(3)).samples))).toEqual([5, 6]);
  });

  it('格式不支持时给出清楚的错误', () => {
    expect(() => decodeWav(new Uint8Array([1, 2, 3]))).toThrow(/RIFF/);
    expect(() => decodeWav(buildWav({ sampleRate: 16000, channels: 1, bits: 8, frames: [[1]] }))).toThrow(/只支持 16 位/);
    expect(() => decodeWav(buildWav({ sampleRate: 16000, channels: 1, format: 3, frames: [[1]] }))).toThrow(/不支持的 WAV 编码/);
    const noData = encodeWav(new Int16Array(0), 16000).slice(0, 36);
    expect(() => decodeWav(noData)).toThrow(/没有 data 块/);
  });
});

describe('int16 与浮点换算', () => {
  it('int16ToFloat 再 floatToInt16 原样还原', () => {
    const pcm = new Int16Array([-32768, -1, 0, 1, 32767]);
    expect(Array.from(floatToInt16(int16ToFloat(pcm)))).toEqual(Array.from(pcm));
  });
});

describe('downsample / resample', () => {
  it('48k 降到 16k：长度变为三分之一，每 3 个采样取平均', () => {
    const input = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const out = downsample(input, 48000, 16000);
    expect(Array.from(out)).toEqual([2, 5, 8]);
  });

  it('44.1k 降到 16k：长度按比例取整，常数信号保持不变', () => {
    const input = new Float32Array(44100).fill(0.25);
    const out = downsample(input, 44100, 16000);
    expect(out.length).toBe(16000);
    expect(out.every((v) => Math.abs(v - 0.25) < 1e-6)).toBe(true);
  });

  it('采样率相同返回副本', () => {
    const input = new Float32Array([0.1, 0.2]);
    const out = downsample(input, 16000, 16000);
    expect(Array.from(out)).toEqual(Array.from(input));
    expect(out).not.toBe(input);
  });

  it('downsample 不能升采样；resample 升采样用线性插值', () => {
    expect(() => downsample(new Float32Array(4), 8000, 16000)).toThrow(/只能降低/);
    const out = resample(new Float32Array([0, 1, 0]), 8000, 16000);
    expect(out.length).toBe(6);
    expect(Array.from(out)).toEqual([0, 0.5, 1, 0.5, 0, 0]);
  });
});
