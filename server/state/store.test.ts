import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createInitialState,
  DEFAULT_DEMO_START,
  loadStateFile,
  openStateStore,
  STATE_FILE_NAME,
  StateStore,
} from './store';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

describe('createInitialState', () => {
  it('版本 0，时钟从去程前一天晚上按 1 倍速开始，各列表为空', () => {
    const s = createInitialState({ now: 1234 });
    expect(s).toEqual({
      version: 0,
      clock: { baseDemo: DEFAULT_DEMO_START, baseReal: 1234, speed: 1 },
      chat: [],
      profile: [],
      careAsked: { answered: [], skipped: [] },
      pendingQuestions: [],
      timeline: [],
      notifications: [],
      pickupMessages: [],
      modelOverrides: {},
    });
    expect(DEFAULT_DEMO_START).toBe('2026-10-26T20:00:00+08:00');
  });
});

describe('StateStore（内存）', () => {
  it('update 后版本号加一，返回 mutator 的返回值并通知订阅者', () => {
    const store = new StateStore({ state: createInitialState({ now: 0 }) });
    const seen: number[] = [];
    const off = store.subscribe((s) => seen.push(s.version));

    const r = store.update((d) => {
      d.modelOverrides.planner = 'gpt-x';
      return 'done';
    });
    expect(r).toBe('done');
    expect(store.version).toBe(1);
    expect(store.get().modelOverrides).toEqual({ planner: 'gpt-x' });

    store.update((d) => {
      d.chat.push({ role: 'child', text: '你好', at: DEFAULT_DEMO_START });
    });
    expect(seen).toEqual([1, 2]);

    off();
    store.update(() => {});
    expect(seen).toEqual([1, 2]);
    expect(store.version).toBe(3);
  });

  it('mutator 不能改写版本号', () => {
    const store = new StateStore({ state: createInitialState() });
    store.update((d) => {
      d.version = 100;
    });
    expect(store.version).toBe(1);
  });

  it('mutator 抛错时状态和版本不变，也不通知订阅者', () => {
    const store = new StateStore({ state: createInitialState() });
    store.update((d) => {
      d.modelOverrides.planner = 'a';
    });
    const before = store.get();
    const listener = vi.fn();
    store.subscribe(listener);

    expect(() =>
      store.update((d) => {
        d.modelOverrides.planner = 'b';
        d.chat.push({ role: 'child', text: 'x', at: DEFAULT_DEMO_START });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.get()).toBe(before);
    expect(store.version).toBe(1);
    expect(store.get().modelOverrides.planner).toBe('a');
    expect(store.get().chat).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  });

  it('异步 mutator 被拒绝，状态不变', () => {
    const store = new StateStore({ state: createInitialState() });
    expect(() => store.update(async () => {})).toThrow(/同步/);
    expect(store.version).toBe(0);
  });

  it('get() 返回的状态已冻结，直接修改会报错', () => {
    const store = new StateStore({ state: createInitialState() });
    expect(() => {
      (store.get().chat as unknown[]).push(1);
    }).toThrow();
    expect(() => {
      store.get().modelOverrides.planner = 'x';
    }).toThrow();
  });

  it('订阅者出错不影响其他订阅者和状态更新', () => {
    const store = new StateStore({ state: createInitialState(), logger: quiet });
    const ok = vi.fn();
    store.subscribe(() => {
      throw new Error('bad listener');
    });
    store.subscribe(ok);
    store.update(() => {});
    expect(ok).toHaveBeenCalledTimes(1);
    expect(store.version).toBe(1);
  });

  it('reset 恢复初始状态，版本号继续递增', () => {
    let n = 0;
    const store = new StateStore({ createInitial: () => createInitialState({ now: (n += 1) }) });
    store.update((d) => {
      d.modelOverrides.planner = 'x';
      d.timeline.push({ id: 't1', at: DEFAULT_DEMO_START, text: '出门', source: 'demo' });
    });
    store.update(() => {});
    expect(store.version).toBe(2);

    store.reset();
    const s = store.get();
    expect(s.version).toBe(3);
    expect(s.modelOverrides).toEqual({});
    expect(s.timeline).toEqual([]);
    // 重置时重新取真实时间作为时钟基准
    expect(s.clock.baseReal).toBe(2);

    const custom = createInitialState({ baseDemo: '2026-10-28T07:00:00+08:00' });
    store.reset(custom);
    expect(store.version).toBe(4);
    expect(store.get().clock.baseDemo).toBe('2026-10-28T07:00:00+08:00');
    expect(custom.version).toBe(0);
  });
});

describe('StateStore（持久化）', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'xiaoxing-store-'));
    file = join(dir, STATE_FILE_NAME);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('变化后最迟 500 毫秒写入一次，期间的多次变化合并', () => {
    vi.useFakeTimers();
    const { store } = openStateStore({ dataDir: dir, logger: quiet });
    store.update((d) => {
      d.modelOverrides.planner = 'a';
    });
    vi.advanceTimersByTime(200);
    store.update((d) => {
      d.modelOverrides.planner = 'b';
    });
    expect(existsSync(file)).toBe(false);

    vi.advanceTimersByTime(299);
    expect(existsSync(file)).toBe(false);
    vi.advanceTimersByTime(1);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.version).toBe(2);
    expect(saved.modelOverrides).toEqual({ planner: 'b' });
    // 不留临时文件
    expect(readdirSync(dir)).toEqual([STATE_FILE_NAME]);
  });

  it('flush 立即写入；没有变化时不写', () => {
    const { store } = openStateStore({ dataDir: dir, logger: quiet });
    store.flush();
    expect(existsSync(file)).toBe(false);
    store.update((d) => {
      d.modelOverrides.tts = 'browser';
    });
    store.flush();
    expect(JSON.parse(readFileSync(file, 'utf8')).modelOverrides).toEqual({ tts: 'browser' });
    store.close();
  });

  it('重新打开时从 state.json 恢复', () => {
    const first = openStateStore({ dataDir: dir, logger: quiet });
    expect(first.load.source).toBe('missing');
    first.store.update((d) => {
      d.modelOverrides.planner = 'gpt-y';
      d.chat.push({ role: 'assistant', text: '方案如下', at: DEFAULT_DEMO_START });
    });
    first.store.close();

    const second = openStateStore({ dataDir: dir, logger: quiet });
    expect(second.load.source).toBe('file');
    expect(second.store.get()).toEqual(first.store.get());
    expect(second.store.version).toBe(1);
    second.store.update(() => {});
    expect(second.store.version).toBe(2);
  });

  it('快照缺少列表字段时用初始值补上', () => {
    const s = createInitialState();
    const { pickupMessages: _drop, ...rest } = { ...s, version: 7 };
    writeFileSync(file, JSON.stringify(rest));
    const r = loadStateFile(file, { logger: quiet });
    expect(r.source).toBe('file');
    expect(r.state.version).toBe(7);
    expect(r.state.pickupMessages).toEqual([]);
  });

  it('JSON 损坏时备份旧文件，从初始状态启动', () => {
    writeFileSync(file, '{"version": 3, "clock": ');
    const errors: string[] = [];
    const r = loadStateFile(file, { logger: { ...quiet, error: (m: string) => errors.push(m) }, now: () => 0 });
    expect(r.source).toBe('broken');
    expect(r.state.version).toBe(0);
    expect(r.state.chat).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(r.backupFile).toBe(`${file}.broken-1970-01-01T00-00-00-000Z`);
    expect(readFileSync(r.backupFile!, 'utf8')).toBe('{"version": 3, "clock": ');
    expect(errors.join('\n')).toMatch(/已损坏/);
  });

  it('缺少关键字段时视为损坏，版本号接在旧版本之后', () => {
    writeFileSync(file, JSON.stringify({ version: 41, chat: [] }));
    const { store, load } = openStateStore({ dataDir: dir, logger: quiet });
    expect(load.source).toBe('broken');
    expect(load.reason).toMatch(/clock/);
    expect(store.version).toBe(42);
    expect(readdirSync(dir).some((f) => f.startsWith(`${STATE_FILE_NAME}.broken-`))).toBe(true);
  });

  it('字段类型不对时视为损坏', () => {
    writeFileSync(file, JSON.stringify({ ...createInitialState(), chat: 'oops' }));
    expect(loadStateFile(file, { logger: quiet }).source).toBe('broken');
  });
});
