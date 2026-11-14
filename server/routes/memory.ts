// 回忆短片接口（需求 23；任务 13.2；见 server/memory/）：
// - POST /api/memory/generate：生成（或重新生成）回忆短片，完成后返回 { ok, memory }。生成期间 state.memory 为 generating，
//   两端页面据此显示进度。没有行程卡或正在生成时 409；没有可用照片 422；意外出错 500（state.memory 记为 failed，可以重试）。
//   需求里“整趟行程结束”的触发条件放在前端提示里体现，演示时可以从演示控制条直接生成。
// - GET /api/memory：当前的短片 { ok, memory }，没有时 memory 为 null。
// - GET /memory-photos/:file：回忆短片的预置照片（server/data/memory 下的图片），只接受简单文件名。
import { join } from 'node:path';
import type { MemoryResponse } from '../../shared/types';
import { datasetDirOf, type AppContext } from '../app';
import { MEMORY_DIR_NAME } from '../dataset';
import { isSafePhotoName } from '../elder/photo';
import { HttpError, type Router } from '../http/router';
import { serveFile } from '../http/static';
import { generateMemory, MemoryError } from '../memory';

/** 预置照片内容不会变，缓存一天 */
const PHOTO_CACHE = 'public, max-age=86400';

export function register(router: Router, ctx: AppContext): void {
  const memoryDir = join(datasetDirOf(ctx.config), MEMORY_DIR_NAME);

  router.get('/memory-photos/:file', ({ req, res, params }) => {
    const name = params.file ?? '';
    if (!isSafePhotoName(name) || !serveFile(req, res, join(memoryDir, name), PHOTO_CACHE)) {
      throw new HttpError(404, '没有这张照片');
    }
  });

  router.get('/api/memory', (): MemoryResponse => ({ ok: true, memory: ctx.store.get().memory ?? null }));

  router.post('/api/memory/generate', async ({ req }): Promise<MemoryResponse> => {
    // 不需要请求体，丢弃
    req.resume();
    try {
      const memory = await generateMemory({ store: ctx.store, gateway: ctx.gateway, speech: ctx.speech, memoryDir, logger: ctx.logger });
      return { ok: true, memory };
    } catch (err) {
      if (err instanceof MemoryError) throw new HttpError(err.status, err.message);
      throw err;
    }
  });
}
