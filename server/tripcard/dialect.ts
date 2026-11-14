// 方言改写与单句播报（design.md 组件 8 的“方言化与预合成”；任务 5.3）。
// - rewriteToDialect：把普通话文字批量改写成长辈的方言。目前只有粤语（yue）走模型改写，其他方言原样返回。
//   每批约 20 条，用 dialect 功能（gpt-6.1-sol，推理强度 low）和 json_schema 结构化输出；最多 3 批并发；
//   某一批失败或条数不对时重试一次，仍失败就这批保留普通话原文并记日志，不影响其他批。
// - 改写结果按“方言 + 普通话原文”缓存到 {dataDir}/dialect-cache.json（提示词变化时自动作废）。
//   语音缓存按方言文字的哈希命中，同一段普通话每次改写出同样的方言文字，第二次演示才能直接用上缓存的语音。
// - speakText：单句改写加合成，供长辈问答、求助卡、晚点安抚、朗读文字留言等复用；合成失败时没有 audioUrl，不抛出。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { JsonSchemaFormat, ModelGateway } from '../ai';
import type { AppConfig } from '../config';
import type { Dialect, SpeechService } from '../speech';

/** 改写只用到网关的 responses 方法（测试时可以换成假网关） */
export type DialectGateway = Pick<ModelGateway, 'responses'>;
type WarnLogger = Pick<Console, 'warn'>;

export const DIALECT_BATCH_SIZE = 20;
export const DIALECT_CONCURRENCY = 3;
/** 一批 20 条的输出较长，放宽到 120 秒（dialect 功能的默认超时是 20 秒，按一句话估计） */
export const DIALECT_BATCH_TIMEOUT_MS = 120_000;
/** 单句改写（speakText）的超时：现场使用，不宜久等 */
export const SPEAK_TIMEOUT_MS = 20_000;
export const DIALECT_CACHE_FILE = 'dialect-cache.json';

// ---------------------------------------------------------------------------
// 方言代码
// ---------------------------------------------------------------------------

/** 是否粤语：代码 yue（或 yue-HK 这类），以及直接填写的“粤语、广东话、广州话” */
export function isCantonese(dialect: string): boolean {
  const d = dialect.trim().toLowerCase();
  return d === 'yue' || /^yue[-_]/.test(d) || /粤语|广东话|广州话/.test(d);
}

/** 合成用的声音：粤语用粤语声音，其他都用普通话声音 */
export function speechDialectOf(dialect: string): Dialect {
  return isCantonese(dialect) ? 'yue' : 'cmn';
}

// ---------------------------------------------------------------------------
// 提示词与结构化输出
// ---------------------------------------------------------------------------

export const DIALECT_DEVELOPER_PROMPT = [
  '你负责把“孝行”发给广州长辈的出行提醒和说明，从普通话改写成广州话（粤语）口语。改写结果会用粤语语音读给长辈听，也会用大字显示在长辈的手机上。',
  '用户消息是 JSON：{"count": 条数, "items": [普通话文字, …]}。',
  '规则：',
  '1. 每一条都改写成地道、口语化的广州话，像家里后生同长辈倾偈咁讲。例如：不要→唔好，在→喺，的→嘅，了→咗/喇，他们→佢哋，我们→我哋，什么→乜嘢，怎么走→点行，明天→听日，今天→今日，东西→嘢。',
  '2. 全部用简体字书写，粤语字也用简体（嘅、啲、咗、喺、嚟、冇、佢哋、乜嘢、点样、边度、几点、钟、时；“是”写成“系”不写“係”，“找”写成“揾”不写“搵”，“想”写成“谂”不写“諗”）。绝对不要用繁体字，例如不要写：們、個、這、點、時、車、門、開、會、號、機、場、證、藥、媽、記、帶、飯、鐘、邊、對、說、話、過、還、應、從、經、準、備、實、讓、給、與、樓、層、處、進、檢、頭、買、賣、錢、熱、雙、舊、歲、間、東、樂、來、係、搵、諗、幾、覺、聽。',
  '3. 专有信息原样保留，不改写、不换算、不省略：时间（如 07:40）、车次和航班号（如 G80、CZ3102）、车厢和座位（如 2 车 6C、6D）、站名、机场和航站楼、景点名、酒店名、地址、人名、电话号码、车牌、温度和价格。所有阿拉伯数字照抄，不要改成中文数字（“1 小时”写成“1 个钟”，不要写成“一个钟”）。日期的数字照抄，“日”可以说成“号”，“周三”可以说成“礼拜三”。',
  '4. 不增加、不删减信息，不加称呼、客套话或解释，每条只写改写后的文字。',
  '5. 句子要短，一句只讲一件事，方便老人家听。',
  '6. 输出 JSON：{"items": [改写后的文字, …]}，items 的条数必须等于 count，第 i 条对应输入的第 i 条，顺序不变。',
  '示例：',
  '输入：{"count":2,"items":["明天07:40出门，坐G80去北京，08:50开车。","到了广州南站，刷身份证进站，包放上安检机。"]}',
  '输出：{"items":["听日07:40出门，坐G80去北京，08:50开车。","到咗广州南站，拍身份证入站，个袋放上安检机。"]}',
].join('\n');

/** 提示词的版本：提示词变化时，旧的改写缓存自动作废 */
export const DIALECT_PROMPT_VERSION = createHash('sha1').update(DIALECT_DEVELOPER_PROMPT, 'utf8').digest('hex').slice(0, 12);

export const DIALECT_TEXT_FORMAT: JsonSchemaFormat = {
  type: 'json_schema',
  name: 'dialect_rewrite',
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: { type: 'string' },
        description: '改写后的文字，条数与输入的 count 相同，顺序一一对应',
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
};

const OutputSchema = z.object({ items: z.array(z.string()) });

/** 解析一批的输出；不是合法 JSON、条数不对或有空条目时抛出 */
export function parseDialectItems(outputText: string, expected: number): string[] {
  let json: unknown;
  try {
    json = JSON.parse(outputText);
  } catch {
    throw new Error(`输出不是合法的 JSON：${outputText.slice(0, 80)}`);
  }
  const parsed = OutputSchema.safeParse(json);
  if (!parsed.success) throw new Error('输出缺少 items 字符串数组');
  const items = parsed.data.items.map((s) => s.trim());
  if (items.length !== expected) throw new Error(`条数不对：输入 ${expected} 条，输出 ${items.length} 条`);
  const empty = items.findIndex((s) => s === '');
  if (empty >= 0) throw new Error(`第 ${empty + 1} 条输出为空`);
  return items;
}

/** 专有信息里的数字和编号（时间、车次、座位、电话、日期的数字等） */
const KEY_TOKEN_RE = /[A-Za-z]*\d+(?:[:：.]\d+)*[A-Za-z]*/g;

/** 普通话原文中的数字和编号在改写结果中是否都还在（不在时说明专有信息被改动，这一条保留原文） */
export function keepsKeyInfo(mandarin: string, dialectText: string): boolean {
  const normalized = dialectText.replace(/：/g, ':');
  return [...mandarin.matchAll(KEY_TOKEN_RE)].every((m) => normalized.includes(m[0].replace(/：/g, ':')));
}

// ---------------------------------------------------------------------------
// 改写缓存
// ---------------------------------------------------------------------------

interface DialectCacheData {
  version: string;
  /** 方言代码 → 普通话原文 → 改写结果 */
  entries: Record<string, Record<string, string>>;
}

/** 改写结果的持久化缓存：只缓存改写成功的条目；文件损坏或提示词版本不同时从空缓存开始 */
export class DialectCache {
  readonly file: string;
  private readonly logger: WarnLogger;
  private data: DialectCacheData;

  constructor(file: string, logger: WarnLogger = console) {
    this.file = file;
    this.logger = logger;
    this.data = { version: DIALECT_PROMPT_VERSION, entries: {} };
    if (!existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<DialectCacheData>;
      if (raw?.version === DIALECT_PROMPT_VERSION && raw.entries && typeof raw.entries === 'object') {
        this.data = { version: DIALECT_PROMPT_VERSION, entries: raw.entries };
      }
    } catch (err) {
      this.logger.warn(`[dialect] 改写缓存 ${file} 读取失败，从空缓存开始：${(err as Error).message}`);
    }
  }

  get size(): number {
    return Object.values(this.data.entries).reduce((n, m) => n + Object.keys(m).length, 0);
  }

  get(dialect: string, mandarin: string): string | undefined {
    const v = this.data.entries[dialect]?.[mandarin];
    return typeof v === 'string' && v !== '' ? v : undefined;
  }

  /** 写入若干条并保存（先写临时文件再改名）；保存失败只记日志 */
  setMany(dialect: string, pairs: ReadonlyArray<readonly [string, string]>): void {
    if (pairs.length === 0) return;
    const map = (this.data.entries[dialect] ??= {});
    for (const [mandarin, text] of pairs) map[mandarin] = text;
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      renameSync(tmp, this.file);
    } catch (err) {
      rmSync(tmp, { force: true });
      this.logger.warn(`[dialect] 改写缓存保存失败：${(err as Error).message}`);
    }
  }
}

const caches = new Map<string, DialectCache>();

/** 同一个缓存文件在进程中只有一个实例 */
export function dialectCacheAt(file: string, logger?: WarnLogger): DialectCache {
  let cache = caches.get(file);
  if (!cache) {
    cache = new DialectCache(file, logger);
    caches.set(file, cache);
  }
  return cache;
}

/** 应用的改写缓存：{dataDir}/dialect-cache.json；没有 config 时（单元测试）不缓存 */
export function dialectCacheOf(ctx: { config?: Pick<AppConfig, 'dataDir'>; logger?: WarnLogger }): DialectCache | undefined {
  return ctx.config ? dialectCacheAt(join(ctx.config.dataDir, DIALECT_CACHE_FILE), ctx.logger) : undefined;
}

// ---------------------------------------------------------------------------
// 并发
// ---------------------------------------------------------------------------

/** 最多 limit 个任务同时进行，按下标顺序取任务，结果按下标返回 */
export async function mapWithLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

// ---------------------------------------------------------------------------
// rewriteToDialect
// ---------------------------------------------------------------------------

export interface RewriteOptions {
  /** 取消（如一键重置）：进行中的请求中止，rewriteToDialect 以错误结束 */
  signal?: AbortSignal;
  logger?: WarnLogger;
  /** 改写缓存；不传时不缓存 */
  cache?: DialectCache;
  /** 默认 20 */
  batchSize?: number;
  /** 默认 3 */
  concurrency?: number;
  /** 每次请求的超时，默认 120 秒 */
  timeoutMs?: number;
}

export interface RewriteResult {
  /** 与输入一一对应；没有改写成功的保留原文 */
  texts: string[];
  /** 每条是否改写成功（包括命中缓存） */
  rewritten: boolean[];
  /** 去重后需要改写的条数 */
  unique: number;
  /** 命中缓存的条数（去重后） */
  cached: number;
  /** 请求模型的批数和最终失败（保留原文）的批数 */
  batches: number;
  failedBatches: number;
  /** 专有信息被改动、保留原文的条数 */
  keyInfoChanged: number;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function rewriteBatch(
  gateway: DialectGateway,
  batch: readonly string[],
  label: string,
  options: RewriteOptions,
): Promise<string[] | undefined> {
  const logger = options.logger ?? console;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await gateway.responses(
        'dialect',
        {
          developer: DIALECT_DEVELOPER_PROMPT,
          input: JSON.stringify({ count: batch.length, items: batch }),
          textFormat: DIALECT_TEXT_FORMAT,
        },
        { timeoutMs: options.timeoutMs ?? DIALECT_BATCH_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) },
      );
      return parseDialectItems(res.outputText, batch.length);
    } catch (err) {
      if (options.signal?.aborted) throw err;
      logger.warn(
        attempt === 1
          ? `[dialect] ${label}改写失败，重试一次：${errorText(err)}`
          : `[dialect] ${label}重试仍失败，这批保留普通话原文：${errorText(err)}`,
      );
    }
  }
  return undefined;
}

/**
 * 批量改写，返回每条的结果和统计。dialect 不是粤语时原样返回，不调用模型。
 * 空文字原样返回；相同的文字只改写一次。取消时以错误结束，其余错误都不抛出。
 */
export async function rewriteToDialectDetailed(
  gateway: DialectGateway,
  texts: readonly string[],
  dialect: string,
  options: RewriteOptions = {},
): Promise<RewriteResult> {
  const result: RewriteResult = {
    texts: [...texts],
    rewritten: texts.map(() => false),
    unique: 0,
    cached: 0,
    batches: 0,
    failedBatches: 0,
    keyInfoChanged: 0,
  };
  if (!isCantonese(dialect)) return result;
  const code = 'yue';
  const logger = options.logger ?? console;

  const done = new Map<string, string>();
  const todo: string[] = [];
  const seen = new Set<string>();
  for (const t of texts) {
    const key = t.trim();
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    const hit = options.cache?.get(code, key);
    if (hit !== undefined) done.set(key, hit);
    else todo.push(key);
  }
  result.unique = seen.size;
  result.cached = done.size;

  const size = Math.max(1, options.batchSize ?? DIALECT_BATCH_SIZE);
  const batches: string[][] = [];
  for (let i = 0; i < todo.length; i += size) batches.push(todo.slice(i, i + size));
  result.batches = batches.length;

  await mapWithLimit(batches, options.concurrency ?? DIALECT_CONCURRENCY, async (batch, i) => {
    const label = batches.length > 1 ? `第 ${i + 1}/${batches.length} 批（${batch.length} 条）` : `${batch.length} 条文字`;
    const items = await rewriteBatch(gateway, batch, label, options);
    if (!items) {
      result.failedBatches += 1;
      return;
    }
    const ok: [string, string][] = [];
    batch.forEach((mandarin, j) => {
      const text = items[j]!;
      if (!keepsKeyInfo(mandarin, text)) {
        result.keyInfoChanged += 1;
        logger.warn(`[dialect] 改写改动了专有信息，这一条保留原文：${mandarin} → ${text}`);
        return;
      }
      done.set(mandarin, text);
      ok.push([mandarin, text]);
    });
    options.cache?.setMany(code, ok);
  });

  texts.forEach((t, i) => {
    const v = done.get(t.trim());
    if (v !== undefined) {
      result.texts[i] = v;
      result.rewritten[i] = true;
    }
  });
  return result;
}

/** 把普通话文字批量改写成长辈的方言，结果与输入一一对应（失败的批次保留原文）。dialect 不是粤语时原样返回。 */
export async function rewriteToDialect(
  gateway: DialectGateway,
  texts: readonly string[],
  dialect: string,
  options: RewriteOptions = {},
): Promise<string[]> {
  return (await rewriteToDialectDetailed(gateway, texts, dialect, options)).texts;
}

// ---------------------------------------------------------------------------
// speakText
// ---------------------------------------------------------------------------

export interface SpeakDeps {
  gateway: DialectGateway;
  speech: Pick<SpeechService, 'synthesize'>;
  logger?: WarnLogger;
  /** 有时使用 {dataDir}/dialect-cache.json 改写缓存 */
  config?: Pick<AppConfig, 'dataDir'>;
}

export interface SpokenResult {
  /** 方言文字（改写失败或不是粤语时为原文） */
  dialectText: string;
  /** 合成的语音地址；合成失败或由浏览器朗读时没有 */
  audioUrl?: string;
}

/**
 * 单句改写加合成（长辈问答、求助卡、晚点安抚、朗读文字留言等复用）。
 * 改写失败保留原文；合成失败只记日志，不抛出。只有取消（options.signal）时以错误结束。
 */
export async function speakText(
  ctx: SpeakDeps,
  text: string,
  dialect: string,
  options: Pick<RewriteOptions, 'signal' | 'timeoutMs'> & { cache?: DialectCache | null } = {},
): Promise<SpokenResult> {
  const clean = text.trim();
  if (clean === '') return { dialectText: '' };
  const logger = ctx.logger ?? console;
  const cache = options.cache === null ? undefined : (options.cache ?? dialectCacheOf(ctx));
  const [dialectText = clean] = await rewriteToDialect(ctx.gateway, [clean], dialect, {
    logger,
    timeoutMs: options.timeoutMs ?? SPEAK_TIMEOUT_MS,
    ...(cache ? { cache } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  try {
    const r = await ctx.speech.synthesize(dialectText, speechDialectOf(dialect));
    return r.handledByBrowser ? { dialectText } : { dialectText, audioUrl: r.url };
  } catch (err) {
    logger.warn(`[dialect] 语音合成失败，只返回文字：${errorText(err)}`);
    return { dialectText };
  }
}
