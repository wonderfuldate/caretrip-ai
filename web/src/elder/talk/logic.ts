// 点按语音的显示规则：开始、说好了、回答；纯函数，不依赖 DOM 和 React。
// 流程：点一下开始 → 正在听 → 点“说好了”发送 → 等待 → 回答与方言语音。
// - 没听清（recognized 为 false）：大字和语音请长辈再说一遍，下面 3～4 个常见问题大按钮，点一个直接出答案；
// - 录不了音（没有麦克风权限、不是 https 页面）：大字“没有开麦克风，请点下面的问题”，同样给常见问题按钮；
// - 网络或服务端出错：“没有成功，请再说一次”。不显示任何技术信息。
import { sentences } from '../../../../shared/text';
import type { ElderAskResponse, ElderFaqButton } from '../../../../shared/types';
import { LONG_TIMEOUT_MS } from '../../common/api';
import type { SpeechItem } from '../../common/audio';
import type { SpeechLang } from '../../common/browserSpeech';

/** 问答语音在播放队列里的标识前缀（关掉回答页时只停自己的语音，不打断整屏提醒） */
export const TALK_SPEECH_PREFIX = 'elder-talk:';
/** 录音不到这么久（毫秒）算误触：不发送，提示重新开始 */
export const MIN_HOLD_MS = 500;
/** 误触提示显示多久（毫秒） */
export const SHORT_HINT_MS = 2500;
/** 常见问题按钮最多几个 */
export const MAX_FAQS = 4;
/** 提问的超时：服务端模型 20 秒超时后还会返回“请再说一次”，前端多等一些，避免先于服务端放弃 */
export const ASK_TIMEOUT_MS = LONG_TIMEOUT_MS;

/** 界面上的文字（普通话大字） */
export const TALK_TEXT = {
  idle: '点一下，问问小行',
  listening: '正在听…',
  tooShort: '没听到，请再点一下',
  waiting: '正在帮您查，请稍等',
  asked: '您问',
  noMic: '没有开麦克风，请点下面的问题',
  failed: '没有成功，请再说一次',
  faqLoading: '请稍等…',
  home: '回到首页',
} as const;

/** 本机朗读的几句话（长辈的方言）：服务端没有合成，由浏览器朗读 */
const SPOKEN = {
  tooShort: { yue: '未听到呀，请再撳一下，讲完再撳讲好咗。', cmn: '还没听到，请再点一下，说完再点说好了。' },
  noMic: { yue: '冇开麦克风，请点下面嘅问题。', cmn: '没有开麦克风，请点下面的问题。' },
  failed: { yue: '冇成功，唔该再讲一次。', cmn: '没有成功，请再说一次。' },
} as const satisfies Record<string, Record<SpeechLang, string>>;

/** 一段要播的话：一定有文字（大字和浏览器朗读兜底）和标识 */
export type TalkSpeech = SpeechItem & { key: string; text: string; lang: SpeechLang };

/** 语音按钮的状态：idle 平时；holding 正在听；hint 录音太短 */
export type TalkPhase = 'idle' | 'holding' | 'hint';

/** 整屏的回答页 */
export type TalkScreen =
  /** 结束录音后、点常见问题后等待回答 */
  | { kind: 'waiting' }
  /** 听懂了：您问 + 方言回答 */
  | { kind: 'answer'; question: string; lines: string[]; speech: TalkSpeech }
  /** 没听清或录不了音：一两句大字 + 常见问题按钮（loading 时按钮还在加载） */
  | { kind: 'choose'; lines: string[]; faqs: ElderFaqButton[]; loading: boolean; speech: TalkSpeech; httpsUrl?: string }
  /** 网络或服务端出错 */
  | { kind: 'failed'; lines: string[]; speech: TalkSpeech };

/** 要发给 POST /api/elder/ask 的内容 */
export type AskRequest =
  /** 录音（16kHz 单声道 WAV），服务端识别 */
  | { kind: 'audio'; audio: Blob }
  /** 浏览器识别出的文字（空字符串表示没听到），或常见问题编号 */
  | { kind: 'json'; body: { text: string } | { faqId: string } };

/** 录音时长是否太短（误触） */
export function isTooShort(heldMs: number): boolean {
  return !(heldMs >= MIN_HOLD_MS);
}

/** 按钮上的文字 */
export function talkLabel(phase: TalkPhase): string {
  return phase === 'holding' ? TALK_TEXT.listening : phase === 'hint' ? TALK_TEXT.tooShort : TALK_TEXT.idle;
}

/** 语音标识：种类 + 第几次提问，同一种话前后两次不会混淆 */
export function talkSpeechKey(kind: string, seq: number): string {
  return `${TALK_SPEECH_PREFIX}${kind}:${seq}`;
}

/** 大字按句分行；分不出句子时整段一行 */
export function linesOf(text: string): string[] {
  const t = text.trim();
  const out = sentences(t);
  return out.length > 0 ? out : t ? [t] : [];
}

/** 常见问题按钮：去掉空的和重复的，最多 4 个，保持服务端给的顺序 */
export function faqsOf(faqs: readonly ElderFaqButton[] | undefined): ElderFaqButton[] {
  const seen = new Set<string>();
  const out: ElderFaqButton[] = [];
  for (const f of faqs ?? []) {
    const id = f.id.trim();
    const label = f.label.trim();
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
    if (out.length >= MAX_FAQS) break;
  }
  return out;
}

const speechOf = (kind: string, seq: number, text: string, lang: SpeechLang, url?: string): TalkSpeech => ({
  ...(url ? { url } : {}),
  text,
  lang,
  key: talkSpeechKey(kind, seq),
});

/** 服务端的回答 → 回答页：听懂了显示回答，没听清显示“请再说一次”和常见问题按钮 */
export function screenOfResponse(res: ElderAskResponse, lang: SpeechLang, seq: number): TalkScreen {
  if (res.recognized) {
    const text = res.answerDialect.trim() || res.answerMandarin.trim();
    return {
      kind: 'answer',
      question: res.question.trim(),
      lines: linesOf(text),
      speech: speechOf('answer', seq, text, lang, res.audioUrl),
    };
  }
  const text = res.retryDialect.trim() || res.retryMandarin.trim();
  return {
    kind: 'choose',
    lines: linesOf(text),
    faqs: faqsOf(res.faqs),
    loading: false,
    speech: speechOf('retry', seq, text, lang, res.retryAudioUrl),
  };
}

/**
 * 录不了音时的页面：“没有开麦克风，请点下面的问题”和常见问题按钮。
 * faqs 为 undefined 表示按钮还在加载；不是 https 页面时附上给演示操作员看的 https 地址。
 */
export function noMicScreen(lang: SpeechLang, seq: number, options: { faqs?: readonly ElderFaqButton[]; httpsUrl?: string } = {}): TalkScreen {
  return {
    kind: 'choose',
    lines: [TALK_TEXT.noMic],
    faqs: faqsOf(options.faqs),
    loading: options.faqs === undefined,
    speech: speechOf('nomic', seq, SPOKEN.noMic[lang], lang),
    ...(options.httpsUrl ? { httpsUrl: options.httpsUrl } : {}),
  };
}

/** 网络或服务端出错 */
export function failedScreen(lang: SpeechLang, seq: number): TalkScreen {
  return { kind: 'failed', lines: [TALK_TEXT.failed], speech: speechOf('failed', seq, SPOKEN.failed[lang], lang) };
}

/** 录音太短时朗读的提示 */
export function tooShortSpeech(lang: SpeechLang, seq: number): TalkSpeech {
  return speechOf('short', seq, SPOKEN.tooShort[lang], lang);
}

/**
 * 结束录音后发什么：浏览器识别出了文字（包括空字符串）就只发文字，否则发录音；都没有时为 undefined。
 * （浏览器识别时服务端不再识别录音，所以不必上传录音。）
 */
export function askRequestOf(wav: Blob | undefined, browserText: string | undefined): AskRequest | undefined {
  if (browserText !== undefined) return { kind: 'json', body: { text: browserText.trim().slice(0, 200) } };
  if (wav && wav.size > 0) return { kind: 'audio', audio: wav };
  return undefined;
}

/** 回答页要播的那段话（等待中没有） */
export function speechOfScreen(screen: TalkScreen | undefined): TalkSpeech | undefined {
  return screen && screen.kind !== 'waiting' ? screen.speech : undefined;
}
