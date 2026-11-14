// 工具参数的解析：模型给出的 arguments 是 JSON 字符串（也接受已解析的对象），用 zod 校验，
// 出错时给出中文说明，可以直接作为工具结果交还模型。
import { z } from 'zod';

const zhCN = z.locales.zhCN();

export type ParsedArgs<T> = { ok: true; value: T } | { ok: false; error: string };

function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out === '' ? String(seg) : `.${String(seg)}`;
  }
  return out;
}

/** 把 zod 的校验问题换成“字段：说明”，最多列出 8 条 */
export function describeIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  const lines = issues.slice(0, 8).map((i) => `${formatPath(i.path) || '参数'}：${i.message}`);
  if (issues.length > 8) lines.push(`……另有 ${issues.length - 8} 处`);
  return lines.join('；');
}

/** 解析工具参数：JSON 字符串或对象 → 校验后的值 */
export function parseToolArgs<S extends z.ZodType>(schema: S, raw: unknown): ParsedArgs<z.output<S>> {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') value = {};
    else {
      try {
        value = JSON.parse(text);
      } catch {
        return { ok: false, error: '参数不是合法的 JSON' };
      }
    }
  }
  if (value === undefined || value === null) value = {};
  const parsed = schema.safeParse(value, { error: zhCN.localeError });
  if (!parsed.success) return { ok: false, error: `参数不对：${describeIssues(parsed.error.issues)}` };
  return { ok: true, value: parsed.data };
}

/** 可空参数：缺省或 null 都视为 null */
export const nullable = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === undefined ? null : v), schema.nullable());

/** 可选参数：null、缺省或空字符串都视为未填（undefined） */
export const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === null || v === undefined || (typeof v === 'string' && v.trim() === '') ? undefined : v), schema.optional());
