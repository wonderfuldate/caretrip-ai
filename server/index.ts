// 孝行服务入口：一个进程提供子女端、长辈端两个 H5 页面、REST 接口和 WebSocket（需求 25.3）。
// HTTP（默认 8080）和 HTTPS（默认 8443，自签名证书，页面需要麦克风时使用）共用同一个请求处理函数和 /ws 推送。
import { createServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createApp } from './app';
import { describeConfig, loadConfig } from './config';
import { loadOrCreateTls } from './http/tls';

const loaded = loadConfig();
const { app: config } = loaded;
const app = createApp({ loaded });
const { ctx } = app;

if (app.stateLoad?.source === 'file') {
  console.log(`[xiaoxing] 已从 ${ctx.store.filePath} 恢复演示状态（版本 ${ctx.store.version}）`);
}

const httpServer = createServer(app.handler);
app.attach(httpServer);
let httpsServer: HttpsServer | undefined;

httpServer.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[xiaoxing] 端口 ${config.httpPort} 已被占用，请停止占用的程序，或在 .env 中设置 HTTP_PORT 换一个端口`);
  } else {
    console.error('[xiaoxing] HTTP 服务启动失败', err);
  }
  shutdown(1);
});

httpServer.listen(config.httpPort, () => {
  console.log('[xiaoxing] 配置', { ...describeConfig(config), apiKeySource: loaded.apiKeySource });
  console.log(
    `[xiaoxing] HTTP 已启动：子女端 http://localhost:${config.httpPort}/child  长辈端 http://localhost:${config.httpPort}/elder`,
  );
  void startHttps();
  // 后台拉取模型列表、加载本地识别模型；失败只写日志，不影响启动
  ctx.gateway.refreshModels().catch((err) => console.warn('[xiaoxing] 获取模型列表失败', err));
  ctx.speech.warmup().catch((err) => console.warn(`[xiaoxing] 语音识别模型加载失败：${(err as Error).message}`));
});

/** HTTPS 启动失败只写警告，HTTP 照常提供服务 */
async function startHttps(): Promise<void> {
  try {
    const tls = await loadOrCreateTls({
      dataDir: config.dataDir,
      ...(config.tlsCertFile ? { certFile: config.tlsCertFile } : {}),
      ...(config.tlsKeyFile ? { keyFile: config.tlsKeyFile } : {}),
      extraHosts: config.tlsHosts,
    });
    const server = createHttpsServer({ key: tls.key, cert: tls.cert }, app.handler);
    app.attach(server);
    server.on('error', (err: NodeJS.ErrnoException) => {
      const reason = err.code === 'EADDRINUSE' ? `端口 ${config.httpsPort} 已被占用` : err.message;
      console.warn(`[xiaoxing] HTTPS 服务启动失败（${reason}），只提供 HTTP`);
      httpsServer = undefined;
    });
    // TLS 握手失败（如浏览器拒绝自签名证书）很常见，不刷屏
    server.on('tlsClientError', () => {});
    server.listen(config.httpsPort, () => {
      httpsServer = server;
      console.log(
        `[xiaoxing] HTTPS 已启动（${tls.source === 'env' ? '自备证书' : '自签名证书，首次访问需在浏览器中确认'}）：` +
          `https://localhost:${config.httpsPort}/child  https://localhost:${config.httpsPort}/elder`,
      );
    });
  } catch (err) {
    console.warn(`[xiaoxing] HTTPS 证书准备失败（${(err as Error).message}），只提供 HTTP`);
  }
}

let stopping = false;
function shutdown(code: number, signal?: string): void {
  if (stopping) return;
  stopping = true;
  if (signal) console.log(`[xiaoxing] 收到 ${signal}，正在停止`);
  process.exitCode = code;
  app.close();
  httpServer.close();
  httpsServer?.close();
  httpServer.closeAllConnections?.();
  httpsServer?.closeAllConnections?.();
  // 有长连接时不无限等待
  setTimeout(() => process.exit(code), 300).unref();
}

process.on('SIGINT', () => shutdown(0, 'SIGINT'));
process.on('SIGTERM', () => shutdown(0, 'SIGTERM'));
// 兜底：异常退出前写入状态，守护脚本重启后能恢复（需求 25.7）
process.on('exit', () => ctx.store.flush());
process.on('uncaughtException', (err) => {
  console.error('[xiaoxing] 未捕获的异常，进程退出', err);
  ctx.store.flush();
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[xiaoxing] 未处理的 Promise 拒绝', reason);
});
