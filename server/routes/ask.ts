// 长辈问答接口 POST /api/elder/ask（需求 12；design.md 组件 9、14；任务 6.3）。
// 两种请求：
// - 录音：Content-Type 为 audio/*（前端录成的 16kHz 单声道 WAV），不超过 2MB。
//   浏览器已经识别好时在查询参数 ?text= 带上文字，服务端跳过语音识别（录音仍会被读完丢弃）。
// - JSON：{ faqId } 点常见问题按钮，直接返回预生成的答案和语音，不调用模型；
//   或 { text } 浏览器识别出的文字（空字符串表示没识别到，返回“请再说一次”和常见问题按钮）。
// 响应见 shared/types.ts 的 ElderAskResponse：recognized 为 true 时是回答，为 false 时请长辈再说一遍。
// 还没有行程卡时返回 409，常见问题编号不存在时返回 404。
import { z } from 'zod';
import type { AppContext } from '../app';
import { askElder, ElderAskError, type ElderAskInput } from '../elder/qa';
import { HttpError, readJson, readRaw, type Router } from '../http/router';

/** 语音不超过 2MB（design.md Error Handling） */
export const MAX_ASK_AUDIO_BYTES = 2 * 1024 * 1024;

const QuestionText = z.string().trim().max(200, '问题最多 200 字');

const AskBody = z
  .object({
    faqId: z.string().trim().min(1).max(64).optional(),
    text: QuestionText.optional(),
  })
  .refine((b) => b.faqId !== undefined || b.text !== undefined, { message: '请提供录音、问题文字或常见问题编号' });

export function register(router: Router, ctx: AppContext): void {
  router.post('/api/elder/ask', async ({ req, query }) => {
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    const queryText = query.get('text');
    let input: ElderAskInput;
    if (contentType.startsWith('audio/')) {
      const audio = await readRaw(req, MAX_ASK_AUDIO_BYTES);
      input = queryText !== null ? { kind: 'text', text: QuestionText.parse(queryText) } : { kind: 'audio', audio };
    } else {
      const raw = await readJson(req);
      const body = AskBody.parse(raw === undefined && queryText !== null ? { text: queryText } : raw);
      input = body.faqId !== undefined ? { kind: 'faq', faqId: body.faqId } : { kind: 'text', text: body.text ?? '' };
    }
    try {
      return await askElder(ctx, input);
    } catch (err) {
      if (err instanceof ElderAskError) throw new HttpError(err.status, err.message);
      throw err;
    }
  });
}
