// 静态资源：/、/child、/elder 三个页面，dist/web 下的构建产物，/media 下的语音、照片和视频。
// 所有文件路径都限定在各自的根目录内，防止 ../ 越界；文件支持单段 Range 请求（Safari 播放 mp3 需要）。
import { createReadStream, statSync, type Stats } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { normalizePath, sendText } from './router';

export const MEDIA_DIR_NAME = 'media';
export const MEDIA_URL_PREFIX = '/media/';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export function mimeOf(file: string): string {
  return MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** 页面地址到构建产物的映射 */
export const PAGES: Record<string, string> = {
  '/': 'index.html',
  '/child': 'child.html',
  '/elder': 'elder.html',
};

const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
const CACHE_REVALIDATE = 'no-cache';

/** media 目录下只允许简单文件名：字母数字开头，只含字母数字、点、下划线和连字符 */
const MEDIA_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeMediaName(name: string): boolean {
  return MEDIA_NAME_RE.test(name) && !name.includes('..');
}

/** 把请求路径限定在 root 内；解码失败、含空字符或越界时返回 undefined */
export function resolveWithin(root: string, urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (decoded.includes('\0')) return undefined;
  const full = normalize(join(root, decoded));
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (!full.startsWith(rootWithSep)) return undefined;
  return full;
}

export type ByteRange = { start: number; end: number };

/**
 * 解析 Range 请求头。返回 undefined 表示忽略（没有、格式不对或多段，按整个文件返回），
 * 'unsatisfiable' 表示范围超出文件（返回 416），否则返回闭区间 [start, end]。
 */
export function parseRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | undefined {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return undefined;
  const [, a, b] = m as unknown as [string, string, string];
  if (a === '' && b === '') return undefined;
  if (a === '') {
    // 后缀范围：最后 N 个字节
    const suffix = Number(b);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(a);
  // 结束位置小于起始位置是语法错误，忽略整个请求头
  if (b !== '' && Number(b) < start) return undefined;
  if (start >= size) return 'unsatisfiable';
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  return { start, end };
}

function statFile(file: string): Stats | undefined {
  try {
    const st = statSync(file);
    return st.isFile() ? st : undefined;
  } catch {
    return undefined;
  }
}

/** 发送文件；文件不存在时返回 false（不发送任何内容） */
export function serveFile(req: IncomingMessage, res: ServerResponse, file: string, cacheControl: string): boolean {
  const st = statFile(file);
  if (!st) return false;
  const size = st.size;
  const headers: Record<string, string | number> = {
    'content-type': mimeOf(file),
    'cache-control': cacheControl,
    'accept-ranges': 'bytes',
    'last-modified': st.mtime.toUTCString(),
    'x-content-type-options': 'nosniff',
  };
  const range = parseRange(req.headers.range, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': 0 });
    res.end();
    return true;
  }
  let status = 200;
  let streamOpts: { start: number; end: number } | undefined;
  if (range) {
    status = 206;
    streamOpts = range;
    headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
    headers['content-length'] = range.end - range.start + 1;
  } else {
    headers['content-length'] = size;
  }
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return true;
  }
  const stream = createReadStream(file, streamOpts);
  stream.on('error', (err) => {
    console.error(`[xiaoxing] 读取文件失败 ${file}：${err.message}`);
    res.destroy(err);
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
  return true;
}

export interface StaticOptions {
  /** 前端构建产物目录（dist/web） */
  webDir: string;
  /** {dataDir}/media */
  mediaDir: string;
  /** 把 /media/tts/{hash}.mp3 映射到语音缓存文件（SpeechService.ttsFileForUrl） */
  ttsFileForUrl: (pathname: string) => string | undefined;
}

/**
 * 返回静态资源处理函数。返回 true 表示已响应（包括 405、416、503），false 表示没有对应文件。
 * 调用前应先排除 /api/ 和 /ws。
 */
export function createStaticHandler(options: StaticOptions): (req: IncomingMessage, res: ServerResponse, pathname: string) => boolean {
  const { webDir, mediaDir, ttsFileForUrl } = options;
  return (req, res, pathname) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed', { allow: 'GET, HEAD' });
      return true;
    }
    const path = normalizePath(pathname);

    const page = PAGES[path];
    if (page) {
      if (!serveFile(req, res, join(webDir, page), CACHE_REVALIDATE)) {
        sendText(res, 503, `页面尚未构建：请先执行 npm run build，或在开发时打开 Vite 地址 http://localhost:5173${path}`);
      }
      return true;
    }

    if (path.startsWith('/media/tts/')) {
      // 语音缓存按内容哈希命名，内容不会变，可以长期缓存
      const file = ttsFileForUrl(path);
      return file ? serveFile(req, res, file, CACHE_IMMUTABLE) : false;
    }

    if (path.startsWith(MEDIA_URL_PREFIX)) {
      const name = path.slice(MEDIA_URL_PREFIX.length);
      if (!isSafeMediaName(name)) return false;
      return serveFile(req, res, join(mediaDir, name), CACHE_REVALIDATE);
    }

    const file = resolveWithin(webDir, path);
    if (!file) return false;
    // 带哈希的构建产物长期缓存；其他文件每次重新验证
    return serveFile(req, res, file, path.startsWith('/assets/') ? CACHE_IMMUTABLE : CACHE_REVALIDATE);
  };
}
