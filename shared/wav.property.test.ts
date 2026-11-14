// Feature: xiaoxing-elder-travel, Property 18: 录音编解码往返
//
// For any 16 位单声道采样序列，按 16kHz WAV 编码后再解析，得到的采样率、声道数和采样值都与原始数据一致。
// **Validates: Requirements 12.2, 16.5**
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ASR_SAMPLE_RATE, decodeWav, encodeWav, floatToInt16 } from './wav';

const NUM_RUNS = 200;
const MAX_SAMPLES = 4000;

/** 任意 16 位整数采样序列，长度 0～4000 */
// size: 'max' 让长度真正覆盖到 4000，否则 fast-check 默认只生成十来个元素
const int16Samples = fc.int16Array({ minLength: 0, maxLength: MAX_SAMPLES, size: 'max' });

/** 合法采样率：8000～48000 的正整数 */
const sampleRate = fc.integer({ min: 8000, max: 48000 });

/** [-1, 1) 内的浮点采样 */
const floatSamples = fc.float32Array({
  minLength: 0,
  maxLength: MAX_SAMPLES,
  size: 'max',
  min: -1,
  max: 1,
  maxExcluded: true,
  noNaN: true,
});

describe('Property 18: 录音编解码往返', () => {
  it('任意 Int16Array 以 16kHz 编码再解码：采样率 16000、单声道、采样值逐个相等', () => {
    fc.assert(
      fc.property(int16Samples, (pcm) => {
        const decoded = decodeWav(encodeWav(pcm, ASR_SAMPLE_RATE));
        expect(decoded.sampleRate).toBe(16000);
        expect(decoded.channels).toBe(1);
        expect(decoded.samples.length).toBe(pcm.length);
        expect(Array.from(floatToInt16(decoded.samples))).toEqual(Array.from(pcm));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('任意合法采样率（8000～48000）往返：采样率、声道数和采样值不变', () => {
    fc.assert(
      fc.property(int16Samples, sampleRate, (pcm, rate) => {
        const decoded = decodeWav(encodeWav(pcm, rate));
        expect(decoded.sampleRate).toBe(rate);
        expect(decoded.channels).toBe(1);
        expect(decoded.samples.length).toBe(pcm.length);
        expect(Array.from(floatToInt16(decoded.samples))).toEqual(Array.from(pcm));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('编码结果长度等于 44 + 2 × 采样数（整数和浮点输入都一样）', () => {
    fc.assert(
      fc.property(fc.oneof(int16Samples, floatSamples), sampleRate, (samples, rate) => {
        expect(encodeWav(samples, rate).byteLength).toBe(44 + 2 * samples.length);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Float32Array（[-1, 1)）往返：每个采样误差不超过 1/32768', () => {
    fc.assert(
      fc.property(floatSamples, (input) => {
        const decoded = decodeWav(encodeWav(input, ASR_SAMPLE_RATE));
        expect(decoded.sampleRate).toBe(16000);
        expect(decoded.channels).toBe(1);
        expect(decoded.samples.length).toBe(input.length);
        for (let i = 0; i < input.length; i += 1) {
          const error = Math.abs(decoded.samples[i] - input[i]);
          if (!(error <= 1 / 32768)) {
            throw new Error(`第 ${i} 个采样误差 ${error} 超过 1/32768：原值 ${input[i]}，解码 ${decoded.samples[i]}`);
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
