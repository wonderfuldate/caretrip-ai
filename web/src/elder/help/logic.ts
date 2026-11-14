// 求助流程（任务 10.4；需求 16、26）的页面规则：纯函数，不依赖 DOM 和 React，便于单测。
// 一共几屏（HelpStep）：
// - loading：正在取常用求助按钮；loadFailed：没取到（“没有成功，请再点一次”）；noTrip：还没有行程卡（接口 409）；
// - choose：“要问什么？”、4 个常用求助大按钮和“按住说”；没听清长辈说的话时带 retry（方言请再讲一次）；
// - making：正在写求助卡；
// - card：求助卡页（给工作人员看）：大字普通话求助卡和“按住说普通话”；没听清工作人员时带 staffRetry 并显示文字输入框；
// - reply：回答页（给长辈看）：方言大字和普通话原文。
import type { HelpCard, HelpCardResponse, HelpPresetButton, HelpReplyResponse } from '../../../../shared/types';
import { sentences } from '../../../../shared/text';
import type { SpeechItem } from '../../common/audio';
import type { SpeechLang } from '../../common/browserSpeech';
import type { RecorderError, RecorderErrorCode } from '../../common/recorder';

/** 求助流程里所有语音的标识前缀（离开求助时据此停掉自己的语音） */
export const HELP_SPEECH_PREFIX = 'elder-help:';
/** 按住不到这么久（毫秒）当作误触，不发送 */
export const MIN_HOLD_MS = 500;
/** 误触后按钮上的提示显示多久（毫秒） */
export const HOLD_HINT_MS = 2500;
/** 松开后最多等浏览器识别结果这么久（毫秒） */
export const RECOGNITION_WAIT_MS = 4000;
/** 与服务端一致：求助内容最多 200 字，工作人员的回答最多 300 字（server/routes/help.ts） */
export const MAX_NEED_CHARS = 200;
export const MAX_REPLY_CHARS = 300;

/** 页面上的固定文字 */
export const HELP_TEXT = {
  title: '要问什么？',
  loading: '请稍等…',
  making: '正在写求助卡，请稍等',
  translating: '正在翻译，请稍等…',
  /** 求助卡页顶部给长辈的提示，分两行 */
  showStaff: ['把手机给', '工作人员看'],
  staffHeading: '工作人员说',
  failed: '没有成功，请再点一次',
  noTrip: '还没有收到行程卡',
  typePlaceholder: '请工作人员在这里输入回答',
  holdElder: '按住说',
  holdStaff: '按住说普通话',
  listening: '正在听，说完松开',
  tooShort: '要按住不放再说',
} as const;

/** 没听清长辈说的话：方言请再讲一次 */
export interface ElderRetry {
  dialect: string;
  mandarin: string;
  audioUrl?: string;
  /** 第几次提示（语音标识用，每次都重新播报） */
  seq: number;
}

/** 工作人员的一次回答（回答页显示的部分） */
export interface ReplyView {
  id: string;
  dialect: string;
  mandarin: string;
  audioUrl?: string;
}

export type CardStep = {
  kind: 'card';
  card: HelpCard;
  /** 没听清工作人员的回答：请再说一遍的提示（同时显示文字输入框） */
  staffRetry?: string;
  /** 正在翻译工作人员的回答 */
  pending?: boolean;
  /** 上一次没有成功（网络或服务端出错、录音失败） */
  failed?: boolean;
};

export type HelpStep =
  | { kind: 'loading' }
  | { kind: 'loadFailed' }
  | { kind: 'noTrip' }
  | { kind: 'choose'; presets: HelpPresetButton[]; retry?: ElderRetry; failed?: boolean }
  | { kind: 'making'; presets: HelpPresetButton[] }
  | CardStep
  | { kind: 'reply'; card: HelpCard; reply: ReplyView };

/** POST /api/help/card 的结果：生成了求助卡 → 求助卡页；没听清 → 回到选择页，带方言提示和服务端给的 4 个按钮 */
export function stepAfterCard(res: HelpCardResponse, seq: number): HelpStep {
  if (res.recognized) return { kind: 'card', card: res.card };
  return {
    kind: 'choose',
    presets: res.presets,
    retry: {
      dialect: res.retryDialect,
      mandarin: res.retryMandarin,
      ...(res.retryAudioUrl ? { audioUrl: res.retryAudioUrl } : {}),
      seq,
    },
  };
}

/** POST /api/help/reply 的结果：翻译好了 → 回答页；没听清 → 留在求助卡页，提示再说一遍并显示文字输入框 */
export function stepAfterReply(card: HelpCard, res: HelpReplyResponse): HelpStep {
  if (res.recognized) {
    return {
      kind: 'reply',
      card,
      reply: { id: res.reply.id, dialect: res.dialect, mandarin: res.mandarin, ...(res.audioUrl ? { audioUrl: res.audioUrl } : {}) },
    };
  }
  return { kind: 'card', card, staffRetry: res.retryMandarin };
}

/** 接口返回 409（还没有行程卡或还没有求助卡） */
export function isConflict(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 409;
}

/** 生成求助卡出错：没有行程卡 → noTrip；其他 → 回到选择页并提示再点一次 */
export function stepAfterCardError(err: unknown, presets: HelpPresetButton[]): HelpStep {
  return isConflict(err) ? { kind: 'noTrip' } : { kind: 'choose', presets, failed: true };
}

// ---------------------------------------------------------------------------
// 语音
// ---------------------------------------------------------------------------

export type HelpSpeech = SpeechItem & { key: string };

/** 求助卡写好后给长辈听的方言话（请长辈把手机给工作人员看） */
export function cardSpeech(card: Pick<HelpCard, 'id' | 'elderDialect' | 'elderAudioUrl'>, lang: SpeechLang): HelpSpeech {
  return {
    ...(card.elderAudioUrl ? { url: card.elderAudioUrl } : {}),
    text: card.elderDialect,
    lang,
    key: `${HELP_SPEECH_PREFIX}card:${card.id}`,
  };
}

/** 工作人员回答的方言翻译 */
export function replySpeech(reply: ReplyView, lang: SpeechLang): HelpSpeech {
  return { ...(reply.audioUrl ? { url: reply.audioUrl } : {}), text: reply.dialect, lang, key: `${HELP_SPEECH_PREFIX}reply:${reply.id}` };
}

/** 没听清长辈说的话：方言请再讲一次 */
export function retrySpeech(retry: ElderRetry, lang: SpeechLang): HelpSpeech {
  return { ...(retry.audioUrl ? { url: retry.audioUrl } : {}), text: retry.dialect, lang, key: `${HELP_SPEECH_PREFIX}retry:${retry.seq}` };
}

/** 这一屏对应的语音（“再听一遍”播它）；没有语音的屏为 undefined */
export function speechOfStep(step: HelpStep, lang: SpeechLang): HelpSpeech | undefined {
  switch (step.kind) {
    case 'card':
      return cardSpeech(step.card, lang);
    case 'reply':
      return replySpeech(step.reply, lang);
    case 'choose':
      return step.retry ? retrySpeech(step.retry, lang) : undefined;
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// 录音
// ---------------------------------------------------------------------------

/** 按住时间太短，当作误触 */
export function isAccidentalHold(heldMs: number): boolean {
  return !(heldMs >= MIN_HOLD_MS);
}

/** 这些情况再按也录不了：不是 https、浏览器不支持、没有麦克风权限、没有麦克风。此时隐藏按住说，改用按钮和文字输入框 */
export function isRecordingBlocked(code: RecorderErrorCode): boolean {
  return code === 'insecure' || code === 'unsupported' || code === 'denied' || code === 'no-device';
}

/** 给演示操作员的一行小字（录不了音的原因）；能录音时为 undefined */
export function operatorHintOf(err: Pick<RecorderError, 'code' | 'httpsUrl'> | undefined): string | undefined {
  if (!err) return undefined;
  switch (err.code) {
    case 'insecure':
      return err.httpsUrl ? `请用 https 打开：${err.httpsUrl}` : '请用 https 打开本页';
    case 'denied':
      return '请在浏览器地址栏允许使用麦克风';
    case 'no-device':
      return '没有找到麦克风';
    case 'unsupported':
      return '这个浏览器不能录音';
    default:
      return undefined;
  }
}

/** 浏览器识别出的文字作为 ?text= 随录音发送；没有文字时为 undefined（由服务端识别）。超过上限的截断 */
export function recognizedQuery(text: string | undefined, max: number): { text: string } | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  return { text: [...t].slice(0, max).join('') };
}

/** 等浏览器识别结果，最多等 ms 毫秒；没有文字、出错或超时都为 undefined */
export function settleWithin(result: Promise<string>, ms: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    result.then(
      (text) => {
        clearTimeout(timer);
        resolve(text.trim() || undefined);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// 显示
// ---------------------------------------------------------------------------

/** 工作人员在文字框里输入的回答：去掉首尾空白，空的为 undefined，超过上限的截断 */
export function typedReplyText(input: string): string | undefined {
  const t = input.trim();
  if (!t) return undefined;
  return [...t].slice(0, MAX_REPLY_CHARS).join('');
}

/** 求助卡大字：一句一行，便于工作人员阅读 */
export function cardLines(card: Pick<HelpCard, 'text'>): string[] {
  const lines = sentences(card.text);
  return lines.length > 0 ? lines : [card.text];
}

/** 给工作人员的说明：能录音时用服务端的“按住下面的按钮说普通话”；录不了音时改为请在下面输入 */
export function staffNoteOf(card: Pick<HelpCard, 'dialectNote' | 'dialectName'>, canRecord: boolean): string {
  if (canRecord) return card.dialectNote;
  const name = card.dialectName.trim();
  return name && name !== '普通话'
    ? `老人只会讲${name}。请在下面输入回答，手机会翻译成${name}读给他们听。`
    : '请在下面输入回答，手机会读给老人听。';
}

/** 普通话原文与方言文字相同（长辈讲普通话或没有翻译）时不再重复显示 */
export function showMandarin(reply: Pick<ReplyView, 'dialect' | 'mandarin'>): boolean {
  const m = reply.mandarin.trim();
  return m !== '' && m !== reply.dialect.trim();
}
