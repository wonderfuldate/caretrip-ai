// 长辈端整屏提醒层的挑选规则（任务 10.5；需求 13.3、14.6、15.1、15.5、17.3、18.7、26.11）：纯函数，不依赖 DOM 和 React。
// 一次只显示一条，点“知道了”后显示下一条。优先级：
//   1. 晚点安抚或推后接站（tripCard.delayNotice）：这段大交通还没与接站人会合、本程也没结束时；
//   2. 快到站或快落地（kind 为 arriving 的提醒，status 为 shown）；
//   3. 其他已展示、还没确认的提醒（status 为 shown），按 triggerAt 先后；
//   4. 本程结束（tripCard.endNotice）：等方言改写好（ready）再显示，等太久（endWaitOver）就先显示普通话原文。
// 没有行程卡、还没送出或还没打开时不显示。本机已处理的（done）跳过：提醒点了“知道了”后服务端状态稍后才变，
// 晚点和本程结束没有服务端确认接口，已读记在 localStorage。
// 本机记录的键带上行程卡（cardKeyOf），一键重置后重新送出的卡提醒编号相同也不会混。
import { compareIso } from '../../../../shared/time';
import { sentences } from '../../../../shared/text';
import type { Reminder, TripCard } from '../../../../shared/types';
import { ApiError } from '../../common/api';
import type { SpeechItem } from '../../common/audio';
import { cardKeyOf, childTitleOf, speechLangOf, type ElderSource } from '../view';

export type AlertSource = 'delay' | 'reminder' | 'end';
/** bell 提醒；clock 晚点；check 本程结束 */
export type AlertIcon = 'bell' | 'clock' | 'check';

export interface ElderAlert {
  /** 本机记录用的键：行程卡 + 来源 + 编号 */
  key: string;
  source: AlertSource;
  /** 提醒、晚点提示或本程结束提示的编号（提醒点“知道了”时提交） */
  id: string;
  icon: AlertIcon;
  /** 顶部的类型文字，如 快到站了 */
  title: string;
  /** 大字（方言；晚点提示方言还没改写好时为普通话原文），按句分行 */
  lines: string[];
  speech: SpeechItem;
}

export interface AlertLocal {
  /** 本机已处理的键（ElderAlert.key） */
  done?: ReadonlySet<string>;
  /** 本程结束提示等方言改写已超时的键：先显示普通话原文 */
  endWaitOver?: ReadonlySet<string>;
}

/** 本程结束提示最多等方言改写这么久（毫秒），之后先显示普通话原文 */
export const END_READY_WAIT_MS = 8000;

export const REMINDER_TITLES: Readonly<Record<string, string>> = {
  eve: '明天出发',
  leave: '准备出门',
  dayLeave: '准备出门',
  medicine: '该吃药了',
  stretch: '起来活动一下',
  arriving: '快到站了',
  meal: '该吃饭了',
  nap: '歇一歇',
  backHotel: '该回酒店了',
};

export const alertSpeechKey = (key: string): string => `elder-alert:${key}`;

function alertKey(card: TripCard, source: AlertSource, id: string): string {
  return `${cardKeyOf(card)}|${source}:${id}`;
}

function linesOf(text: string): string[] {
  const list = sentences(text.trim());
  return list.length > 0 ? list : [text.trim()];
}

/** ready 时用方言和语音；还没改写好时显示并朗读普通话原文 */
function spoken(
  state: ElderSource,
  t: { mandarin: string; dialect?: string; audioUrl?: string },
  ready: boolean,
  key: string,
): Pick<ElderAlert, 'lines' | 'speech'> {
  const dialect = ready ? t.dialect?.trim() : undefined;
  const text = dialect || t.mandarin.trim();
  const speech: SpeechItem = {
    ...(ready && t.audioUrl ? { url: t.audioUrl } : {}),
    text,
    lang: dialect ? speechLangOf(state) : 'cmn',
    key: alertSpeechKey(key),
  };
  return { lines: linesOf(text), speech };
}

function delayAlert(state: ElderSource, card: TripCard): ElderAlert | undefined {
  const n = card.delayNotice;
  if (!n) return undefined;
  const leg = card.legs.find((l) => l.legId === n.legId);
  // 已与接站人会合或本程已结束：晚点的话不再有用
  if (!leg || leg.delayMin <= 0 || leg.metAt || leg.endedAt) return undefined;
  const key = alertKey(card, 'delay', n.id);
  const title = n.kind === 'pickup' ? '接站时间改了' : leg.mode === 'flight' ? '航班延误了' : '列车晚点了';
  return { key, source: 'delay', id: n.id, icon: 'clock', title, ...spoken(state, n, n.ready, key) };
}

function reminderTitle(card: TripCard, r: Reminder): string {
  if (r.kind === 'arriving') {
    const leg = card.legs.find((l) => r.id.startsWith(`rem-arriving-${l.legId}`));
    return leg?.mode === 'flight' ? '快落地了' : '快到站了';
  }
  return REMINDER_TITLES[r.kind] ?? '提醒';
}

function reminderAlert(state: ElderSource, card: TripCard, r: Reminder): ElderAlert {
  const key = alertKey(card, 'reminder', r.id);
  return { key, source: 'reminder', id: r.id, icon: 'bell', title: reminderTitle(card, r), ...spoken(state, r, true, key) };
}

function endAlert(state: ElderSource, card: TripCard, waitOver: ReadonlySet<string>): ElderAlert | undefined {
  const n = card.endNotice;
  if (!n) return undefined;
  const key = alertKey(card, 'end', n.id);
  if (!n.ready && !waitOver.has(key)) return undefined;
  return { key, source: 'end', id: n.id, icon: 'check', title: `已经告诉${childTitleOf(state)}了`, ...spoken(state, n, n.ready, key) };
}

/** 此刻要显示的整屏提示，按优先级排好；第一条就是现在显示的那条 */
export function alertsOf(state: ElderSource | undefined, local: AlertLocal = {}): ElderAlert[] {
  const card = state?.tripCard;
  if (!state || !card || !card.delivered || !card.opened) return [];
  const done = local.done ?? new Set<string>();

  const shown = card.reminders
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.status === 'shown')
    .sort((a, b) => compareIso(a.r.triggerAt, b.r.triggerAt) || a.i - b.i)
    .map(({ r }) => r);
  const arriving = shown.filter((r) => r.kind === 'arriving');
  const others = shown.filter((r) => r.kind !== 'arriving');

  const list = [
    delayAlert(state, card),
    ...arriving.map((r) => reminderAlert(state, card, r)),
    ...others.map((r) => reminderAlert(state, card, r)),
    endAlert(state, card, local.endWaitOver ?? new Set()),
  ];
  return list.filter((a): a is ElderAlert => a !== undefined && !done.has(a.key));
}

/** 此刻显示的那一条；没有时为 undefined */
export function pickAlert(state: ElderSource | undefined, local: AlertLocal = {}): ElderAlert | undefined {
  return alertsOf(state, local)[0];
}

/** 正在等方言改写的本程结束提示的键（界面据此计时，超时后加入 endWaitOver）；没有时为 undefined */
export function pendingEndKey(state: ElderSource | undefined, local: AlertLocal = {}): string | undefined {
  const card = state?.tripCard;
  const n = card?.endNotice;
  if (!card || !n || n.ready || !card.delivered || !card.opened) return undefined;
  const key = alertKey(card, 'end', n.id);
  if (local.done?.has(key) || local.endWaitOver?.has(key)) return undefined;
  return key;
}

// ---------------------------------------------------------------------------
// 大字中的关键信息：时间（18:20）、车次或航班号（G81、CA1501）、分钟数（20 分钟）加大加粗
// ---------------------------------------------------------------------------

const KEY_PATTERN = /\d{1,2}[:：]\d{2}|[A-Z]{1,2}\d{1,4}|\d+\s*分钟/g;

export interface TextPart {
  text: string;
  key: boolean;
}

export function keyParts(line: string): TextPart[] {
  const out: TextPart[] = [];
  let last = 0;
  for (const m of line.matchAll(KEY_PATTERN)) {
    const i = m.index ?? 0;
    if (i > last) out.push({ text: line.slice(last, i), key: false });
    out.push({ text: m[0], key: true });
    last = i + m[0].length;
  }
  if (last < line.length) out.push({ text: line.slice(last), key: false });
  return out;
}

// ---------------------------------------------------------------------------
// 点“知道了”
// ---------------------------------------------------------------------------

/**
 * 提醒的确认请求失败时，是否也当作已处理：409（已跳过、还没到时间）和 404（提醒已不存在，如一键重置）再点也没用，
 * 直接关掉；网络错误、超时和服务端出错时保留卡片，请长辈再点一次。
 */
export function ackSettled(err: unknown): boolean {
  return err instanceof ApiError && err.kind === 'http' && (err.status === 409 || err.status === 404);
}

/** 已读的晚点和本程结束提示（ElderAlert.key）记在 localStorage */
export const READ_STORAGE_KEY = 'xiaoxing.elder.alertsRead';
/** 最多记这么多条（只保留最近的） */
export const READ_MAX = 100;

export interface ReadStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadReadKeys(storage: ReadStorage | undefined): string[] {
  try {
    const raw = storage?.getItem(READ_STORAGE_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

/** 加入一条已读并写回，返回新的列表 */
export function saveReadKey(storage: ReadStorage | undefined, key: string): string[] {
  const list = [...loadReadKeys(storage).filter((k) => k !== key), key].slice(-READ_MAX);
  try {
    storage?.setItem(READ_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // 存不了时只在本页记住
  }
  return list;
}
