// 为尚未预合成的页面文案生成语音；复用 SpeechService 的缓存，不改写文字或演示状态。
import { z } from 'zod';
import type { AppContext } from '../app';
import { readJson, type Router } from '../http/router';

const SpeechBody = z.object({
  text: z.string().trim().min(1, '朗读文字不能为空').max(2000, '朗读文字最多 2000 字'),
  lang: z.enum(['yue', 'cmn']),
});

export function register(router: Router, ctx: Pick<AppContext, 'speech' | 'logger'>): void {
  router.post('/api/speech', async ({ req }) => {
    const { text, lang } = SpeechBody.parse(await readJson(req));
    try {
      const result = await ctx.speech.synthesize(text, lang);
      return result.handledByBrowser ? { ok: true } : { ok: true, audioUrl: result.url };
    } catch {
      // 语音服务暂不可用时，让前端继续用原文调用浏览器朗读。
      ctx.logger.warn('[xiaoxing] 页面语音合成失败，回退到浏览器朗读');
      return { ok: true };
    }
  });
}
