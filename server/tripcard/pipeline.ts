// 行程卡后处理（design.md 组件 8 的“方言化与预合成”；任务 5.3）：支付成功、行程卡写入状态后在后台进行，不阻塞支付接口。
// 1. 方言改写：收集行程卡中所有需要播报的普通话文字（去重），rewriteToDialect 批量改写，
//    在一次 store.update 中写回各 dialect 字段，compiled.dialectDone = true。
// 2. 语音预合成：按长辈首先会听到的顺序（概要 → 第一段大交通的步骤 → 提醒按触发时间 → 每日卡片 → 常见问题 → 其余）
//    合成方言文字，并发 3；每完成约 10 条或每 3 秒合并一次 store.update 写入 audioUrl，全部完成后 compiled.audioDone = true。
//    粤语用粤语声音，其他方言用普通话声音；单条失败只记日志。
// - 发给接站司机的 pickupMessage 保持普通话，不改写也不合成。
// - 同一订单同时只跑一次（再次调用返回进行中的那一次）；已完成的步骤不再做，所以服务重启后可以接着处理。
// - 一键重置或订单变化（订单号、支付时间或行程卡不再对应）后立即停止：中止进行中的改写请求，不再写回。
// - 写回按文字匹配：只更新普通话原文（或方言文字）与处理时相同的条目，期间被其他模块改过的条目不受影响。
import { compareIso } from '../../shared/time';
import type { DemoState, TripCard, TripCardFaq } from '../../shared/types';
import type { AppConfig } from '../config';
import type { SpeechService } from '../speech';
import type { Logger, StateStore } from '../state/store';
import {
  dialectCacheOf,
  isCantonese,
  mapWithLimit,
  rewriteToDialectDetailed,
  speechDialectOf,
  type DialectCache,
  type DialectGateway,
  type RewriteOptions,
} from './dialect';

export const AUDIO_CONCURRENCY = 3;
/** 每完成这么多条合并写入一次 */
export const AUDIO_FLUSH_EVERY = 10;
/** 有新完成的条目时最迟多久写入一次 */
export const AUDIO_FLUSH_MS = 3000;

/** 后处理用到的应用上下文（AppContext 满足这个结构） */
export interface TripCardPipelineDeps {
  store: StateStore;
  gateway: DialectGateway;
  speech: Pick<SpeechService, 'synthesize'>;
  logger: Logger;
  /** 有时使用 {dataDir}/dialect-cache.json 改写缓存 */
  config?: Pick<AppConfig, 'dataDir'>;
}

export interface ProcessTripCardOptions {
  /** 改写缓存；默认 {dataDir}/dialect-cache.json，null 表示不用缓存 */
  cache?: DialectCache | null;
  /** 合成并发，默认 3 */
  audioConcurrency?: number;
  /** 默认 10 */
  flushEvery?: number;
  /** 默认 3000 */
  flushMs?: number;
  /** 改写的批大小、并发和超时 */
  rewrite?: Pick<RewriteOptions, 'batchSize' | 'concurrency' | 'timeoutMs'>;
}

export interface ProcessTripCardResult {
  /** done：处理完成；cancelled：中途重置或订单变化，停止且不再写回；skipped：状态中没有这一单的行程卡 */
  status: 'done' | 'cancelled' | 'skipped';
  dialect: {
    /** 是否跳过（之前已完成） */
    skipped: boolean;
    /** 去重后需要改写的条数 */
    total: number;
    /** 改写成功的条数（包括命中改写缓存） */
    rewritten: number;
    cached: number;
    batches: number;
    failedBatches: number;
    keyInfoChanged: number;
    ms: number;
  };
  audio: {
    skipped: boolean;
    /** 去重后需要语音的条数 */
    total: number;
    /** 已有语音的条数（包括之前已有的） */
    ready: number;
    /** 本次合成的条数，其中命中语音缓存的条数 */
    synthesized: number;
    cached: number;
    failed: number;
    ms: number;
  };
}

// ---------------------------------------------------------------------------
// 行程卡中需要方言和语音的内容
// ---------------------------------------------------------------------------

/** 一条需要播报的内容；set 直接修改所在的对象（只在 store.update 的副本上调用） */
export interface SpokenEntry {
  mandarin: string;
  dialect: string;
  audioUrl?: string;
  set(patch: { dialect?: string; audioUrl?: string }): void;
}

type SpokenLike = { mandarin: string; dialect: string; audioUrl?: string };

function spoken(o: SpokenLike): SpokenEntry {
  return {
    mandarin: o.mandarin,
    dialect: o.dialect,
    ...(o.audioUrl ? { audioUrl: o.audioUrl } : {}),
    set: (p) => {
      if (p.dialect !== undefined) o.dialect = p.dialect;
      if (p.audioUrl !== undefined) o.audioUrl = p.audioUrl;
    },
  };
}

function faqSpoken(f: TripCardFaq): SpokenEntry {
  return {
    mandarin: f.answerMandarin,
    dialect: f.answerDialect,
    ...(f.audioUrl ? { audioUrl: f.audioUrl } : {}),
    set: (p) => {
      if (p.dialect !== undefined) f.answerDialect = p.dialect;
      if (p.audioUrl !== undefined) f.audioUrl = p.audioUrl;
    },
  };
}

/**
 * 行程卡中所有需要方言和语音的内容，按长辈首先会听到的顺序：
 * 概要 → 第一段大交通的陪行步骤 → 提醒（按触发时间，已跳过的放到最后）→ 每日卡片 → 常见问题 → 其余大交通的步骤 → 已跳过的提醒。
 * 不含发给接站司机的 pickupMessage。
 */
export function spokenEntries(card: TripCard): SpokenEntry[] {
  const [first, ...others] = card.legs;
  const reminders = card.reminders
    .map((r, i) => ({ r, i }))
    .sort((a, b) => compareIso(a.r.triggerAt, b.r.triggerAt) || a.i - b.i)
    .map(({ r }) => r);
  return [
    spoken(card.overview),
    ...(first?.steps ?? []).map(spoken),
    ...reminders.filter((r) => r.status !== 'skipped').map(spoken),
    ...card.dayCards.map(spoken),
    ...card.faq.map(faqSpoken),
    ...others.flatMap((l) => l.steps.map(spoken)),
    ...reminders.filter((r) => r.status === 'skipped').map(spoken),
  ];
}

/** 去重（保持第一次出现的顺序），去掉空文字 */
function uniqueTexts(texts: readonly string[]): string[] {
  return [...new Set(texts.filter((t) => t.trim() !== ''))];
}

/** 需要语音的文字（去重）和其中还没有语音的（某个条目没有 audioUrl 就算没有） */
function audioTargets(card: TripCard): { texts: string[]; missing: string[] } {
  const entries = spokenEntries(card);
  const texts = uniqueTexts(entries.map((e) => e.dialect));
  const missing = new Set(entries.filter((e) => !e.audioUrl && e.dialect.trim() !== '').map((e) => e.dialect));
  return { texts, missing: texts.filter((t) => missing.has(t)) };
}

/** 长辈的方言：行程卡主联系人在出行信息中的方言 */
function elderDialectOf(state: DemoState, card: TripCard): string {
  const elders = state.request?.elders ?? [];
  return (elders.find((e) => e.id === card.primaryElderId) ?? elders.find((e) => e.isPrimary) ?? elders[0])?.dialect ?? 'cmn';
}

function cardOf(state: DemoState, orderId: string, paidAt?: string): TripCard | undefined {
  if (state.order?.id !== orderId || state.tripCard?.orderId !== orderId) return undefined;
  if (paidAt !== undefined && state.order.paidAt !== paidAt) return undefined;
  return state.tripCard;
}

function emptyResult(status: ProcessTripCardResult['status']): ProcessTripCardResult {
  return {
    status,
    dialect: { skipped: true, total: 0, rewritten: 0, cached: 0, batches: 0, failedBatches: 0, keyInfoChanged: 0, ms: 0 },
    audio: { skipped: true, total: 0, ready: 0, synthesized: 0, cached: 0, failed: 0, ms: 0 },
  };
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const preview = (text: string) => (text.length > 24 ? `${text.slice(0, 24)}…` : text);

// ---------------------------------------------------------------------------
// processTripCard
// ---------------------------------------------------------------------------

/** 进行中的处理：按状态存储（测试中可能同时有多个应用）和订单号 */
const inflight = new WeakMap<StateStore, Map<string, Promise<ProcessTripCardResult>>>();

/**
 * 行程卡后处理：方言改写，再预合成语音。不会抛出（出错只记日志）。
 * 同一订单正在处理时返回进行中的那一次；状态中没有这一单的行程卡时返回 skipped。
 */
export function processTripCard(
  ctx: TripCardPipelineDeps,
  orderId: string,
  options: ProcessTripCardOptions = {},
): Promise<ProcessTripCardResult> {
  if (!cardOf(ctx.store.get(), orderId)) return Promise.resolve(emptyResult('skipped'));
  let running = inflight.get(ctx.store);
  if (!running) {
    running = new Map();
    inflight.set(ctx.store, running);
  }
  const existing = running.get(orderId);
  if (existing) return existing;
  const map = running;
  const job = run(ctx, orderId, options)
    .catch((err: unknown) => {
      ctx.logger.error(`[tripcard] 行程卡 ${orderId} 后台处理出错`, err);
      return emptyResult('cancelled');
    })
    .finally(() => map.delete(orderId));
  map.set(orderId, job);
  return job;
}

/** 状态中的行程卡还没处理完（如服务在后台处理期间重启）时继续处理；没有要做的时返回 undefined */
export function resumeTripCardProcessing(ctx: TripCardPipelineDeps): Promise<ProcessTripCardResult> | undefined {
  const s = ctx.store.get();
  const card = s.tripCard;
  if (!card || s.order?.id !== card.orderId) return undefined;
  if (card.compiled.dialectDone && card.compiled.audioDone) return undefined;
  return processTripCard(ctx, card.orderId);
}

async function run(ctx: TripCardPipelineDeps, orderId: string, options: ProcessTripCardOptions): Promise<ProcessTripCardResult> {
  const { store, logger } = ctx;
  const paidAt = store.get().order!.paidAt;
  const alive = (s: DemoState = store.get()) => cardOf(s, orderId, paidAt) !== undefined;
  const controller = new AbortController();
  const unsubscribe = store.subscribe((s) => {
    if (!alive(s)) controller.abort();
  });
  const result = emptyResult('done');
  const cancelled = (): ProcessTripCardResult => {
    logger.log(`[tripcard] 行程卡 ${orderId} 已重置或订单已变化，停止后台处理`);
    return { ...result, status: 'cancelled' };
  };

  try {
    const first = cardOf(store.get(), orderId)!;
    const dialect = elderDialectOf(store.get(), first);
    const cache = options.cache === null ? undefined : (options.cache ?? dialectCacheOf(ctx));

    // 第 1 步：方言改写
    if (!first.compiled.dialectDone) {
      const t0 = Date.now();
      const cantonese = isCantonese(dialect);
      const texts = cantonese ? uniqueTexts(spokenEntries(first).map((e) => e.mandarin)) : [];
      let r: Awaited<ReturnType<typeof rewriteToDialectDetailed>>;
      try {
        r = await rewriteToDialectDetailed(ctx.gateway, texts, dialect, {
          signal: controller.signal,
          logger,
          ...(cache ? { cache } : {}),
          ...options.rewrite,
        });
      } catch (err) {
        if (controller.signal.aborted || !alive()) return cancelled();
        throw err;
      }
      if (!alive()) return cancelled();
      const byMandarin = new Map(texts.map((t, i) => [t, r.texts[i]!]));
      const rewritten = r.rewritten.filter(Boolean).length;
      store.update((d) => {
        const card = d.tripCard!;
        for (const e of spokenEntries(card)) {
          const v = byMandarin.get(e.mandarin);
          if (v !== undefined && v !== e.dialect) e.set({ dialect: v });
        }
        const audio = audioTargets(card);
        Object.assign(card.compiled, {
          dialectDone: true,
          dialectTotal: texts.length,
          dialectReady: rewritten,
          audioTotal: audio.texts.length,
          audioReady: audio.texts.length - audio.missing.length,
          audioFailed: 0,
        });
      });
      result.dialect = {
        skipped: false,
        total: texts.length,
        rewritten,
        cached: r.cached,
        batches: r.batches,
        failedBatches: r.failedBatches,
        keyInfoChanged: r.keyInfoChanged,
        ms: Date.now() - t0,
      };
      logger.log(
        `[tripcard] 行程卡 ${orderId} 方言改写完成：${rewritten}/${texts.length} 条` +
          `（缓存 ${r.cached}，失败批次 ${r.failedBatches}），${result.dialect.ms}ms`,
      );
    }

    // 第 2 步：语音预合成
    const card = cardOf(store.get(), orderId)!;
    if (!card.compiled.audioDone) {
      const t0 = Date.now();
      const voice = speechDialectOf(dialect);
      const { texts, missing } = audioTargets(card);
      const total = texts.length;
      let ready = total - missing.length;
      let failed = 0;
      let synthesized = 0;
      let cachedCount = 0;
      const flushEvery = Math.max(1, options.flushEvery ?? AUDIO_FLUSH_EVERY);
      const flushMs = options.flushMs ?? AUDIO_FLUSH_MS;
      const pending = new Map<string, string>();
      let pendingCount = 0;
      let timer: NodeJS.Timeout | undefined;

      const flush = (final: boolean): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (!alive() || (!final && pendingCount === 0)) return;
        const urls = new Map(pending);
        pending.clear();
        pendingCount = 0;
        store.update((d) => {
          const c = d.tripCard!;
          for (const e of spokenEntries(c)) {
            const url = urls.get(e.dialect);
            if (url && e.audioUrl !== url) e.set({ audioUrl: url });
          }
          Object.assign(c.compiled, { audioTotal: total, audioReady: ready, audioFailed: failed, ...(final ? { audioDone: true } : {}) });
        });
      };

      await mapWithLimit(missing, options.audioConcurrency ?? AUDIO_CONCURRENCY, async (text) => {
        if (controller.signal.aborted) return;
        try {
          const r = await ctx.speech.synthesize(text, voice);
          synthesized += 1;
          if (!r.handledByBrowser) {
            pending.set(text, r.url);
            ready += 1;
            if (r.cached) cachedCount += 1;
          }
        } catch (err) {
          failed += 1;
          logger.warn(`[tripcard] 预合成失败（${preview(text)}）：${errorText(err)}`);
        }
        if (controller.signal.aborted) return;
        pendingCount += 1;
        if (pendingCount >= flushEvery) flush(false);
        else if (!timer) {
          timer = setTimeout(() => flush(false), flushMs);
          timer.unref?.();
        }
      });
      if (timer) clearTimeout(timer);
      if (!alive()) return cancelled();
      flush(true);
      result.audio = { skipped: false, total, ready, synthesized, cached: cachedCount, failed, ms: Date.now() - t0 };
      logger.log(
        `[tripcard] 行程卡 ${orderId} 语音预合成完成：${ready}/${total} 条（本次合成 ${synthesized}，命中缓存 ${cachedCount}，失败 ${failed}），` +
          `${result.audio.ms}ms`,
      );
    }
    return result;
  } finally {
    unsubscribe();
  }
}
