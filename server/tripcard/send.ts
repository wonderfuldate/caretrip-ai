// 送出行程卡（需求 9.1、9.2、9.4、9.5；design.md 组件 8，接口 POST /api/tripcard/send，任务 5.5）。
// - 留言二选一，也可以不留言：文字留言不超过 100 字；语音留言是 POST /api/media 返回的 /media/{文件名}，文件须在 media 目录中。
// - 文字留言用 speakText 改写成长辈的方言并合成朗读语音（在 store.update 之外等待；speakText 不抛错，没有语音也照常送出）。
//   为了长辈端在 2 秒内收到（需求 9.2），最多等 speakBudgetMs（默认 1.5 秒）：来得及就和行程卡一起送出；
//   来不及就先送出（message 只有原文），朗读在后台完成后补上 dialectText 和 audioUrl。
// - 送出时在一次 store.update 中：写入 message、delivered = true、deliveredAt；看护面板时间线追加
//   “行程卡已送达，等待{称呼}打开”（来源 demo）；行程卡有接站消息时向 pickupMessages 追加一条（模拟发送，由子女端标明）。
// - 前置条件：已有对应当前订单的行程卡，且还没有送出（都返回 409）。update 中再检查一次，抛错时状态不变。
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { demoNow } from '../../shared/clock';
import type { DemoState, PickupMessage, TimelineEntry, TripCard } from '../../shared/types';
import type { AppConfig } from '../config';
import { appendTimeline, primaryElderTitle } from '../demo/timeline';
import { HttpError } from '../http/router';
import { isSafeMediaName, MEDIA_URL_PREFIX, mimeOf } from '../http/static';
import type { SpeechService } from '../speech';
import type { Logger, StateStore } from '../state/store';
import { speakText, type DialectGateway, type SpokenResult } from './dialect';

/** 文字留言的字数上限（按字符计，表情等算 1 个字） */
export const MESSAGE_MAX_CHARS = 100;
/** 送出时最多等文字留言的方言朗读多久 */
export const SPEAK_BUDGET_MS = 1500;

export type TripCardMessage = NonNullable<TripCard['message']>;

/** 送出行程卡用到的应用上下文（AppContext 满足这个结构） */
export interface SendTripCardDeps {
  store: StateStore;
  gateway: DialectGateway;
  speech: Pick<SpeechService, 'synthesize'>;
  logger: Logger;
  /** {dataDir}/media：语音留言所在目录 */
  mediaDir: string;
  /** 有时使用 {dataDir}/dialect-cache.json 改写缓存 */
  config?: Pick<AppConfig, 'dataDir'>;
}

export interface SendTripCardInput {
  /** 文字留言；空白视为不留言 */
  text?: string | null;
  /** 语音留言地址（POST /api/media 返回的 url） */
  audioUrl?: string | null;
}

export interface SendTripCardOptions {
  /** 默认 1500 毫秒 */
  speakBudgetMs?: number;
}

export interface SendTripCardResult {
  /** 送出后的行程卡（已冻结） */
  tripCard: TripCard;
  /** 时间线上新加的那一条 */
  timeline: TimelineEntry;
  /** 发给接站人的消息（行程卡没有接站安排时没有） */
  pickupMessage?: PickupMessage;
  /** 文字留言的朗读在后台补上时，补完（或放弃）后完成；没有后台任务时为 undefined。不会失败 */
  pending?: Promise<void>;
}

type ParsedMessage = { kind: 'text'; text: string } | { kind: 'voice'; audioUrl: string };

/** 字符数（按码点，表情算 1 个） */
export function charCount(text: string): number {
  return [...text].length;
}

/**
 * 语音留言地址对应的文件：只接受 /media/{简单文件名}，扩展名是音频，文件在 media 目录中。
 * 不合法时抛出 400。
 */
export function voiceMessageFile(mediaDir: string, url: string): string {
  const bad = () => new HttpError(400, '语音留言的地址不正确，请重新录一段');
  if (!url.startsWith(MEDIA_URL_PREFIX)) throw bad();
  const name = url.slice(MEDIA_URL_PREFIX.length);
  if (!isSafeMediaName(name) || !mimeOf(name).startsWith('audio/')) throw bad();
  const file = join(mediaDir, name);
  let isFile = false;
  try {
    isFile = statSync(file).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw new HttpError(400, '找不到这段语音留言，请重新录一段');
  return file;
}

/** 校验留言：文字和语音只能选一种；文字不超过 100 字。不留言时返回 undefined */
export function parseTripCardMessage(input: SendTripCardInput, mediaDir: string): ParsedMessage | undefined {
  const text = input.text?.trim() ?? '';
  const audioUrl = input.audioUrl?.trim() ?? '';
  if (text !== '' && audioUrl !== '') throw new HttpError(400, '文字留言和语音留言只能选一种');
  if (text !== '') {
    const n = charCount(text);
    if (n > MESSAGE_MAX_CHARS) throw new HttpError(400, `文字留言最多 ${MESSAGE_MAX_CHARS} 字，现在有 ${n} 字`);
    return { kind: 'text', text };
  }
  if (audioUrl !== '') {
    voiceMessageFile(mediaDir, audioUrl);
    return { kind: 'voice', audioUrl };
  }
  return undefined;
}

/** 可以送出的行程卡；没有行程卡（或不是当前订单的）、已经送出时抛出 409 */
export function sendableTripCard(state: DemoState): TripCard {
  const card = state.tripCard;
  if (!card || state.order?.id !== card.orderId) throw new HttpError(409, '还没有行程卡，请先完成模拟支付');
  if (card.delivered) throw new HttpError(409, '行程卡已经送出了');
  return card;
}

/** 长辈的方言：行程卡主联系人在出行信息中的方言（取不到时用普通话） */
export function elderDialectOf(state: Pick<DemoState, 'request'>, card: Pick<TripCard, 'primaryElderId'>): string {
  const elders = state.request?.elders ?? [];
  return (elders.find((e) => e.id === card.primaryElderId) ?? elders.find((e) => e.isPrimary) ?? elders[0])?.dialect ?? 'cmn';
}

/** 看护面板的记录 */
export function deliveredTimelineText(state: Pick<DemoState, 'request' | 'tripCard'>): string {
  return `行程卡已送达，等待${primaryElderTitle(state)}打开`;
}

const LATE = Symbol('late');

/** p 在 ms 毫秒内完成时返回结果，否则返回 LATE（p 不会失败） */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(LATE), Math.max(0, ms));
    void p.then((v) => {
      clearTimeout(timer);
      resolve(v);
    });
  });
}

function textMessage(text: string, spoken: SpokenResult | undefined): TripCardMessage {
  return {
    kind: 'text',
    text,
    ...(spoken && spoken.dialectText !== '' ? { dialectText: spoken.dialectText } : {}),
    ...(spoken?.audioUrl ? { audioUrl: spoken.audioUrl } : {}),
  };
}

/**
 * 送出行程卡。留言不合法时抛出 400，行程卡不能送出时抛出 409（状态都不变）。
 * 文字留言的朗读来不及时先送出，result.pending 在后台补上朗读后完成。
 */
export async function sendTripCard(
  ctx: SendTripCardDeps,
  input: SendTripCardInput,
  options: SendTripCardOptions = {},
): Promise<SendTripCardResult> {
  const { store, logger } = ctx;
  const message = parseTripCardMessage(input, ctx.mediaDir);
  // 先检查一次，不能送出时不调用模型
  const first = sendableTripCard(store.get());
  const orderId = first.orderId;

  let spoken: SpokenResult | undefined;
  let late: Promise<SpokenResult | undefined> | undefined;
  if (message?.kind === 'text') {
    const dialect = elderDialectOf(store.get(), first);
    const speaking = speakText(ctx, message.text, dialect).catch((err: unknown): undefined => {
      logger.warn(`[tripcard] 文字留言的方言朗读失败，只送出原文：${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    });
    const r = await within(speaking, options.speakBudgetMs ?? SPEAK_BUDGET_MS);
    if (r === LATE) late = speaking;
    else spoken = r;
  }

  const sent = store.update((d) => {
    const card = sendableTripCard(d);
    if (card.orderId !== orderId) throw new HttpError(409, '行程卡已经变化，请刷新后重新送出');
    const at = demoNow(d.clock, Date.now());
    if (message?.kind === 'text') card.message = textMessage(message.text, spoken);
    else if (message?.kind === 'voice') card.message = { kind: 'voice', audioUrl: message.audioUrl };
    else delete card.message;
    card.delivered = true;
    card.deliveredAt = at;
    const timeline = appendTimeline(d, { at, text: deliveredTimelineText(d), source: 'demo' });
    let pickupMessage: PickupMessage | undefined;
    if (card.pickupMessage) {
      pickupMessage = { at, to: card.pickupMessage.to, text: card.pickupMessage.text };
      d.pickupMessages.push(pickupMessage);
    }
    return { timeline, deliveredAt: at, pickupMessage };
  });

  const result: SendTripCardResult = {
    tripCard: store.get().tripCard!,
    timeline: sent.timeline,
    ...(sent.pickupMessage ? { pickupMessage: sent.pickupMessage } : {}),
  };
  if (late && message?.kind === 'text') {
    const key = { orderId, deliveredAt: sent.deliveredAt, text: message.text };
    result.pending = late
      .then((r) => {
        if (r) fillSpokenMessage(store, key, r);
      })
      .catch((err: unknown) => logger.error('[tripcard] 补上文字留言的方言朗读时出错', err));
  }
  return result;
}

/** 后台朗读完成后补上 dialectText、audioUrl；行程卡已重置、换了订单或留言已变化时不写入 */
function fillSpokenMessage(store: StateStore, key: { orderId: string; deliveredAt: string; text: string }, spoken: SpokenResult): void {
  const stillSame = (s: DemoState) => {
    const c = s.tripCard;
    const m = c?.message;
    return (
      c?.orderId === key.orderId &&
      c.deliveredAt === key.deliveredAt &&
      m?.kind === 'text' &&
      m.text === key.text &&
      m.dialectText === undefined
    );
  };
  if (spoken.dialectText === '' || !stillSame(store.get())) return;
  store.update((d) => {
    if (!stillSame(d)) return;
    d.tripCard!.message = textMessage(key.text, spoken);
  });
}
