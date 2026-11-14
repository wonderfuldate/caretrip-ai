#!/usr/bin/env node
// 下载 SenseVoice-Small int8 语音识别模型到 models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8/
//
// 用法：npm run models            （已存在且大小正常的文件会跳过）
//       npm run models -- --force （全部重新下载）
//
// 来源按顺序尝试：hf-mirror.com → huggingface.co → GitHub 发布包（tar.bz2，需要系统自带 tar 解压）。
// 需要的文件：model.int8.onnx、tokens.txt，以及冒烟测试用的 test_wavs/yue.wav、test_wavs/zh.wav。
import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODEL_DIR_NAME = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8';
const UPSTREAM_NAME = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
const TARGET_DIR = join(process.env.XIAOXING_MODELS_DIR ?? join(ROOT, 'models'), MODEL_DIR_NAME);

/** 需要的文件和判断“大小正常”的下限（字节） */
const FILES = [
  { path: 'model.int8.onnx', minBytes: 200_000_000 },
  { path: 'tokens.txt', minBytes: 200_000 },
  { path: 'test_wavs/yue.wav', minBytes: 10_000 },
  { path: 'test_wavs/zh.wav', minBytes: 10_000 },
];

const HF_SOURCES = [
  { name: 'hf-mirror.com', url: (p) => `https://hf-mirror.com/csukuangfj/${UPSTREAM_NAME}/resolve/main/${p}` },
  { name: 'huggingface.co', url: (p) => `https://huggingface.co/csukuangfj/${UPSTREAM_NAME}/resolve/main/${p}` },
];
const GITHUB_TARBALL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${UPSTREAM_NAME}.tar.bz2`;

/** 连接后超过这么久没有收到新数据就放弃这个来源 */
const IDLE_TIMEOUT_MS = 30_000;

const force = process.argv.includes('--force');

function formatBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function fileOk(file, minBytes) {
  return existsSync(file) && statSync(file).isFile() && statSync(file).size >= minBytes;
}

/** 进度显示：终端里原地刷新，非终端（如日志）每 10% 打一行 */
function createProgress(label, total) {
  const tty = Boolean(process.stdout.isTTY);
  const startedAt = Date.now();
  let received = 0;
  let lastPrintAt = 0;
  let lastDecile = -1;
  const render = (final) => {
    const secs = Math.max((Date.now() - startedAt) / 1000, 0.001);
    const speed = `${formatBytes(received / secs)}/s`;
    const pct = total ? `${((received / total) * 100).toFixed(1).padStart(5)}%` : '   ? %';
    const line = `  ${label}  ${pct}  ${formatBytes(received)}${total ? ' / ' + formatBytes(total) : ''}  ${speed}`;
    if (tty) process.stdout.write(`\r${line.padEnd(90)}${final ? '\n' : ''}`);
    else console.log(line);
  };
  return {
    add(n) {
      received += n;
      const now = Date.now();
      if (tty) {
        if (now - lastPrintAt > 200) {
          lastPrintAt = now;
          render(false);
        }
      } else if (total) {
        const decile = Math.floor((received / total) * 10);
        if (decile > lastDecile) {
          lastDecile = decile;
          render(false);
        }
      }
    },
    done() {
      render(true);
    },
    get received() {
      return received;
    },
  };
}

/** 下载一个地址到文件：先写 .part，完整后再改名。fetch 默认跟随重定向。 */
async function download(url, dest, label) {
  mkdirSync(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  const controller = new AbortController();
  let idleTimer;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error(`超过 ${IDLE_TIMEOUT_MS / 1000} 秒没有收到数据`)), IDLE_TIMEOUT_MS);
  };
  resetIdle();
  try {
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal, headers: { 'user-agent': 'xiaoxing-model-downloader' } });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const total = Number(res.headers.get('content-length')) || 0;
    const progress = createProgress(label, total);
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        resetIdle();
        progress.add(chunk.length);
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(part));
    progress.done();
    if (total && progress.received !== total) {
      throw new Error(`下载不完整：收到 ${progress.received} 字节，应为 ${total} 字节`);
    }
    renameSync(part, dest);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  } finally {
    clearTimeout(idleTimer);
  }
}

async function downloadFromHf(file) {
  const dest = join(TARGET_DIR, file.path);
  const errors = [];
  for (const source of HF_SOURCES) {
    const url = source.url(file.path);
    try {
      console.log(`下载 ${file.path}（${source.name}）`);
      await download(url, dest, file.path);
      if (!fileOk(dest, file.minBytes)) {
        rmSync(dest, { force: true });
        throw new Error(`文件大小不正常（小于 ${formatBytes(file.minBytes)}），可能拿到的是错误页面`);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  ${source.name} 失败：${msg}`);
      errors.push(`${source.name}: ${msg}`);
    }
  }
  return false;
}

/** 最后的来源：下载 GitHub 发布包并用系统 tar 解压出需要的文件 */
async function downloadFromGithub(missing) {
  const work = mkdtempSync(join(tmpdir(), 'xiaoxing-models-'));
  try {
    const archive = join(work, `${UPSTREAM_NAME}.tar.bz2`);
    console.log(`从 GitHub 发布包下载（约 1GB，包含不需要的 fp32 模型）`);
    await download(GITHUB_TARBALL, archive, `${UPSTREAM_NAME}.tar.bz2`);
    const members = missing.map((f) => `${UPSTREAM_NAME}/${f.path}`);
    console.log('解压中...');
    const r = spawnSync('tar', ['-xjf', archive, '-C', work, ...members], { stdio: 'inherit' });
    if (r.error || r.status !== 0) {
      throw new Error(`tar 解压失败${r.error ? '：' + r.error.message : `（退出码 ${r.status}）`}；Linux 上需要安装 bzip2`);
    }
    for (const f of missing) {
      const src = join(work, UPSTREAM_NAME, f.path);
      const dest = join(TARGET_DIR, f.path);
      if (!fileOk(src, f.minBytes)) throw new Error(`发布包中的 ${f.path} 不存在或大小不正常`);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  console.log(`模型目录：${TARGET_DIR}`);
  mkdirSync(TARGET_DIR, { recursive: true });

  const missing = [];
  for (const file of FILES) {
    const dest = join(TARGET_DIR, file.path);
    if (!force && fileOk(dest, file.minBytes)) {
      console.log(`跳过 ${file.path}（已存在，${formatBytes(statSync(dest).size)}）`);
      continue;
    }
    if (!(await downloadFromHf(file))) missing.push(file);
  }

  if (missing.length > 0) {
    console.warn(`以下文件从镜像下载失败：${missing.map((f) => f.path).join('、')}，改用 GitHub 发布包`);
    await downloadFromGithub(missing);
  }

  for (const file of FILES) {
    const dest = join(TARGET_DIR, file.path);
    if (!fileOk(dest, file.minBytes)) throw new Error(`${file.path} 仍然缺失或大小不正常`);
  }
  console.log('模型已就位：');
  for (const file of FILES) {
    console.log(`  ${file.path}  ${formatBytes(statSync(join(TARGET_DIR, file.path)).size)}`);
  }
}

main().catch((err) => {
  console.error(`\n模型下载失败：${err instanceof Error ? err.message : String(err)}`);
  console.error('可以手动下载后放到上面的模型目录，文件名保持一致。');
  process.exit(1);
});
