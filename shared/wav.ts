// WAV 编解码与重采样，前后端共用。只用 DataView、Uint8Array、Float32Array，不依赖 Node 的 Buffer。
//
// 浏览器录音后在前端降采样到 16kHz，编码成 16 位单声道 PCM WAV 上传；服务端解析成浮点采样交给识别模型。
// 浮点和 16 位整数之间统一按 32768 换算：int16 / 32768 → [-1, 1)，这样整数采样编码再解码可以原样还原。

/** 语音识别模型要求的采样率 */
export const ASR_SAMPLE_RATE = 16000;

export interface DecodedWav {
  sampleRate: number;
  /** 文件里的原始声道数；samples 已混成单声道（多声道取平均） */
  channels: number;
  /** 单声道浮点采样，范围约为 [-1, 1) */
  samples: Float32Array;
}

const WAVE_FORMAT_PCM = 0x0001;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/** 浮点采样转成 16 位整数，超出 [-1, 1] 的部分截断 */
export function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.round(samples[i] * 32768);
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : Number.isNaN(v) ? 0 : v;
  }
  return out;
}

/** 16 位整数采样转成浮点 */
export function int16ToFloat(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) out[i] = samples[i] / 32768;
  return out;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
}

function readAscii(view: DataView, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length; i += 1) s += String.fromCharCode(view.getUint8(offset + i));
  return s;
}

/**
 * 编码成 16 位单声道 PCM WAV（44 字节标准文件头 + 小端采样数据）。
 * Float32Array 按 [-1, 1] 换算成 16 位整数；Int16Array 原样写入。
 */
export function encodeWav(samples: Int16Array | Float32Array, sampleRate: number): Uint8Array {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new Error(`采样率必须是正整数，当前为 ${sampleRate}`);
  }
  const pcm = samples instanceof Int16Array ? samples : floatToInt16(samples);
  const dataBytes = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // fmt 块长度
  view.setUint16(20, WAVE_FORMAT_PCM, true);
  view.setUint16(22, 1, true); // 声道数
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // 每秒字节数
  view.setUint16(32, 2, true); // 每帧字节数
  view.setUint16(34, 16, true); // 位深
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i += 1) view.setInt16(44 + i * 2, pcm[i], true);
  return new Uint8Array(buffer);
}

/**
 * 解析 16 位 PCM WAV。支持任意声道数（多声道取平均），跳过 LIST、fact 等非 data 块，
 * 也接受 WAVE_FORMAT_EXTENSIBLE 包装的 PCM。data 块长度写错（如流式录音写成 0 或 0xFFFFFFFF）时按实际剩余字节读取。
 */
export function decodeWav(input: Uint8Array | ArrayBuffer): DecodedWav {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 12 || readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    throw new Error('不是 WAV 文件：缺少 RIFF/WAVE 文件头');
  }

  let fmt: { format: number; channels: number; sampleRate: number; blockAlign: number; bits: number } | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.byteLength) throw new Error('WAV 的 fmt 块不完整');
      let format = view.getUint16(body, true);
      if (format === WAVE_FORMAT_EXTENSIBLE && size >= 40 && body + 26 <= bytes.byteLength) {
        // 扩展格式：真正的编码写在子格式 GUID 的前 2 字节
        format = view.getUint16(body + 24, true);
      }
      fmt = {
        format,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        blockAlign: view.getUint16(body + 12, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV 格式错误：data 块出现在 fmt 块之前');
      if (fmt.format !== WAVE_FORMAT_PCM) {
        throw new Error(`不支持的 WAV 编码 0x${fmt.format.toString(16)}：只支持 16 位 PCM`);
      }
      if (fmt.bits !== 16) throw new Error(`不支持 ${fmt.bits} 位 WAV：只支持 16 位 PCM`);
      if (fmt.channels < 1) throw new Error('WAV 声道数为 0');
      if (fmt.sampleRate <= 0) throw new Error('WAV 采样率为 0');
      const channels = fmt.channels;
      const frameBytes = channels * 2;
      const available = bytes.byteLength - body;
      const dataBytes = size === 0 || size > available ? available : size;
      const frames = Math.floor(dataBytes / frameBytes);
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i += 1) {
        let sum = 0;
        const frameStart = body + i * frameBytes;
        for (let c = 0; c < channels; c += 1) sum += view.getInt16(frameStart + c * 2, true);
        samples[i] = sum / channels / 32768;
      }
      return { sampleRate: fmt.sampleRate, channels, samples };
    }
    // 块按偶数字节对齐
    offset = body + size + (size % 2);
  }
  throw new Error(fmt ? 'WAV 文件中没有 data 块' : 'WAV 文件中没有 fmt 块');
}

/**
 * 通用重采样：降采样时对每个输出点覆盖的输入区间取平均（简单的抗混叠），升采样时线性插值。
 * 输出长度为 round(输入长度 × toRate / fromRate)。
 */
export function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (!(fromRate > 0) || !(toRate > 0)) throw new Error(`采样率必须大于 0：${fromRate} → ${toRate}`);
  if (fromRate === toRate) return new Float32Array(input);
  const outLength = Math.round((input.length * toRate) / fromRate);
  const out = new Float32Array(outLength);
  const ratio = fromRate / toRate;
  if (ratio > 1) {
    for (let i = 0; i < outLength; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j += 1) sum += input[j];
      out[i] = end > start ? sum / (end - start) : 0;
    }
  } else {
    const last = input.length - 1;
    for (let i = 0; i < outLength; i += 1) {
      const pos = i * ratio;
      const j = Math.floor(pos);
      const frac = pos - j;
      const a = input[Math.min(j, last)];
      const b = input[Math.min(j + 1, last)];
      out[i] = a + (b - a) * frac;
    }
  }
  return out;
}

/** 前端录音用：把麦克风的 44.1k/48k 采样降到 16k。目标采样率高于原采样率时报错。 */
export function downsample(input: Float32Array, fromRate: number, toRate: number = ASR_SAMPLE_RATE): Float32Array {
  if (toRate > fromRate) throw new Error(`downsample 只能降低采样率：${fromRate} → ${toRate}`);
  return resample(input, fromRate, toRate);
}
