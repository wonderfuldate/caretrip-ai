// 拍照问路接口（需求 22；design.md 组件 13；任务 13.1）：
// - GET /api/elder/photo/presets：演示控制条的预置指示牌照片 { ok, presets: [{ id, title, url, scene }] }，不依赖行程卡。
// - GET /photos/:file：预置照片（server/data/photos 下的 jpg、jpeg、png、webp），只接受简单文件名，防止 ../ 越界。
// - POST /api/elder/photo：请求体是照片字节（image/jpeg、image/png、image/webp，不超过 5MB，超过返回 413，其他类型 415），
//   或 JSON { presetId } 用预置照片（不存在时 404）。还没有行程卡时返回 409。响应见 shared/types.ts 的 PhotoAskResponse。
import { join } from 'node:path';
import { z } from 'zod';
import { datasetDirOf, type AppContext } from '../app';
import { PHOTOS_DIR_NAME } from '../dataset';
import { askPhoto, isPhotoMediaType, isSafePhotoName, MAX_PHOTO_BYTES, photoPresets, PhotoError, type PhotoInput } from '../elder/photo';
import { HttpError, readJson, readRaw, type Router } from '../http/router';
import { serveFile } from '../http/static';
import { mediaTypeOf } from './media';

/** 预置照片内容不会变，缓存一天 */
const PHOTO_CACHE = 'public, max-age=86400';

const PhotoBody = z.object({ presetId: z.string().trim().min(1).max(64) });

export function register(router: Router, ctx: AppContext): void {
  const photosDir = join(datasetDirOf(ctx.config), PHOTOS_DIR_NAME);

  router.get('/api/elder/photo/presets', () => photoPresets(photosDir));

  router.get('/photos/:file', ({ req, res, params }) => {
    const name = params.file ?? '';
    if (!isSafePhotoName(name) || !serveFile(req, res, join(photosDir, name), PHOTO_CACHE)) {
      throw new HttpError(404, '没有这张照片');
    }
  });

  router.post('/api/elder/photo', async ({ req }) => {
    const type = mediaTypeOf(req.headers['content-type']);
    let input: PhotoInput;
    if (isPhotoMediaType(type)) {
      input = { kind: 'upload', image: new Uint8Array(await readRaw(req, MAX_PHOTO_BYTES)), mediaType: type };
    } else if (type === 'application/json') {
      input = { kind: 'preset', presetId: PhotoBody.parse(await readJson(req)).presetId };
    } else {
      // 丢弃请求体，让客户端能读到错误响应
      req.resume();
      throw new HttpError(415, type.startsWith('image/') ? `不支持的照片格式：${type}，请用 JPEG、PNG 或 WebP` : '请上传照片或选择预置照片');
    }
    try {
      return await askPhoto({ ...ctx, photosDir }, input);
    } catch (err) {
      if (err instanceof PhotoError) throw new HttpError(err.status, err.message);
      throw err;
    }
  });
}
