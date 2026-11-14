// 应用组装：配置、状态存储、模型网关、语音服务、路由器和静态资源，供 HTTP 和 HTTPS 两个服务共用。
// 后续任务在 server/routes/ 下新建模块并在 server/routes/index.ts 中注册（见 README 的开发说明）。
import { mkdirSync } from 'node:fs';
import type { IncomingMessage, RequestListener, Server as HttpServer, ServerResponse } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { join } from 'node:path';
import { createModelGateway, type ModelCallLog, type ModelGateway } from './ai';
import { loadConfig, type AppConfig, type LoadedConfig, type ModelsConfig } from './config';
import { loadDatasetFromDir, type Dataset } from './dataset';
import { demoStartOf, Scheduler } from './demo/scheduler';
import { normalizePath, Router, sendError, sendJson, sendText } from './http/router';
import { createStaticHandler, MEDIA_DIR_NAME } from './http/static';
import { SnapshotHub, WS_PATH } from './http/ws';
import { registerRoutes } from './routes';
import { createSpeechService, type SpeechCallRecord, type SpeechService } from './speech';
import { createInitialState, openStateStore, type LoadResult, type Logger, type StateStore } from './state/store';

export const MAX_CALL_LOGS = 50;

/** 语音调用记录（带编号），与模型调用记录合并后在演示控制条展示 */
export interface SpeechCallLog extends SpeechCallRecord {
  id: string;
}

/** 合并后的调用记录：kind 区分中转站模型调用和语音调用 */
export type CallLogEntry = (ModelCallLog & { kind: 'model' }) | (SpeechCallLog & { kind: 'speech' });

/** 各功能模块注册路由时拿到的上下文 */
export interface AppContext {
  config: AppConfig;
  models: ModelsConfig;
  /** 演示数据集（server/data，启动时校验后载入，深度冻结） */
  dataset: Dataset;
  store: StateStore;
  gateway: ModelGateway;
  speech: SpeechService;
  router: Router;
  /** {dataDir}/media：录音、照片、视频；地址为 /media/{文件名} */
  mediaDir: string;
  /** 服务启动时间（真实时间 ISO） */
  startedAt: string;
  logger: Logger;
  /** 最近的语音调用记录，新的在前，最多 50 条 */
  speechCalls(): SpeechCallLog[];
  /** 模型调用和语音调用合并，按时间倒序，最多 50 条 */
  recentCalls(): CallLogEntry[];
}

export interface CreateAppOptions {
  /** 默认 loadConfig() */
  loaded?: Pick<LoadedConfig, 'app' | 'models'>;
  /** 默认从 {rootDir}/server/data 载入 */
  dataset?: Dataset;
  /** 默认从 {dataDir}/state.json 恢复 */
  store?: StateStore;
  gateway?: ModelGateway;
  speech?: SpeechService;
  logger?: Logger;
  /** 注册路由，默认 registerRoutes（测试时可以替换） */
  register?: (router: Router, ctx: AppContext) => void;
  heartbeatMs?: number;
  /** 是否启动提醒调度器（每秒检查一次），默认 true */
  scheduler?: boolean;
}

export interface App {
  ctx: AppContext;
  /** 启动时读取快照的结果（传入 store 时为 undefined） */
  stateLoad?: LoadResult;
  /** HTTP 和 HTTPS 服务共用的请求处理函数 */
  handler: RequestListener;
  /** 在该服务上提供 /ws 推送 */
  attach(server: HttpServer | HttpsServer): void;
  hub: SnapshotHub;
  /** 提醒调度器（options.scheduler 为 false 时不启动，仍可手动 tick） */
  scheduler: Scheduler;
  /** 停止调度和推送，并立即写入状态 */
  close(): void;
}

/** 演示数据目录：{rootDir}/server/data */
export function datasetDirOf(config: AppConfig): string {
  return join(config.rootDir, 'server', 'data');
}

/** 载入演示数据集；失败时抛出写明目录和原因的错误 */
export function loadAppDataset(config: AppConfig): Dataset {
  const dir = datasetDirOf(config);
  try {
    return loadDatasetFromDir(dir);
  } catch (err) {
    throw new Error(`演示数据载入失败（${dir}）：${(err as Error).message}`, { cause: err });
  }
}

/** 合并两类调用记录，按时间倒序取前 limit 条 */
export function mergeCallLogs(model: ModelCallLog[], speech: SpeechCallLog[], limit = MAX_CALL_LOGS): CallLogEntry[] {
  const all: CallLogEntry[] = [
    ...model.map((c) => ({ ...c, kind: 'model' as const })),
    ...speech.map((c) => ({ ...c, kind: 'speech' as const })),
  ];
  // at 都是 toISOString() 的 UTC 时间，可以直接按字符串比较
  all.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return all.slice(0, limit);
}

export function createApp(options: CreateAppOptions = {}): App {
  const loaded = options.loaded ?? loadConfig();
  const config = loaded.app;
  const logger = options.logger ?? console;
  const dataset = options.dataset ?? loadAppDataset(config);
  const mediaDir = join(config.dataDir, MEDIA_DIR_NAME);
  mkdirSync(mediaDir, { recursive: true });

  let stateLoad: LoadResult | undefined;
  let store = options.store;
  if (!store) {
    // 首次启动（没有 state.json）时，演示时钟从演示故事的下单时开始
    const baseDemo = demoStartOf(dataset);
    const opened = openStateStore({ dataDir: config.dataDir, logger, createInitial: () => createInitialState({ baseDemo }) });
    store = opened.store;
    stateLoad = opened.load;
  }
  const theStore = store;

  const speechLog: SpeechCallLog[] = [];
  let speechSeq = 0;
  const speech =
    options.speech ??
    createSpeechService(loaded, {
      onCall: (record) => {
        speechSeq += 1;
        speechLog.push({ id: `speech-${speechSeq}`, ...record });
        if (speechLog.length > MAX_CALL_LOGS) speechLog.splice(0, speechLog.length - MAX_CALL_LOGS);
      },
      logger,
    });
  const gateway = options.gateway ?? createModelGateway(loaded, { getOverrides: () => theStore.get().modelOverrides, logger });

  const router = new Router();
  const ctx: AppContext = {
    config,
    models: loaded.models,
    dataset,
    store: theStore,
    gateway,
    speech,
    router,
    mediaDir,
    startedAt: new Date().toISOString(),
    logger,
    speechCalls: () => speechLog.slice().reverse(),
    recentCalls: () => mergeCallLogs(gateway.getCalls(), speechLog.slice().reverse()),
  };
  (options.register ?? registerRoutes)(router, ctx);

  const serveStatic = createStaticHandler({
    webDir: config.webDir,
    mediaDir,
    ttsFileForUrl: (p) => speech.ttsFileForUrl(p),
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (await router.handle(req, res, url)) return;
    const path = normalizePath(url.pathname);
    if (path === '/api' || path.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: '接口不存在' });
      return;
    }
    if (path === WS_PATH) {
      sendText(res, 426, '请使用 WebSocket 连接', { upgrade: 'websocket' });
      return;
    }
    if (serveStatic(req, res, url.pathname)) return;
    sendText(res, 404, 'Not Found');
  }

  const handler: RequestListener = (req, res) => {
    handle(req, res).catch((err) => sendError(res, err, req));
  };

  const hub = new SnapshotHub(theStore, { logger, ...(options.heartbeatMs ? { heartbeatMs: options.heartbeatMs } : {}) });
  const scheduler = new Scheduler({ store: theStore, logger });
  if (options.scheduler !== false) scheduler.start();

  return {
    ctx,
    ...(stateLoad ? { stateLoad } : {}),
    handler,
    attach: (server) => hub.attach(server),
    hub,
    scheduler,
    close: () => {
      scheduler.stop();
      hub.close();
      theStore.flush();
    },
  };
}
