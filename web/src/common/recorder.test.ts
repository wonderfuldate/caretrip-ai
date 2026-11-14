import { describe, expect, it } from 'vitest';
import { decodeWav } from '../../../shared/wav';
import {
  checkRecordingEnv,
  ChunkCollector,
  httpsUrlFor,
  MAX_RECORD_SEC,
  RecorderError,
  recorderErrorFrom,
  rmsLevel,
  wavBlob,
  wavDurationSec,
} from './recorder';

function sine(length: number, amplitude: number, rate = 48000, freq = 440): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

describe('ChunkCollector', () => {
  it('收集 48kHz 采样，降采样到 16kHz 并编码成 WAV', () => {
    const c = new ChunkCollector(48000);
    c.push(sine(4800, 0.5));
    c.push(sine(4800, 0.5));
    expect(c.samples).toBe(9600);
    expect(c.durationSec).toBeCloseTo(0.2);
    const wav = c.toWav();
    const decoded = decodeWav(wav);
    expect(decoded.sampleRate).toBe(16000);
    expect(decoded.channels).toBe(1);
    expect(decoded.samples.length).toBe(3200);
    expect(wavDurationSec(wav.byteLength)).toBeCloseTo(0.2);
    // 降采样后幅度大致保持（取平均会略微衰减）
    const peak = decoded.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.45);
    expect(peak).toBeLessThanOrEqual(0.5);
  });

  it('最长 30 秒，超出的部分丢弃', () => {
    const rate = 8000;
    const c = new ChunkCollector(rate);
    expect(c.maxSamples).toBe(rate * MAX_RECORD_SEC);
    let full = false;
    for (let i = 0; i < 31 && !full; i += 1) full = c.push(new Float32Array(rate));
    expect(full).toBe(true);
    expect(c.full).toBe(true);
    expect(c.samples).toBe(rate * 30);
    expect(c.push(new Float32Array(100))).toBe(true);
    expect(c.samples).toBe(rate * 30);
  });

  it('最后一段只取到上限为止', () => {
    const c = new ChunkCollector(1000, 1);
    expect(c.push(new Float32Array(700).fill(0.1))).toBe(false);
    expect(c.push(new Float32Array(700).fill(0.2))).toBe(true);
    const merged = c.merged();
    expect(merged.length).toBe(1000);
    expect(merged[699]).toBeCloseTo(0.1);
    expect(merged[700]).toBeCloseTo(0.2);
  });

  it('采样率已不高于 16kHz 时不再降采样', () => {
    const c = new ChunkCollector(16000);
    c.push(sine(1600, 0.3, 16000));
    const decoded = decodeWav(c.toWav());
    expect(decoded.sampleRate).toBe(16000);
    expect(decoded.samples.length).toBe(1600);
  });

  it('push 复制采样：调用方之后改写缓冲区不影响录音', () => {
    const c = new ChunkCollector(1000);
    const buf = new Float32Array(10).fill(0.5);
    c.push(buf);
    buf.fill(0);
    expect(c.merged()[0]).toBe(0.5);
  });

  it('生成的 Blob 类型为 audio/wav', () => {
    const c = new ChunkCollector(16000);
    c.push(new Float32Array(160));
    const blob = wavBlob(c.toWav());
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(44 + 320);
  });
});

describe('rmsLevel', () => {
  it('静音为 0，满幅为 1，中等音量介于两者之间', () => {
    expect(rmsLevel(new Float32Array(0))).toBe(0);
    expect(rmsLevel(new Float32Array(256))).toBe(0);
    expect(rmsLevel(new Float32Array(256).fill(1))).toBe(1);
    const mid = rmsLevel(sine(4800, 0.05));
    expect(mid).toBeGreaterThan(0.2);
    expect(mid).toBeLessThan(0.8);
    expect(rmsLevel(sine(4800, 0.2))).toBeGreaterThan(mid);
  });
});

describe('录音环境检查', () => {
  it('http 页面（非 localhost）提示改用 https 8443', () => {
    const err = checkRecordingEnv({
      isSecureContext: false,
      hasGetUserMedia: false,
      hasAudioContext: true,
      location: { hostname: '10.178.38.51', pathname: '/elder', search: '', hash: '' },
    });
    expect(err).toBeInstanceOf(RecorderError);
    expect(err?.code).toBe('insecure');
    expect(err?.httpsUrl).toBe('https://10.178.38.51:8443/elder');
    expect(err?.message).toContain('https://10.178.38.51:8443/elder');
  });

  it('安全上下文但浏览器不支持时为 unsupported；都支持时没有错误', () => {
    expect(checkRecordingEnv({ isSecureContext: true, hasGetUserMedia: false, hasAudioContext: true })?.code).toBe('unsupported');
    expect(checkRecordingEnv({ isSecureContext: true, hasGetUserMedia: true, hasAudioContext: true })).toBeUndefined();
  });

  it('httpsUrlFor 保留路径和查询参数', () => {
    expect(httpsUrlFor({ hostname: 'localhost', pathname: '/child', search: '?a=1' }, 18443)).toBe('https://localhost:18443/child?a=1');
    expect(httpsUrlFor({ hostname: 'example.com', pathname: '/' }, 443)).toBe('https://example.com/');
  });

  it('把浏览器的异常换成明确的错误类型', () => {
    const named = (name: string) => Object.assign(new Error(name), { name });
    expect(recorderErrorFrom(named('NotAllowedError')).code).toBe('denied');
    expect(recorderErrorFrom(named('NotFoundError')).code).toBe('no-device');
    expect(recorderErrorFrom(named('NotReadableError')).code).toBe('busy');
    expect(recorderErrorFrom(new Error('boom'))).toMatchObject({ code: 'failed', message: '录音失败：boom' });
    const own = new RecorderError('insecure', 'x');
    expect(recorderErrorFrom(own)).toBe(own);
  });
});
