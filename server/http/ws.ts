// WebSocket /ws：只向页面推送一种消息 { type: 'snapshot', version, state }（design.md 组件 2、14）。
// - 连接建立时立即发送一次当前快照，刷新、重新打开和断线重连后都能恢复状态（需求 19.5～19.8）。
// - 每次状态更新后向所有连接广播；同一轮事件循环里的多次更新合并成一次广播。
// - 每 30 秒 ping 一次，上一轮没有回 pong 的连接直接断开清理。
// 与 HTTP、HTTPS 服务共用端口：调用 attach(server) 接管该服务的 upgrade 事件。
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { DemoState, SnapshotMessage } from '../../shared/types';
import type { StateStore } from '../state/store';

export const WS_PATH = '/ws';
export const DEFAULT_HEARTBEAT_MS = 30_000;

export interface SnapshotHubOptions {
  heartbeatMs?: number;
  logger?: Pick<Console, 'warn' | 'error'>;
}

interface TrackedSocket extends WebSocket {
  isAlive?: boolean;
}

export class SnapshotHub {
  private readonly wss: WebSocketServer;
  private readonly store: StateStore;
  private readonly logger: Pick<Console, 'warn' | 'error'>;
  private readonly heartbeat: NodeJS.Timeout;
  private readonly unsubscribe: () => void;
  private broadcastScheduled = false;
  private cache: { version: number; json: string } | undefined;
  private closed = false;

  constructor(store: StateStore, options: SnapshotHubOptions = {}) {
    this.store = store;
    this.logger = options.logger ?? console;
    // 页面不通过 WebSocket 发送数据，限制消息大小防止滥用
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    this.wss.on('connection', (ws: TrackedSocket) => this.onConnection(ws));
    this.unsubscribe = store.subscribe(() => this.scheduleBroadcast());
    this.heartbeat = setInterval(() => this.ping(), options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  /** 当前连接数 */
  get size(): number {
    return this.wss.clients.size;
  }

  /** 接管 HTTP 或 HTTPS 服务的 upgrade 事件：/ws 升级为 WebSocket，其他路径断开 */
  attach(server: HttpServer | HttpsServer): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '');
      if (this.closed || pathname !== WS_PATH) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
      }
      socket.on('error', () => socket.destroy());
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
    });
  }

  /** 停止心跳和订阅，断开所有连接 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.unsubscribe();
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }

  private onConnection(ws: TrackedSocket): void {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('error', (err) => this.logger.warn(`[xiaoxing] WebSocket 连接出错：${err.message}`));
    // 页面发来的消息一律忽略：写操作都走 REST 接口
    this.send(ws, this.snapshotJson(this.store.get()));
  }

  /** 快照消息：状态的 JSON 按版本缓存，serverNow 每次发送时取当前真实时间 */
  private snapshotJson(state: DemoState): string {
    if (this.cache?.version !== state.version) {
      this.cache = { version: state.version, json: JSON.stringify(state) };
    }
    const head: Omit<SnapshotMessage, 'state'> = { type: 'snapshot', version: state.version, serverNow: Date.now() };
    return `${JSON.stringify(head).slice(0, -1)},"state":${this.cache.json}}`;
  }

  private scheduleBroadcast(): void {
    if (this.broadcastScheduled || this.closed) return;
    this.broadcastScheduled = true;
    setImmediate(() => {
      this.broadcastScheduled = false;
      if (this.closed) return;
      const json = this.snapshotJson(this.store.get());
      for (const ws of this.wss.clients) this.send(ws, json);
    });
  }

  private send(ws: WebSocket, json: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(json, (err) => {
      if (err) this.logger.warn(`[xiaoxing] 推送快照失败：${err.message}`);
    });
  }

  private ping(): void {
    for (const ws of this.wss.clients as Set<TrackedSocket>) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }
}
