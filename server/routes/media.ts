// 媒体上传（design.md 接口列表：POST /api/media；任务 5.5 只做语音留言，照片在 P1 的拍照问路中加入）。
// - 请求体是录音的原始字节，Content-Type 为 audio/*：audio/wav、audio/webm（如 audio/webm;codecs=opus）、audio/ogg、audio/mp4、audio/mpeg、audio/aac。
// - 最大 2MB（16kHz 单声道 WAV 30 秒约 0.94MB）；按文件头核对格式；WAV 还检查时长不超过 30 秒（需求 9.1，留 1 秒录音计时误差），
//   其他格式的时长由前端录音时限制。
// - 保存为 {dataDir}/media/voice-{随机编号}.{扩展名}，返回 { ok, url: '/media/{文件名}', contentType, bytes, durationSec? }。
//   /media/ 下的文件由静态资源处理（server/http/static.ts）：只允许简单文件名，防止 ../ 越界，支持 Range。
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeWav } from '../../shared/wav';
import type { AppContext } from '../app';
import { HttpError, readRaw, type Router } from '../http/router';
import { MEDIA_URL_PREFIX } from '../http/static';

/** 录音上传的大小上限 */
export const MEDIA_AUDIO_LIMIT = 2 * 1024 * 1024;
/** 语音留言最长 30 秒 */
export const VOICE_MESSAGE_MAX_SEC = 30;
/** 录音计时的误差 */
export const VOICE_DURATION_TOLERANCE_SEC = 1;

interface AudioFormat {
  ext: string;
  /** 文件头是否符合这种格式 */
  sniff: (b: Buffer) => boolean;
}

const startsWithAscii = (b: Buffer, offset: number, text: string) =>
  b.length >= offset + text.length && b.toString('latin1', offset, offset + text.length) === text;

const WAV: AudioFormat = { ext: '.wav', sniff: (b) => startsWithAscii(b, 0, 'RIFF') && startsWithAscii(b, 8, 'WAVE') };
const WEBM: AudioFormat = { ext: '.webm', sniff: (b) => b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3 };
const OGG: AudioFormat = { ext: '.ogg', sniff: (b) => startsWithAscii(b, 0, 'OggS') };
const MP4: AudioFormat = { ext: '.m4a', sniff: (b) => startsWithAscii(b, 4, 'ftyp') };
const MP3: AudioFormat = {
  ext: '.mp3',
  sniff: (b) => startsWithAscii(b, 0, 'ID3') || (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0),
};
const AAC: AudioFormat = {
  ext: '.aac',
  sniff: (b) => startsWithAscii(b, 0, 'ADIF') || (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xf6) === 0xf0),
};

/** 接受的录音类型（Content-Type 去掉参数后的小写形式） */
export const AUDIO_UPLOAD_TYPES: Readonly<Record<string, AudioFormat>> = {
  'audio/wav': WAV,
  'audio/x-wav': WAV,
  'audio/wave': WAV,
  'audio/vnd.wave': WAV,
  'audio/webm': WEBM,
  'audio/ogg': OGG,
  'audio/mp4': MP4,
  'audio/x-m4a': MP4,
  'audio/m4a': MP4,
  'audio/mpeg': MP3,
  'audio/mp3': MP3,
  'audio/aac': AAC,
};

/** audio/webm;codecs=opus → audio/webm */
export function mediaTypeOf(header: string | undefined): string {
  return (header ?? '').split(';')[0]!.trim().toLowerCase();
}

/** WAV 录音的时长（秒）；不是 16 位 PCM WAV 时抛出 400 */
export function wavDurationSec(body: Buffer): number {
  try {
    const wav = decodeWav(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    return wav.samples.length / wav.sampleRate;
  } catch (err) {
    throw new HttpError(400, `录音文件无法识别：${(err as Error).message}`);
  }
}

export function register(router: Router, ctx: AppContext): void {
  router.post('/api/media', async ({ req }) => {
    const type = mediaTypeOf(req.headers['content-type']);
    const format = AUDIO_UPLOAD_TYPES[type];
    if (!format) {
      // 丢弃请求体，让客户端能读到错误响应
      req.resume();
      throw new HttpError(
        415,
        type.startsWith('audio/') ? `不支持的录音格式：${type}` : '只能上传录音（Content-Type 应为 audio/*）',
      );
    }
    const body = await readRaw(req, MEDIA_AUDIO_LIMIT);
    if (body.length === 0) throw new HttpError(400, '录音是空的，请重新录一段');
    if (!format.sniff(body)) throw new HttpError(400, `录音内容与类型 ${type} 不符`);

    let durationSec: number | undefined;
    if (format === WAV) {
      durationSec = wavDurationSec(body);
      if (durationSec > VOICE_MESSAGE_MAX_SEC + VOICE_DURATION_TOLERANCE_SEC) {
        throw new HttpError(400, `语音留言最长 ${VOICE_MESSAGE_MAX_SEC} 秒，这段有 ${Math.round(durationSec)} 秒`);
      }
    }

    const name = `voice-${randomUUID()}${format.ext}`;
    await mkdir(ctx.mediaDir, { recursive: true });
    await writeFile(join(ctx.mediaDir, name), body, { flag: 'wx' });
    return {
      ok: true,
      url: `${MEDIA_URL_PREFIX}${name}`,
      contentType: type,
      bytes: body.length,
      ...(durationSec !== undefined ? { durationSec: Math.round(durationSec * 10) / 10 } : {}),
    };
  });
}
