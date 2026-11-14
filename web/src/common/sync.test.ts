import { describe, expect, it } from 'vitest';
import { demoNow } from '../../../shared/clock';
import type { DemoState } from '../../../shared/types';
import {
  parseSnapshotMessage,
  reconnectDelayMs,
  shouldAcceptSnapshot,
  StateSync,
  wsUrlFor,
  type SocketLike,
  type StateResponse,
} from './sync';

function makeState(version: number, baseDemo = '2026-10-26T20:00:00+08:00', baseReal = 1_000_000): DemoState {
  return {
    version,
    clock: { baseDemo, baseReal, speed: 1 },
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

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  closed = false;
  constructor(readonly url: string) {}
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  send(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
}

/** 手动推进的假定时器 */
class FakeTimers {
  now = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  set = (fn: () => void, ms: number): unknown => {
    this.seq += 1;
    this.timers.set(this.seq, { at: this.now + ms, fn });
    return this.seq;
  };
  clear = (h: unknown) => {
    this.timers.delete(h as number);
  };
  /** 等待中的定时器的延迟（相对当前时间） */
  pendingDelays(): number[] {
    return [...this.timers.values()].map((t) => t.at - this.now).sort((a, b) => a - b);
  }
  advance(ms: number) {
    const target = this.now + ms;
    for (;;) {
      const next = [...this.timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      this.timers.delete(next[0]);
      this.now = next[1].at;
      next[1].fn();
    }
    this.now = target;
  }
}

/** 等待已完成的 Promise 回调都执行完 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup(fetchSnapshot: () => Promise<StateResponse> = () => new Promise(() => undefined)) {
  const timers = new FakeTimers();
  const sockets: FakeSocket[] = [];
  const sync = new StateSync({
    wsUrl: 'ws://host/ws',
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    fetchSnapshot,
    now: () => timers.now,
    setTimer: timers.set,
    clearTimer: timers.clear,
    connectTimeoutMs: 60_000,
  });
  return { sync, timers, sockets, last: () => sockets[sockets.length - 1]! };
}

describe('reconnectDelayMs', () => {
  it('按 1、2、5、5… 秒重连', () => {
    expect([0, 1, 2, 3, 4, 10].map(reconnectDelayMs)).toEqual([1000, 2000, 5000, 5000, 5000, 5000]);
    expect(reconnectDelayMs(-1)).toBe(1000);
    expect(reconnectDelayMs(Number.NaN)).toBe(1000);
  });
});

describe('shouldAcceptSnapshot', () => {
  it('只接受版本号更大的快照', () => {
    expect(shouldAcceptSnapshot(undefined, 0)).toBe(true);
    expect(shouldAcceptSnapshot(5, 6)).toBe(true);
    expect(shouldAcceptSnapshot(5, 5)).toBe(false);
    expect(shouldAcceptSnapshot(5, 4)).toBe(false);
    expect(shouldAcceptSnapshot(5, Number.NaN)).toBe(false);
  });

  it('连接上的第一条快照以服务端为准（版本号变小也接受，相同时不重复应用）', () => {
    expect(shouldAcceptSnapshot(5, 2, true)).toBe(true);
    expect(shouldAcceptSnapshot(5, 5, true)).toBe(false);
  });
});

describe('wsUrlFor / parseSnapshotMessage', () => {
  it('http → ws，https → wss，同源', () => {
    expect(wsUrlFor({ protocol: 'http:', host: '10.178.38.51:8080' })).toBe('ws://10.178.38.51:8080/ws');
    expect(wsUrlFor({ protocol: 'https:', host: '10.178.38.51:8443' })).toBe('wss://10.178.38.51:8443/ws');
  });

  it('只认 snapshot 消息', () => {
    const state = makeState(3);
    expect(parseSnapshotMessage(JSON.stringify({ type: 'snapshot', version: 3, serverNow: 1, state }))?.version).toBe(3);
    expect(parseSnapshotMessage('not json')).toBeUndefined();
    expect(parseSnapshotMessage(JSON.stringify({ type: 'other', version: 3, state }))).toBeUndefined();
    expect(parseSnapshotMessage(JSON.stringify({ type: 'snapshot', state }))).toBeUndefined();
    expect(parseSnapshotMessage(new ArrayBuffer(2))).toBeUndefined();
  });
});

describe('StateSync', () => {
  it('首次 GET 拿到快照，之后只接受 WebSocket 推送的更新版本', async () => {
    const { sync, timers, last } = setup(async () => ({ state: makeState(3), version: 3, serverNow: 5000 }));
    sync.start();
    await flush();
    expect(sync.getView().version).toBe(3);
    // GET 前后本机时间都是 0，服务端时间 5000：时钟差 5000
    expect(sync.getView().serverOffsetMs).toBe(5000);

    const ws = last();
    expect(ws.url).toBe('ws://host/ws');
    ws.open();
    expect(sync.getView().connected).toBe(true);
    ws.send({ type: 'snapshot', version: 3, serverNow: 5000, state: makeState(3) });
    ws.send({ type: 'snapshot', version: 5, serverNow: 5000, state: makeState(5) });
    expect(sync.getView().version).toBe(5);
    // 旧版本丢弃
    ws.send({ type: 'snapshot', version: 4, serverNow: 5000, state: makeState(4) });
    expect(sync.getView().version).toBe(5);
    timers.advance(10);
    expect(sync.getView().state?.version).toBe(5);
  });

  it('断线后按 1、2、5 秒重连，连上后归零；重连后的第一条快照以服务端为准', () => {
    const { sync, timers, sockets, last } = setup();
    sync.start();
    last().open();
    last().send({ type: 'snapshot', version: 10, serverNow: 0, state: makeState(10) });
    expect(sync.getView().version).toBe(10);

    last().drop();
    expect(sync.getView().connected).toBe(false);
    expect(timers.pendingDelays()).toEqual([1000]);
    timers.advance(1000);
    expect(sockets).toHaveLength(2);
    last().drop();
    expect(timers.pendingDelays()).toEqual([2000]);
    timers.advance(2000);
    last().drop();
    expect(timers.pendingDelays()).toEqual([5000]);
    timers.advance(5000);
    last().drop();
    expect(timers.pendingDelays()).toEqual([5000]);
    expect(sync.getView().retries).toBe(4);
    timers.advance(5000);
    expect(sockets).toHaveLength(5);

    // 连上后重连次数归零；服务端重启后版本号变小，也以服务端为准
    last().open();
    expect(sync.getView().retries).toBe(0);
    last().send({ type: 'snapshot', version: 2, serverNow: 0, state: makeState(2) });
    expect(sync.getView().version).toBe(2);
    // 同一连接上的后续旧快照照常丢弃
    last().send({ type: 'snapshot', version: 1, serverNow: 0, state: makeState(1) });
    expect(sync.getView().version).toBe(2);

    last().drop();
    expect(timers.pendingDelays()).toEqual([1000]);
  });

  it('reconnectNow：断开时立即重连并取消等待中的重连；已连接时什么也不做', () => {
    const { sync, timers, sockets, last } = setup();
    sync.start();
    last().open();
    sync.reconnectNow();
    expect(sockets).toHaveLength(1);

    last().drop();
    expect(timers.pendingDelays()).toEqual([1000]);
    sync.reconnectNow();
    expect(sockets).toHaveLength(2);
    expect(timers.pendingDelays()).toEqual([60_000]); // 只剩连接超时
    timers.advance(1000);
    expect(sockets).toHaveLength(2);
  });

  it('连接迟迟建立不了时放弃这次，按间隔重试', () => {
    const { sync, timers, sockets } = setup();
    sync.start();
    timers.advance(60_000);
    expect(sockets[0]!.closed).toBe(true);
    expect(timers.pendingDelays()).toEqual([1000]);
    timers.advance(1000);
    expect(sockets).toHaveLength(2);
  });

  it('stop() 后不再重连', () => {
    const { sync, timers, sockets, last } = setup();
    sync.start();
    last().open();
    sync.stop();
    expect(sockets[0]!.closed).toBe(true);
    expect(sync.getView().connected).toBe(false);
    timers.advance(10_000);
    expect(sockets).toHaveLength(1);
  });

  it('用 serverNow 校正时钟差计算演示时间', () => {
    const { sync, timers, last } = setup();
    sync.start();
    timers.now = 1000;
    last().open();
    // 服务端此刻的真实时间比本机快 10 分钟
    const serverNow = 1000 + 600_000;
    const state = makeState(1, '2026-10-26T20:00:00+08:00', serverNow);
    last().send({ type: 'snapshot', version: 1, serverNow, state });
    expect(sync.getView().serverOffsetMs).toBe(600_000);
    expect(sync.demoNow()).toBe('2026-10-26T20:00:00+08:00');
    timers.now = 1000 + 65_000;
    expect(sync.demoNow()).toBe(demoNow(state.clock, serverNow + 65_000));
    expect(sync.demoNow()).toBe('2026-10-26T20:01:05+08:00');
  });

  it('GET 失败时记录原因，WebSocket 推送照常生效', async () => {
    const { sync, last } = setup(async () => {
      throw new Error('网络连接失败');
    });
    sync.start();
    await flush();
    expect(sync.getView().error).toBe('网络连接失败');
    last().open();
    last().send({ type: 'snapshot', version: 1, serverNow: 0, state: makeState(1) });
    expect(sync.getView().version).toBe(1);
    expect(sync.getView().error).toBeUndefined();
  });

  it('订阅者在快照变化时收到通知，取消订阅后不再收到', () => {
    const { sync, last } = setup();
    let calls = 0;
    const off = sync.subscribe(() => {
      calls += 1;
    });
    sync.start();
    last().open();
    const before = calls;
    last().send({ type: 'snapshot', version: 1, state: makeState(1) });
    expect(calls).toBe(before + 1);
    off();
    last().send({ type: 'snapshot', version: 2, state: makeState(2) });
    expect(calls).toBe(before + 1);
  });
});
