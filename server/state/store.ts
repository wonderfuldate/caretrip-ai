// 状态存储 StateStore：服务端只保存一份演示状态 DemoState，所有页面看到同一份数据（design.md 组件 2）。
// - update(mutator) 在一份可变副本上修改，成功后版本号加一、通知订阅者、安排持久化；mutator 抛错时状态不变。
// - reset(next?) 恢复初始状态，版本号继续递增（不归零），客户端据此识别新快照。
// - 持久化：变化后最迟 500 毫秒写入 {dataDir}/state.json（期间的多次变化合并成一次写入），先写临时文件再改名；
//   flush() 立即写入，进程退出前调用。启动时读取，进程被守护脚本重启后恢复原状态（需求 19.6、25.7）。
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { isValidIso } from '../../shared/time';
import type { DemoState } from '../../shared/types';

/** 演示时钟的默认起点：去程前一天晚上 */
export const DEFAULT_DEMO_START = '2026-10-26T20:00:00+08:00';
export const STATE_FILE_NAME = 'state.json';
export const DEFAULT_PERSIST_DELAY_MS = 500;

export type Logger = Pick<Console, 'log' | 'warn' | 'error'>;

export interface InitialStateOptions {
  /** 演示时钟起点，默认 DEFAULT_DEMO_START */
  baseDemo?: string;
  /** 真实时间毫秒，默认 Date.now() */
  now?: number;
  /** 默认 0 */
  version?: number;
}

/** 初始演示状态：版本 0，时钟按 1 倍速从 baseDemo 开始，各列表为空 */
export function createInitialState(options: InitialStateOptions = {}): DemoState {
  return {
    version: options.version ?? 0,
    clock: { baseDemo: options.baseDemo ?? DEFAULT_DEMO_START, baseReal: options.now ?? Date.now(), speed: 1 },
    chat: [],
    profile: [],
    careAsked: { answered: [], skipped: [] },
    pendingQuestions: [],
    timeline: [],
    notifications: [],
    pickupMessages: [],
    modelOverrides: {},
  };
}

// ---------------------------------------------------------------------------
// 读取快照文件
// ---------------------------------------------------------------------------

/**
 * 快照文件的结构检查。version 和 clock 是关键字段，缺少或类型不对就视为损坏；
 * 列表类字段缺少时用初始值补上（后续版本新增字段时旧快照还能用），存在但类型不对视为损坏。
 * 列表元素的细节不在这里校验，由写入它们的模块负责。
 */
const PersistedStateSchema = z.looseObject({
  version: z.number().int().nonnegative(),
  clock: z.looseObject({
    baseDemo: z.string().refine(isValidIso, '应为带时区偏移的 ISO 时间'),
    // zod 4 的 z.number() 本身不接受 Infinity 和 NaN
    baseReal: z.number(),
    // 0 表示暂停（演示控制条可以把倍速设为 0～600）
    speed: z.number().nonnegative(),
  }),
  chat: z.array(z.unknown()).optional(),
  profile: z.array(z.unknown()).optional(),
  careAsked: z.looseObject({ answered: z.array(z.string()), skipped: z.array(z.string()) }).optional(),
  pendingQuestions: z.array(z.unknown()).optional(),
  timeline: z.array(z.unknown()).optional(),
  notifications: z.array(z.unknown()).optional(),
  pickupMessages: z.array(z.unknown()).optional(),
  modelOverrides: z.record(z.string(), z.string()).optional(),
});

export type LoadSource = 'file' | 'missing' | 'broken';

export interface LoadResult {
  state: DemoState;
  /** file：从快照恢复；missing：没有快照文件；broken：快照损坏，已备份并从初始状态启动 */
  source: LoadSource;
  /** 损坏时旧文件的备份路径 */
  backupFile?: string;
  /** 损坏的原因 */
  reason?: string;
}

function timestampForFile(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

/** 解析快照文本；不合法时抛出带原因的错误 */
export function parseStateSnapshot(text: string, createInitial: () => DemoState = createInitialState): DemoState {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`不是合法的 JSON：${(err as Error).message}`);
  }
  const parsed = PersistedStateSchema.safeParse(json);
  if (!parsed.success) throw new Error(`结构不兼容：${z.prettifyError(parsed.error)}`);
  const base = createInitial();
  // 快照里有的字段（包括 request、plan 等可选字段）原样保留，缺少的列表用初始值补上
  return { ...base, ...(parsed.data as Partial<DemoState>) } as DemoState;
}

/**
 * 读取快照文件。文件不存在时返回初始状态；JSON 损坏或结构不兼容时把旧文件改名为
 * state.json.broken-{时间戳} 备份，从初始状态启动（版本号尽量接在旧版本之后，已打开的页面不会丢弃新快照）。
 */
export function loadStateFile(
  file: string,
  options: { createInitial?: () => DemoState; logger?: Logger; now?: () => number } = {},
): LoadResult {
  const createInitial = options.createInitial ?? (() => createInitialState());
  const logger = options.logger ?? console;
  const now = options.now ?? Date.now;
  if (!existsSync(file)) return { state: createInitial(), source: 'missing' };

  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    // 读不了（权限等）时不改名，避免越弄越糟；从初始状态启动
    const reason = `读取失败：${(err as Error).message}`;
    logger.error(`[xiaoxing] 演示状态 ${file} ${reason}，从初始状态启动`);
    return { state: createInitial(), source: 'broken', reason };
  }

  try {
    return { state: parseStateSnapshot(text, createInitial), source: 'file' };
  } catch (err) {
    const reason = (err as Error).message;
    const backupFile = `${file}.broken-${timestampForFile(now())}`;
    let backedUp: string | undefined;
    try {
      renameSync(file, backupFile);
      backedUp = backupFile;
    } catch (renameErr) {
      logger.error(`[xiaoxing] 备份损坏的演示状态失败：${(renameErr as Error).message}`);
    }
    logger.error(
      `[xiaoxing] 演示状态 ${file} 已损坏（${reason}）${backedUp ? `，已备份为 ${backedUp}` : ''}，从初始状态启动`,
    );
    const state = createInitial();
    const oldVersion = salvageVersion(text);
    if (oldVersion !== undefined) state.version = oldVersion + 1;
    return { state, source: 'broken', reason, ...(backedUp ? { backupFile: backedUp } : {}) };
  }
}

function salvageVersion(text: string): number | undefined {
  try {
    const v = (JSON.parse(text) as { version?: unknown })?.version;
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// StateStore
// ---------------------------------------------------------------------------

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

export type StateListener = (state: DemoState) => void;

export interface StateStoreOptions {
  /** 初始状态；默认 createInitial() */
  state?: DemoState;
  /** reset() 不传参数时使用的初始状态工厂，默认 createInitialState() */
  createInitial?: () => DemoState;
  /** 快照文件；不传时只在内存中保存（测试用） */
  file?: string;
  /** 变化后最迟多久写入，默认 500 毫秒 */
  persistDelayMs?: number;
  logger?: Logger;
}

export class StateStore {
  private state: DemoState;
  private readonly createInitial: () => DemoState;
  private readonly file?: string;
  private readonly persistDelayMs: number;
  private readonly logger: Logger;
  private readonly listeners = new Set<StateListener>();
  private timer: NodeJS.Timeout | undefined;
  private dirty = false;
  private closed = false;

  constructor(options: StateStoreOptions = {}) {
    this.createInitial = options.createInitial ?? (() => createInitialState());
    this.state = deepFreeze(structuredClone(options.state ?? this.createInitial()));
    this.file = options.file;
    this.persistDelayMs = options.persistDelayMs ?? DEFAULT_PERSIST_DELAY_MS;
    this.logger = options.logger ?? console;
  }

  /** 当前状态。对象已冻结，不要直接修改，请用 update() */
  get(): DemoState {
    return this.state;
  }

  get version(): number {
    return this.state.version;
  }

  /** 快照文件路径（只在内存中保存时为 undefined） */
  get filePath(): string | undefined {
    return this.file;
  }

  /**
   * 在一份可变副本上执行 mutator，成功后版本号加一并通知订阅者，返回 mutator 的返回值。
   * mutator 抛错时状态不变，错误原样抛出。mutator 必须是同步函数，不要在里面 await。
   */
  update<T>(mutator: (draft: DemoState) => T): T {
    const draft = structuredClone(this.state) as DemoState;
    const result = mutator(draft);
    if (result instanceof Promise) {
      throw new TypeError('StateStore.update 的修改函数必须是同步的');
    }
    this.commit(draft);
    return result;
  }

  /** 恢复初始状态（或指定的状态），版本号在当前版本上继续加一 */
  reset(next?: DemoState): void {
    this.commit(structuredClone(next ?? this.createInitial()));
  }

  /** 订阅状态变化，返回取消订阅的函数 */
  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 立即写入快照文件（有未写入的变化时） */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.file || !this.dirty) return;
    try {
      writeAtomic(this.file, JSON.stringify(this.state));
      this.dirty = false;
    } catch (err) {
      // 保留 dirty，下一次变化或 flush 时再试
      this.logger.error(`[xiaoxing] 写入演示状态失败：${(err as Error).message}`);
    }
  }

  /** 停止定时写入并立即写入；之后的变化不再安排持久化 */
  close(): void {
    this.flush();
    this.closed = true;
  }

  private commit(draft: DemoState): void {
    draft.version = this.state.version + 1;
    this.state = deepFreeze(draft);
    this.dirty = true;
    this.schedulePersist();
    for (const listener of [...this.listeners]) {
      try {
        listener(this.state);
      } catch (err) {
        this.logger.error('[xiaoxing] 状态订阅者出错', err);
      }
    }
  }

  private schedulePersist(): void {
    if (!this.file || this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.persistDelayMs);
    // 不因为等待写入而阻止进程退出；退出前由 flush() 兜底
    this.timer.unref();
  }
}

/** 先写临时文件再改名，避免进程在写到一半时退出导致快照损坏 */
function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export interface OpenStateStoreOptions {
  dataDir: string;
  createInitial?: () => DemoState;
  persistDelayMs?: number;
  logger?: Logger;
}

/** 从 {dataDir}/state.json 恢复（或从初始状态开始）并创建 StateStore */
export function openStateStore(options: OpenStateStoreOptions): { store: StateStore; load: LoadResult } {
  const file = join(options.dataDir, STATE_FILE_NAME);
  const createInitial = options.createInitial ?? (() => createInitialState());
  const logger = options.logger ?? console;
  const load = loadStateFile(file, { createInitial, logger });
  const store = new StateStore({
    state: load.state,
    createInitial,
    file,
    logger,
    ...(options.persistDelayMs !== undefined ? { persistDelayMs: options.persistDelayMs } : {}),
  });
  return { store, load };
}
