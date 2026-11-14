import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// Windows 上从小写盘符（cd /d d:\...）启动时，入口路径是 d:/...，而 node_modules 里的依赖被解析成 D:/...，
// Rollup 把两种大小写当成不同模块，React 会被打包两份，页面白屏。这里用系统返回的真实路径（盘符大写）统一大小写。
const projectDir = realpathSync.native(fileURLToPath(new URL('.', import.meta.url)));
const root = resolve(projectDir, 'web');
// 开发模式下接口、媒体文件和 WebSocket 都转发到本机的孝行服务
const backend = `http://localhost:${process.env.HTTP_PORT ?? '8080'}`;

// 开发模式下让 /child、/elder 与生产环境一致，指向对应的 HTML 入口
function pageRoutes(): Plugin {
  const pages: Record<string, string> = { '/child': '/child.html', '/elder': '/elder.html' };
  return {
    name: 'xiaoxing-page-routes',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const [path, query] = (req.url ?? '').split('?');
        const target = pages[path.replace(/\/$/, '')];
        if (target) req.url = query ? `${target}?${query}` : target;
        next();
      });
    },
  };
}

export default defineConfig({
  root,
  // 静态资源用绝对路径 /assets/...，/child、/elder 两个地址都能正确加载
  base: '/',
  plugins: [react(), pageRoutes()],
  // 兜底：无论从哪个路径引用，react、react-dom 都只解析出一份
  resolve: { dedupe: ['react', 'react-dom'] },
  server: {
    port: 5173,
    host: true,
    proxy: {
      '/api': { target: backend, changeOrigin: true },
      '/media': { target: backend, changeOrigin: true },
      '/photos': { target: backend, changeOrigin: true },
      '/memory-photos': { target: backend, changeOrigin: true },
      '/ws': { target: backend, ws: true, changeOrigin: true },
    },
  },
  build: {
    outDir: resolve(projectDir, 'dist/web'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(root, 'index.html'),
        child: resolve(root, 'child.html'),
        elder: resolve(root, 'elder.html'),
      },
    },
  },
});
