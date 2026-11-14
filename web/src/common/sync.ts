// 状态同步（design.md 组件 2、接口清单；需求 19.5～19.7）。
// - 打开页面先 GET /api/state 拿一份快照，同时连接 WebSocket /ws；服务端每次状态变化推送完整快照。
// - 只接受版本号比本地大的快照；每个连接上的第一条快照以服务端为准（服务端重启且状态文件丢失时版本号可能变小）。
// - 断线后按 1、2、5、5… 秒重连，连上后服务端立即推送快照；页面重新可见或网络恢复时立即重连。
// - 用快照里的 serverNow 估算本机与服务端的时钟差，演示时间 = demoNow(state.clock, Date.now() + 时钟差)。
// 本文件不依赖浏览器全局对象：WebSocket、请求和定时器都由调用方注入，便于测试。
import { demoNow, demoNowMs } from '../../../shared/clock';
import { fromEpochMs, type IsoStr } from '../../../shared/time';
import type { DemoState, SnapshotMessage } from '../../../shared/types';

export const WS_PATH = '/ws';
/** 重连间隔：第 1 次 1 秒，第 2 次 2 秒，之后每次 5 秒 */
export const RECONNECT_DELAYS_MS = [1000, 2000, 5000] as const;
/** 连接超过这么久还没建立就放弃这次，按重连间隔再试 */
export const CONNECT_TIMEOUT_MS = 10_000;

const WS_OPEN = 1;

/** 第 attempt 次重连（从 0 开始）前等待的毫秒数 */
export function reconnectDelayMs(attempt: number): number {
  const i = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  return RECONNECT_DELAYS_MS[Math.min(i, RECONNECT_DELAYS_MS.length - 1)]!;
}

/**
 * 是否接受一份快照：本地还没有快照、或版本号更大时接受。
 * authoritative 为 true（某个连接上的第一条快照）时，版本号不同也接受，以服务端为准。
 */
export function shouldAcceptSnapshot(current: number | undefined, incoming: number, authoritative = false): boolean {
  if (!Number.isFinite(incoming)) return false;
  if (current === undefined) return true;
  if (incoming > current) return true;
  return authoritative && incoming !== current;
}

/** 同源的 WebSocket 地址：http → ws，https → wss */
export function wsUrlFor(loc: { protocol: string; host: string }, path: string = WS_PATH): string {
  const scheme = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${loc.host}${path}`;
}

/** 解析 WebSocket 消息；不是快照消息时返回 undefined */
export function parseSnapshotMessage(data: unknown): SnapshotMessage | undefined {
  if (typeof data !== 'string') return undefined;
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!msg || typeof msg !== 'object') return undefined;
  const m = msg as Partial<SnapshotMessage>;
  if (m.type !== 'snapshot' || typeof m.version !== 'number' || !m.state || typeof m.state !== 'object') return undefined;
  return m as SnapshotMessage;
}

/** 浏览器 WebSocket 中用到的部分 */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

/** GET /api/state 的响应 */
export interface StateResponse {
  state: DemoState;
  version?: number;
  serverNow?: number;
}

export interface SyncView {
  /** 当前状态；第一次拿到快照之前为 undefined */
  state?: DemoState;
  version?: number;
  /** WebSocket 已连接 */
  connected: boolean;
  /** 服务端时间 − 本机时间（毫秒） */
  serverOffsetMs: number;
  /** 最近一次接受快照的本机时间（毫秒） */
  lastSnapshotAt?: number;
  /** 本轮断线后已安排的重连次数（连上后归零） */
  retries: number;
  /** 最近一次 GET /api/state 失败的原因 */
  error?: string;
}

export interface StateSyncDeps {
  wsUrl: string;
  createSocket: (url: string) => SocketLike;
  fetchSnapshot: () => Promise<StateResponse>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  connectTimeoutMs?: number;
}

export interface ApplyOptions {
  /** 以服务端为准（连接上的第一条快照） */
  authoritative?: boolean;
  /** 估算 serverNow 对应的本机时间，默认当前时间 */
  receivedAt?: number;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class StateSync {
  private view: SyncView = { connected: false, serverOffsetMs: 0, retries: 0 };
  private readonly listeners = new Set<() => void>();
  private readonly deps: StateSyncDeps;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private socket: SocketLike | undefined;
  /** 当前连接还没收到过快照 */
  private socketFresh = false;
  private retryTimer: unknown;
  private connectTimer: unknown;
  private attempt = 0;
  private started = false;

  constructor(deps: StateSyncDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** 开始同步：拉一次快照并连接 WebSocket。重复调用无效 */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.refresh();
    this.connect();
  }

  /** 停止同步，断开连接 */
  stop(): void {
    this.started = false;
    this.cancelRetry();
    const socket = this.socket;
    if (socket) {
      this.detach(socket);
      try {
        socket.close();
      } catch {
        // 已关闭
      }
    }
    if (this.view.connected) this.set({ connected: false });
  }

  getView = (): SyncView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** 断开时立即重连（不等重连间隔）；已连接或正在连接时什么也不做 */
  reconnectNow(): void {
    if (!this.started || this.socket) return;
    this.cancelRetry();
    this.connect();
  }

  /** 重新 GET /api/state（按版本号比较，旧的丢弃）；失败时记在 error 里 */
  async refresh(): Promise<boolean> {
    const t0 = this.now();
    try {
      const r = await this.deps.fetchSnapshot();
      const t1 = this.now();
      return this.applySnapshot(r, { receivedAt: (t0 + t1) / 2 });
    } catch (err) {
      this.set({ error: errorText(err) });
      return false;
    }
  }

  /** 应用一份快照，返回是否接受 */
  applySnapshot(msg: StateResponse, options: ApplyOptions = {}): boolean {
    const version = typeof msg.version === 'number' ? msg.version : msg.state?.version;
    if (!msg.state || typeof version !== 'number') return false;
    const patch: Partial<SyncView> = {};
    if (typeof msg.serverNow === 'number' && Number.isFinite(msg.serverNow)) {
      const offset = Math.round(msg.serverNow - (options.receivedAt ?? this.now()));
      if (offset !== this.view.serverOffsetMs) patch.serverOffsetMs = offset;
    }
    const accept = shouldAcceptSnapshot(this.view.version, version, options.authoritative);
    if (accept) {
      patch.state = msg.state;
      patch.version = version;
      patch.lastSnapshotAt = this.now();
      patch.error = undefined;
    }
    if (Object.keys(patch).length > 0) this.set(patch);
    return accept;
  }

  /** 校正后的服务端真实时间（毫秒） */
  serverNowMs(): number {
    return this.now() + this.view.serverOffsetMs;
  }

  /** 当前演示时间（毫秒）；还没有快照时为服务端真实时间 */
  demoNowMs(): number {
    const clock = this.view.state?.clock;
    return clock ? demoNowMs(clock, this.serverNowMs()) : this.serverNowMs();
  }

  /** 当前演示时间（北京时间 ISO，精确到秒）；还没有快照时为服务端真实时间 */
  demoNow(): IsoStr {
    const clock = this.view.state?.clock;
    return clock ? demoNow(clock, this.serverNowMs()) : fromEpochMs(this.serverNowMs());
  }

  private set(patch: Partial<SyncView>): void {
    this.view = { ...this.view, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private connect(): void {
    let socket: SocketLike;
    try {
      socket = this.deps.createSocket(this.deps.wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.socketFresh = true;
    this.connectTimer = this.setTimer(() => {
      this.connectTimer = undefined;
      if (this.socket === socket && socket.readyState !== WS_OPEN) {
        try {
          socket.close();
        } catch {
          // 忽略
        }
        this.onSocketClosed(socket);
      }
    }, this.deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.clearConnectTimer();
      this.attempt = 0;
      this.set({ connected: true, retries: 0 });
    };
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      const msg = parseSnapshotMessage(ev.data);
      if (!msg) return;
      const authoritative = this.socketFresh;
      this.socketFresh = false;
      this.applySnapshot(msg, { authoritative, receivedAt: this.now() });
    };
    // 出错之后浏览器总会再触发 close，统一在 close 里处理
    socket.onerror = () => undefined;
    socket.onclose = () => this.onSocketClosed(socket);
  }

  private onSocketClosed(socket: SocketLike): void {
    if (this.socket !== socket) return;
    this.detach(socket);
    this.set({ connected: false });
    if (this.started) this.scheduleReconnect();
  }

  private detach(socket: SocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    if (this.socket === socket) this.socket = undefined;
    this.clearConnectTimer();
  }

  private scheduleReconnect(): void {
    if (this.retryTimer !== undefined || !this.started) return;
    const delay = reconnectDelayMs(this.attempt);
    this.attempt += 1;
    this.set({ retries: this.attempt });
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = undefined;
      if (this.started && !this.socket) this.connect();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryTimer !== undefined) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== undefined) {
      this.clearTimer(this.connectTimer);
      this.connectTimer = undefined;
    }
  }
}
