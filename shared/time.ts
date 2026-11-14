// 演示时间工具（前后端共用）。
// 演示中的时间一律是北京时间（UTC+8，无夏令时），所有函数都是纯函数，不依赖运行环境的时区：
// - 日期：'YYYY-MM-DD'
// - 时刻：'HH:mm'（00:00～23:59）
// - 时间点：带 +08:00 偏移的 ISO 字符串，如 2026-10-28T09:05:00+08:00
// 解析时间点时必须带偏移（Z 或 ±HH:mm），否则 Date.parse 会按运行环境的本地时区解释，结果不确定。

/** 'YYYY-MM-DD' */
export type DateStr = string;
/** 'HH:mm' */
export type TimeStr = string;
/** 带时区偏移的 ISO 字符串，本模块输出的一律是 +08:00 */
export type IsoStr = string;

export const BEIJING_OFFSET = '+08:00';
const OFFSET_MS = 8 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MINUTES_PER_DAY = 24 * 60;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;

const pad2 = (n: number) => String(n).padStart(2, '0');
const pad4 = (n: number) => String(n).padStart(4, '0');

/** 是否为合法的 'YYYY-MM-DD'（会检查月份天数，如 2026-02-30 不合法） */
export function isValidDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** 是否为合法的 'HH:mm'（00:00～23:59） */
export function isValidTime(s: string): boolean {
  return TIME_RE.test(s);
}

/** 是否为带偏移的合法 ISO 时间点 */
export function isValidIso(s: string): boolean {
  return ISO_RE.test(s) && !Number.isNaN(Date.parse(s));
}

function dateParts(date: DateStr): [number, number, number] {
  if (!isValidDate(date)) throw new RangeError(`日期格式不正确：${date}（应为 YYYY-MM-DD）`);
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return [y, m, d];
}

/** 把日期换成 UTC 零点的毫秒数，只用于日期之间的计算 */
function dateToUtcMs(date: DateStr): number {
  const [y, m, d] = dateParts(date);
  return Date.UTC(y, m - 1, d);
}

function utcMsToDate(ms: number): DateStr {
  const t = new Date(ms);
  return `${pad4(t.getUTCFullYear())}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}

/** 'HH:mm' → 当天零点起的分钟数 */
export function toMinutes(time: TimeStr): number {
  const m = TIME_RE.exec(time);
  if (!m) throw new RangeError(`时刻格式不正确：${time}（应为 HH:mm）`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 分钟数 → 'HH:mm'，超过一天或为负数时按 24 小时取模 */
export function fromMinutes(minutes: number): TimeStr {
  const m = ((Math.floor(minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/** 日期加减天数，可跨月跨年 */
export function addDays(date: DateStr, n: number): DateStr {
  return utcMsToDate(dateToUtcMs(date) + Math.trunc(n) * DAY_MS);
}

/** 两个日期相差的天数：a − b */
export function diffDays(a: DateStr, b: DateStr): number {
  return Math.round((dateToUtcMs(a) - dateToUtcMs(b)) / DAY_MS);
}

/** 星期几：1=周一 … 7=周日 */
export function weekdayOf(date: DateStr): number {
  const w = new Date(dateToUtcMs(date)).getUTCDay();
  return w === 0 ? 7 : w;
}

/** 星期几的中文名，如 周三 */
export function weekdayName(date: DateStr): string {
  return WEEKDAY_NAMES[weekdayOf(date) - 1]!;
}

/** 日期所在月份 1～12 */
export function monthOf(date: DateStr): number {
  return dateParts(date)[1];
}

/** 日期 + 时刻（+ 跨天数）→ 北京时间 ISO，如 toIso('2026-10-28', '09:05') = '2026-10-28T09:05:00+08:00' */
export function toIso(date: DateStr, time: TimeStr, dayOffset = 0): IsoStr {
  toMinutes(time); // 校验格式
  return `${addDays(date, dayOffset)}T${time}:00${BEIJING_OFFSET}`;
}

/** ISO（必须带偏移）→ 毫秒时间戳 */
export function toEpochMs(iso: IsoStr): number {
  if (!ISO_RE.test(iso)) throw new RangeError(`时间格式不正确：${iso}（应为带 +08:00 偏移的 ISO 字符串）`);
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new RangeError(`时间不合法：${iso}`);
  return ms;
}

/** 毫秒时间戳 → 北京时间 ISO，精确到秒（毫秒部分舍去） */
export function fromEpochMs(ms: number): IsoStr {
  if (!Number.isFinite(ms)) throw new RangeError(`时间戳不合法：${ms}`);
  const t = new Date(Math.floor(ms / 1000) * 1000 + OFFSET_MS);
  return (
    `${pad4(t.getUTCFullYear())}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}` +
    `T${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}:${pad2(t.getUTCSeconds())}${BEIJING_OFFSET}`
  );
}

/** 把任意偏移的 ISO 统一成北京时间 ISO */
export function normalizeIso(iso: IsoStr): IsoStr {
  return fromEpochMs(toEpochMs(iso));
}

/** 时间点加减分钟数，结果为北京时间 ISO */
export function addMinutes(iso: IsoStr, n: number): IsoStr {
  return fromEpochMs(toEpochMs(iso) + n * MINUTE_MS);
}

/** 两个时间点相差的分钟数：a − b（整分钟的输入得到整数） */
export function diffMinutes(a: IsoStr, b: IsoStr): number {
  return (toEpochMs(a) - toEpochMs(b)) / MINUTE_MS;
}

/** 时间点在北京时间下的日期 */
export function dateOf(iso: IsoStr): DateStr {
  return fromEpochMs(toEpochMs(iso)).slice(0, 10);
}

/** 时间点在北京时间下的时刻 'HH:mm' */
export function timeOf(iso: IsoStr): TimeStr {
  return fromEpochMs(toEpochMs(iso)).slice(11, 16);
}

/** 比较两个时间点：a 早于 b 返回负数，相同返回 0，晚于返回正数 */
export function compareIso(a: IsoStr, b: IsoStr): number {
  return toEpochMs(a) - toEpochMs(b);
}

/** 时长的中文写法，如 458 → '7小时38分'，60 → '1小时'，45 → '45分钟' */
export function formatDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m}分钟`;
  return m === 0 ? `${h}小时` : `${h}小时${m}分`;
}
