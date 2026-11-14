// 给长辈看和听的中文短句的拼写工具（前后端共用的纯函数）。
// 演示数据的写法：汉字与数字、字母之间空一格（如“坐 G66 次”“3 楼”），汉字与汉字、标点之间不空格。
import { weekdayName, type DateStr } from './time';

/** 汉字和中文标点（含全角括号、中文引号） */
const CJK = '\\u3000-\\u303f\\u4e00-\\u9fff\\uff00-\\uffef“”‘’';
const CJK_RE = new RegExp(`[${CJK}]`);
const ALNUM_RE = /[A-Za-z0-9]/;
const IDEOGRAPH_RE = /[\u4e00-\u9fff]/;
const CJK_GAP_RE = new RegExp(`([${CJK}])\\s+(?=[${CJK}])`, 'g');

/** 两段文字拼接处要不要空一格：汉字紧挨数字或字母时空一格 */
function needsSpace(before: string, after: string): boolean {
  if (before === '' || after === '') return false;
  const a = before.at(-1)!;
  const b = after[0]!;
  return (IDEOGRAPH_RE.test(a) && ALNUM_RE.test(b)) || (ALNUM_RE.test(a) && IDEOGRAPH_RE.test(b));
}

/**
 * 拼句子的模板标签：插入的值与前后的汉字之间自动空一格（汉字紧挨数字或字母时），如
 * zh`${'08:10'}出门，坐${'G66'}去${'北京'}` → '08:10 出门，坐 G66 去北京'。
 * 值为 undefined 或 null 时按空字符串处理。
 */
export function zh(strings: TemplateStringsArray, ...values: unknown[]): string {
  let out = strings[0] ?? '';
  values.forEach((v, i) => {
    const value = v === undefined || v === null ? '' : String(v);
    if (needsSpace(out, value)) out += ' ';
    out += value;
    const next = strings[i + 1] ?? '';
    if (needsSpace(out, next)) out += ' ';
    out += next;
  });
  return out;
}

/** 整理拼好的文字：去掉汉字、中文标点之间多余的空格，合并重复的“航站楼”，去首尾空白 */
export function tidyText(text: string): string {
  return text
    .replace(CJK_GAP_RE, '$1')
    .replace(/航站楼\s*航站楼/g, '航站楼')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** 按句号、问号、感叹号分句，每句保留结尾的标点 */
export function sentences(text: string): string[] {
  return (text.match(/[^。！？]+[。！？]?/g) ?? []).map((s) => s.trim()).filter((s) => s !== '');
}

/** 去掉句末的句号（大字显示时用） */
export function stripPeriod(text: string): string {
  return text.replace(/[。]+$/, '');
}

/** 补上句末的句号（已有句号、问号、感叹号时不加） */
export function withPeriod(text: string): string {
  const t = text.trim();
  if (t === '') return t;
  return /[。！？]$/.test(t) ? t : `${t}。`;
}

/** 把若干短句连成一段，每句补上句号，空的跳过 */
export function joinSentences(parts: readonly (string | undefined | null | false)[]): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    .map((p) => withPeriod(p))
    .join('');
}

/** 是否含有汉字 */
export function hasCjk(text: string): boolean {
  return CJK_RE.test(text);
}

/** 10月28日 */
export function monthDayText(date: DateStr): string {
  const [, m, d] = date.split('-');
  return `${Number(m)}月${Number(d)}日`;
}

/** 10月28日周三（句子中使用） */
export function dateText(date: DateStr): string {
  return `${monthDayText(date)}${weekdayName(date)}`;
}

/** 10月28日 周三（标题中使用） */
export function dateLabel(date: DateStr): string {
  return `${monthDayText(date)} ${weekdayName(date)}`;
}
