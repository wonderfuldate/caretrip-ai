// 演示控制条的纯逻辑（不依赖 DOM，便于测试）：时间格式化、倍速、陪行步骤和事件按钮、模型选项、调用记录。
// 接口返回结构见 server/routes/demo.ts（/api/demo/*）和 server/routes/core.ts（/api/models*）。
import { fromEpochMs, isValidIso, toEpochMs, weekdayName } from '../../../shared/time';
import type { DemoState, LegGuide, PhotoAskResponse, TimelineEntry, TripCard } from '../../../shared/types';

// ---------------------------------------------------------------------------
// 接口返回结构（与服务端保持一致）
// ---------------------------------------------------------------------------

export interface PresetItem {
  key: string;
  /** 中文名，如 去程前一天晚上 */
  label: string;
  at: string;
}

/** GET /api/demo/presets、POST /api/demo/clock 的返回 */
export interface ClockInfoResponse {
  ok: true;
  version: number;
  clock: { baseDemo: string; baseReal: number; speed: number };
  demoNow: string;
  serverNow: number;
  presets: PresetItem[];
  /** 仅跳转：向后跳转越过而被跳过的提醒编号 */
  skipped?: string[];
}

/** POST /api/demo/event 的返回 */
export interface EventResponse {
  ok: true;
  version: number;
  entry: TimelineEntry;
  advanced: boolean;
  legIndex?: number;
}

/** POST /api/demo/reset 的返回 */
export interface ResetResponse extends Omit<ClockInfoResponse, 'skipped'> {
  removedMedia: number;
}

export const FEATURE_KEYS = ['planner', 'dialect', 'elderQa', 'helpCard', 'vision', 'asr', 'tts', 'image'] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

export const FEATURE_LABELS: Record<FeatureKey, string> = {
  planner: '行程规划',
  dialect: '方言改写',
  elderQa: '长辈问答',
  helpCard: '求助卡与翻译',
  vision: '拍照问路',
  asr: '语音识别',
  tts: '语音合成',
  image: '图像生成',
};

export const ASR_PROVIDERS = ['sensevoice', 'browser', 'custom-http'] as const;
export const TTS_PROVIDERS = ['edge', 'browser', 'custom-http'] as const;

export const PROVIDER_LABELS: Record<string, string> = {
  sensevoice: '本地 SenseVoice',
  edge: '微软在线语音',
  browser: '浏览器自带',
  'custom-http': '自定义 HTTP',
};

export type ModelSource = 'override' | 'config' | 'default';

/** /api/models 的 features 中的一项（server/ai/resolve.ts 的 ResolvedModel） */
export interface FeatureModel {
  feature: string;
  kind: 'text' | 'image' | 'asr' | 'tts';
  /** 文本和图像功能的模型；asr 时为本地识别模型名 */
  model?: string;
  /** asr、tts 的提供方 */
  provider?: string;
  api?: string;
  source: ModelSource;
  /** 是否在中转站的可用模型列表中；列表未知或不走中转站时没有 */
  available?: boolean;
}

/** 模型调用和语音调用合并后的记录（server/app.ts 的 CallLogEntry） */
export interface CallEntry {
  id: string;
  kind: 'model' | 'speech';
  /** 调用开始时间（真实时间 ISO） */
  at: string;
  feature: string;
  /** 模型；语音合成时为声音 */
  model: string;
  /** 仅语音 */
  provider?: string;
  /** 仅模型：responses、chat、images */
  api?: string;
  ms: number;
  ok: boolean;
  error?: string;
  stream?: boolean;
  fallback?: boolean;
}

export interface ModelsResponse {
  ok: true;
  available: { models: string[] | null; fetchedAt: string | null; error: string | null };
  features: FeatureModel[];
  overrides: Record<string, string>;
  speech?: {
    asr: { provider: string; model?: string; modelReady?: boolean };
    tts: { provider: string; voices: Record<string, string>; rate: string };
  };
  calls: CallEntry[];
}

/** POST /api/models/override 的返回 */
export interface OverrideResponse {
  ok: true;
  feature: string;
  override: string | null;
  resolved: FeatureModel;
}

// ---------------------------------------------------------------------------
// 时钟
// ---------------------------------------------------------------------------

/** 演示时间的完整写法，如 2026-10-26 周一 20:00:15 */
export function formatDemoClock(iso: string): string {
  if (!isValidIso(iso)) return iso;
  const bj = fromEpochMs(toEpochMs(iso));
  const date = bj.slice(0, 10);
  return `${date} ${weekdayName(date)} ${bj.slice(11, 19)}`;
}

/** 预设时间点的简短写法，如 10-27 周二 19:00 */
export function formatPresetTime(iso: string): string {
  if (!isValidIso(iso)) return iso;
  const bj = fromEpochMs(toEpochMs(iso));
  const date = bj.slice(0, 10);
  return `${date.slice(5)} ${weekdayName(date)} ${bj.slice(11, 16)}`;
}

/** 预设时间点是否已经过去（早于当前演示时间 1 分钟以上） */
export function isPresetPast(at: string, nowIso: string): boolean {
  if (!isValidIso(at) || !isValidIso(nowIso)) return false;
  return toEpochMs(at) < toEpochMs(nowIso) - 60_000;
}

export const SPEED_OPTIONS: readonly { speed: number; label: string }[] = [
  { speed: 0, label: '暂停' },
  { speed: 1, label: '1×' },
  { speed: 60, label: '60×' },
  { speed: 600, label: '600×' },
];

/** 当前倍速的写法：0 为已暂停，其余如 60× */
export function speedLabel(speed: number | undefined): string {
  if (speed === undefined || !Number.isFinite(speed)) return '—';
  if (speed === 0) return '已暂停';
  return `${Number.isInteger(speed) ? speed : Number(speed.toFixed(2))}×`;
}

/** 预设时间点依赖的状态：变化时重新获取 /api/demo/presets */
export function presetsKey(state: Pick<DemoState, 'tripCard' | 'plan' | 'request'> | undefined): string {
  const card = state?.tripCard;
  if (!card) return 'none';
  return [card.orderId, card.reminders.length, state?.plan?.leaveAt ?? '', state?.request?.returnDate ?? ''].join('|');
}

// ---------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------

/** 没有行程卡时事件按钮不可用的原因 */
export function eventsBlockedReason(state: Pick<DemoState, 'tripCard'> | undefined): string | undefined {
  if (!state) return '正在读取状态…';
  if (!state.tripCard) return '支付后可用（还没有行程卡）';
  if (state.tripCard.legs.length === 0) return '行程卡没有大交通，陪行步骤不可用';
  return undefined;
}

/** 默认的行程段：第一段还没走完的；都走完了取最后一段；没有时为 -1（与 server/demo/events.ts 一致） */
export function defaultLegIndex(legs: readonly Pick<LegGuide, 'current' | 'steps'>[]): number {
  if (legs.length === 0) return -1;
  const i = legs.findIndex((l) => l.current < l.steps.length);
  return i >= 0 ? i : legs.length - 1;
}

/** 选中的行程段：用户选过且仍有效时用它，否则用默认段 */
export function resolveLegIndex(legs: readonly Pick<LegGuide, 'current' | 'steps'>[], chosen: number | null): number {
  if (chosen !== null && Number.isInteger(chosen) && chosen >= 0 && chosen < legs.length) return chosen;
  return defaultLegIndex(legs);
}

/** 行程段的名称，如 去程 G66 广州南站→北京西站 */
export function legLabel(leg: Pick<LegGuide, 'direction' | 'productId' | 'fromName' | 'toName'>): string {
  const dir = leg.direction === 'outbound' ? '去程' : '返程';
  return `${dir} ${leg.productId} ${leg.fromName}→${leg.toName}`;
}

/** 当前进度，如 第 2/6 步「进站」、本段已完成 */
export function legProgressText(leg: Pick<LegGuide, 'current' | 'steps'>): string {
  const total = leg.steps.length;
  if (leg.current >= total) return '本段已完成';
  return `第 ${leg.current + 1}/${total} 步「${leg.steps[leg.current]?.title ?? ''}」`;
}

export type StepStatus = 'done' | 'current' | 'todo';

export interface StepButton {
  /** 发给 location 事件的 step */
  step: number;
  label: string;
  status: StepStatus;
}

/** 陪行步骤按钮：每一步一个，最后是“本段完成” */
export function stepButtons(leg: Pick<LegGuide, 'current' | 'steps'>): StepButton[] {
  const total = leg.steps.length;
  const statusOf = (i: number): StepStatus => (i < leg.current ? 'done' : i === leg.current ? 'current' : 'todo');
  const out: StepButton[] = leg.steps.map((s, i) => ({ step: i, label: `${i + 1} ${s.title}`, status: statusOf(i) }));
  out.push({ step: total, label: '本段完成', status: leg.current >= total ? 'current' : 'todo' });
  return out;
}

/** “下一步”要发的 step；本段已完成时为 undefined */
export function nextStepOf(leg: Pick<LegGuide, 'current' | 'steps'>): number | undefined {
  const total = leg.steps.length;
  if (leg.current >= total) return undefined;
  return Math.min(Math.max(0, leg.current) + 1, total);
}

export interface AttractionOption {
  id: string;
  label: string;
}

/** 行程卡里的景点（按日期先后，同一景点只列一次），如 10-28 故宫博物院 */
export function attractionOptions(card: Pick<TripCard, 'days'> | undefined): AttractionOption[] {
  if (!card) return [];
  const seen = new Set<string>();
  const out: AttractionOption[] = [];
  for (const day of card.days) {
    for (const slot of day.slots) {
      const id = slot.attractionId;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: `${day.date.slice(5)} ${slot.attractionName ?? slot.text}` });
    }
  }
  return out;
}

export const DEFAULT_DELAY_MIN = 20;
export const MAX_DELAY_MIN = 24 * 60;

/** 解析晚点分钟数输入框：1～1440 的整数 */
export function parseDelayMinutes(raw: string): { ok: true; minutes: number } | { ok: false; error: string } {
  const s = raw.trim();
  if (s === '') return { ok: false, error: '请填写晚点分钟数' };
  if (!/^\d+$/.test(s)) return { ok: false, error: '晚点分钟数应为整数' };
  const n = Number(s);
  if (n < 1) return { ok: false, error: '晚点分钟数至少为 1' };
  if (n > MAX_DELAY_MIN) return { ok: false, error: `晚点分钟数不能超过 ${MAX_DELAY_MIN}` };
  return { ok: true, minutes: n };
}

// ---------------------------------------------------------------------------
// 模型
// ---------------------------------------------------------------------------

export function featureLabel(feature: string): string {
  return (FEATURE_LABELS as Record<string, string>)[feature] ?? feature;
}

export function sourceLabel(source: ModelSource): string {
  return source === 'override' ? '临时' : source === 'config' ? '配置' : '默认';
}

/** 功能当前的模型（文本、图像）或提供方（asr、tts） */
export function currentModelOf(f: FeatureModel): string {
  if (f.kind === 'asr' || f.kind === 'tts') return f.provider ?? '';
  return f.model ?? '';
}

export interface ModelOption {
  value: string;
  label: string;
  /** 不在可用模型列表中 */
  unavailable?: boolean;
}

/**
 * 某个功能可选的模型：asr、tts 为提供方；文本和图像功能为中转站的可用模型，
 * 当前模型不在列表中时放在最前并标明。可用模型列表获取失败（null）时只有当前模型。
 */
export function modelOptions(f: FeatureModel, available: readonly string[] | null): ModelOption[] {
  if (f.kind === 'asr' || f.kind === 'tts') {
    const providers: readonly string[] = f.kind === 'asr' ? ASR_PROVIDERS : TTS_PROVIDERS;
    const current = currentModelOf(f);
    const list = current && !providers.includes(current) ? [current, ...providers] : providers;
    return list.map((p) => ({ value: p, label: PROVIDER_LABELS[p] ? `${PROVIDER_LABELS[p]}（${p}）` : p }));
  }
  const current = currentModelOf(f);
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  if (current && (!available || !available.includes(current))) {
    out.push({ value: current, label: available ? `${current}（不在可用列表）` : current, ...(available ? { unavailable: true } : {}) });
    seen.add(current);
  }
  for (const m of available ?? []) {
    if (seen.has(m)) continue;
    seen.add(m);
    out.push({ value: m, label: m });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 调用记录
// ---------------------------------------------------------------------------

/** 耗时写法：不到 1 秒为 850ms，否则为 5.2s */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 错误摘要：压成一行，超过 max 个字符时截断 */
export function summarizeError(error: string | undefined, max = 60): string | undefined {
  if (!error) return undefined;
  const one = error.replace(/\s+/g, ' ').trim();
  if (one === '') return undefined;
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** 真实时间 ISO → 北京时间 HH:mm:ss */
export function formatCallTime(at: string): string {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return '';
  return fromEpochMs(ms).slice(11, 19);
}

export interface CallRow {
  id: string;
  kindLabel: '模型' | '语音';
  time: string;
  featureLabel: string;
  /** 模型，或 提供方 · 模型（语音） */
  model: string;
  ms: string;
  ok: boolean;
  error?: string;
  errorFull?: string;
}

export const CALL_ROWS_LIMIT = 15;

/** 调用记录的展示行（接口已按时间倒序），最多 limit 条 */
export function callRows(calls: readonly CallEntry[], limit = CALL_ROWS_LIMIT): CallRow[] {
  return calls.slice(0, Math.max(0, limit)).map((c) => {
    const model =
      c.kind === 'speech'
        ? [c.provider, c.model].filter((s) => s && s.trim() !== '').join(' · ')
        : `${c.model}${c.fallback ? '（改非流式）' : ''}`;
    const error = c.ok ? undefined : summarizeError(c.error) ?? '失败';
    return {
      id: c.id,
      kindLabel: c.kind === 'speech' ? '语音' : '模型',
      time: formatCallTime(c.at),
      featureLabel: featureLabel(c.feature),
      model,
      ms: formatMs(c.ms),
      ok: c.ok,
      ...(error ? { error } : {}),
      ...(!c.ok && c.error ? { errorFull: c.error } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// 快捷键
// ---------------------------------------------------------------------------

export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

/** 焦点是否在输入框里（此时 ` 当作普通输入，不切换控制条） */
export function isTypingElement(el: { tagName?: string; isContentEditable?: boolean } | null | undefined): boolean {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/** 切换控制条的快捷键：`（不在输入框里时）或 Ctrl+Shift+D */
export function isToggleShortcut(e: KeyLike, typing: boolean): boolean {
  if (e.isComposing) return false;
  if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === 'D' || e.key === 'd' || e.code === 'KeyD')) {
    return true;
  }
  if (typing || e.ctrlKey || e.altKey || e.metaKey) return false;
  return e.key === '`' || e.key === '·' || (e.code === 'Backquote' && !e.shiftKey);
}

// ---------------------------------------------------------------------------
// 拍照问路（预置照片，任务 13.1；需求 22.2）
// ---------------------------------------------------------------------------

/** 没有行程卡时预置照片不可用的原因 */
export function photoBlockedReason(state: Pick<DemoState, 'tripCard'> | undefined): string | undefined {
  if (!state) return '正在读取状态…';
  if (!state.tripCard) return '支付后可用（还没有行程卡）';
  return undefined;
}

/** 提示条上的结果：认出的牌子、给长辈的方向（普通话）和耗时；看不清楚时用提示色 */
export function photoResultToast(r: Pick<PhotoAskResponse, 'matched' | 'signText' | 'mandarin' | 'ms'>): { text: string; kind: 'ok' | 'info' } {
  const sign = r.signText ? `认出“${r.signText}”，` : '';
  const sec = (r.ms / 1000).toFixed(1);
  return r.matched
    ? { text: `拍照问路：${sign}${r.mandarin}（${sec} 秒）`, kind: 'ok' }
    : { text: `拍照问路：${sign}看不清楚，已引导长辈用求助卡（${sec} 秒）`, kind: 'info' };
}
