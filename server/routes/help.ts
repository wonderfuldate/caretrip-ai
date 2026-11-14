// 求助卡接口（需求 16；design.md 组件 10、14；任务 6.4）。
// - GET /api/help/presets：当前场景的 4 个常用求助按钮（HelpPresetsResponse）。
// - POST /api/help/card：生成求助卡（HelpCardResponse）。
//   录音：Content-Type 为 audio/*（16kHz 单声道 WAV），不超过 2MB；浏览器已识别时在 ?text= 带上文字，跳过服务端识别。
//   JSON：{ presetId } 点常用求助按钮，套用模板，不调用模型；或 { text } 浏览器识别出的文字。
// - POST /api/help/reply：工作人员的普通话回答（HelpReplyResponse）。
//   录音（audio/*，可带 ?text=）；或 JSON { text, typed? }，识别不了时工作人员在文字框里输入（typed 默认 true）。
// 还没有行程卡（/presets、/card）或还没有求助卡（/reply）时返回 409，求助编号不存在时返回 404。
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import type { AppContext } from '../app';
import { createHelpCard, HelpError, helpPresets, replyToHelp, type HelpCardInput, type HelpReplyInput } from '../elder/help';
import { HttpError, readJson, readRaw, type Router } from '../http/router';

/** 语音不超过 2MB（design.md Error Handling） */
export const MAX_HELP_AUDIO_BYTES = 2 * 1024 * 1024;

const NeedText = z.string().trim().max(200, '求助内容最多 200 字');
const ReplyText = z.string().trim().max(300, '回答最多 300 字');

const CardBody = z
  .object({
    presetId: z.string().trim().min(1).max(64).optional(),
    text: NeedText.optional(),
  })
  .refine((b) => b.presetId !== undefined || b.text !== undefined, { message: '请提供录音、求助内容或常用求助编号' });

const ReplyBody = z.object({
  text: ReplyText,
  typed: z.boolean().optional(),
});

const isAudio = (req: IncomingMessage) => String(req.headers['content-type'] ?? '').toLowerCase().startsWith('audio/');

/** HelpError 转成带状态码的 HttpError */
async function run<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HelpError) throw new HttpError(err.status, err.message);
    throw err;
  }
}

export function register(router: Router, ctx: AppContext): void {
  router.get('/api/help/presets', () => run(() => helpPresets(ctx)));

  router.post('/api/help/card', async ({ req, query }) => {
    const queryText = query.get('text');
    let input: HelpCardInput;
    if (isAudio(req)) {
      const audio = await readRaw(req, MAX_HELP_AUDIO_BYTES);
      input = queryText !== null ? { kind: 'text', text: NeedText.parse(queryText) } : { kind: 'audio', audio };
    } else {
      const raw = await readJson(req);
      const body = CardBody.parse(raw === undefined && queryText !== null ? { text: queryText } : raw);
      input = body.presetId !== undefined ? { kind: 'preset', presetId: body.presetId } : { kind: 'text', text: body.text ?? '' };
    }
    return run(() => createHelpCard(ctx, input));
  });

  router.post('/api/help/reply', async ({ req, query }) => {
    const queryText = query.get('text');
    let input: HelpReplyInput;
    if (isAudio(req)) {
      const audio = await readRaw(req, MAX_HELP_AUDIO_BYTES);
      input = queryText !== null ? { kind: 'text', text: ReplyText.parse(queryText), typed: false } : { kind: 'audio', audio };
    } else {
      const raw = await readJson(req);
      const body = ReplyBody.parse(raw === undefined && queryText !== null ? { text: queryText } : raw);
      input = { kind: 'text', text: body.text, typed: body.typed ?? true };
    }
    return run(() => replyToHelp(ctx, input));
  });
}
