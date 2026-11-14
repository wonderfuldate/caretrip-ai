// 打发布包（需求 25.2）：npm run release [-- --no-node]
//
// 在本机把构建结果、配置、演示数据、语音缓存、SenseVoice 模型、linux-x64 的 sherpa-onnx 原生模块和启动脚本
// 整理到 release/xiaoxing-<yyyyMMdd-HHmm>/，再用 tar 打成同名 .tar.gz。虚拟机上解压后只需要 Node.js，不用联网安装依赖。
//
// - 带上 scripts/asr-sidecar/（Python 版语音识别小服务，给 glibc 低于 2.32、加载不了 sherpa-onnx-node 的机器用）
// - 不执行构建：先 npm run build；源码比 dist 新时给出警告
// - 演示数据带 server/data 下的 JSON，以及 server/data/photos/ 的预置指示牌照片、server/data/memory/ 的回忆短片照片和各自的署名 CREDITS.md
// - 不带 data/state.json、data/media、data/certs（证书由服务在虚拟机上按当地主机名生成）
// - --with-node（默认）：从 nodejs.org 下载与本机同版本的 linux-x64 官方二进制，放到 runtime/node/；--no-node 不带
// - 下载的文件缓存在 release/.cache/，再次打包不重复下载；下载失败时可以手动把文件放进去
// - 打完包扫描全部文件，发现 .env 里 OPENAI_API_KEY 的值就报错并删除这个包
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { checkDemoAssets } from './check-demo-assets.mjs';

export const SHERPA_JS_PACKAGE = 'sherpa-onnx-node';
export const SHERPA_LINUX_PACKAGE = 'sherpa-onnx-linux-x64';
export const SHERPA_VERSION = '2.0.0';
export const DEFAULT_SENSEVOICE_MODEL = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8';
/** 服务实际加载的模型文件（server/speech/sensevoice.ts） */
export const SENSEVOICE_FILES = ['model.int8.onnx', 'tokens.txt'];
/** 冒烟脚本第 6 步识别用的两段测试录音（scripts/smoke.ts），几百 KB，便于在虚拟机上确认识别可用 */
export const SMOKE_WAVS = ['test_wavs/yue.wav', 'test_wavs/zh.wav'];
const NODE_DIST_BASE = 'https://nodejs.org/dist';
const MIN_SECRET_LENGTH = 8;

const USAGE = `用法：npm run release [-- --no-node]
  --with-node   带上与本机同版本的 Node.js linux-x64 二进制（默认）
  --no-node     不带 Node.js，虚拟机上使用自己安装的 Node.js 22.12 及以上`;

// ---------------------------------------------------------------------------
// 纯函数（scripts/release.test.mjs 覆盖）
// ---------------------------------------------------------------------------

/** 解析命令行参数；不认识的参数抛错 */
export function parseArgs(argv) {
  const opts = { withNode: true, help: false };
  for (const a of argv) {
    if (a === '--with-node') opts.withNode = true;
    else if (a === '--no-node') opts.withNode = false;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`不认识的参数：${a}\n${USAGE}`);
  }
  return opts;
}

/** 本地时间 yyyyMMdd-HHmm */
export function formatStamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
}

/** 从 .env 文本里取一个键的值（支持 BOM、CRLF、export 前缀、引号和未加引号值后的 # 注释）；没有时返回空字符串 */
export function readEnvValue(text, key) {
  let value = '';
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m || m[1] !== key) continue;
    const raw = m[2].trim();
    const quoted = /^(["'])(.*)\1/.exec(raw);
    value = quoted ? quoted[2] : raw.replace(/\s+#.*$/, '').trim();
  }
  return value;
}

/** 把 .env.example 里 OPENAI_API_KEY 的值清空，防止误填的密钥进包 */
export function sanitizeEnvExample(text) {
  return text.replace(/^(\s*(?:export\s+)?OPENAI_API_KEY\s*=).*$/gm, '$1');
}

/** 可能是密钥或证书的文件：拷贝 config/ 时跳过 */
export function isSecretLikeFile(relPath) {
  const name = relPath.split(/[\\/]/).pop().toLowerCase();
  if (name === '.env.example') return false;
  return name === '.env' || name.startsWith('.env.') || /\.(key|pem|p12|pfx|crt|cer)$/.test(name) || /^id_(rsa|ed25519|ecdsa)/.test(name);
}

/** 拍照问路预置照片可带的图片扩展名（server/data/photos，见 server/elder/photo.ts） */
export const PHOTO_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];

/** 带图片和署名文件的目录：photos/ 拍照问路的预置照片，memory/ 回忆短片的预置照片（server/memory/） */
export const PHOTO_DIRS = ['photos', 'memory'];

/**
 * 演示数据：server/data 下的 JSON 文件（含子目录），
 * 以及 photos/、memory/ 下的预置照片和署名文件 CREDITS.md（CC BY-SA 要求随图片保留署名）。
 */
export function isDatasetFile(relPath) {
  const p = relPath.split('\\').join('/').toLowerCase();
  if (p.endsWith('.json')) return true;
  const dir = PHOTO_DIRS.find((d) => p.startsWith(`${d}/`));
  if (!dir || p.slice(dir.length + 1).includes('/')) return false;
  return p === `${dir}/credits.md` || PHOTO_EXTENSIONS.some((ext) => p.endsWith(ext));
}

/** 语音识别小服务（scripts/asr-sidecar/，glibc 低于 2.32 的机器用）随包带的文件：只带本目录下的 .py、.sh、.txt，不带 __pycache__ 等 */
export function isAsrSidecarFile(name) {
  return !/[\\/]/.test(name) && /\.(py|sh|txt)$/i.test(name);
}

/** 本机地址的 custom-http 识别服务，也就是 scripts/asr-sidecar 小服务 */
export function isLocalAsrUrl(url) {
  try {
    return ['127.0.0.1', 'localhost'].includes(new URL(String(url)).hostname);
  } catch {
    return false;
  }
}

/**
 * 发布包要带的 SenseVoice 模型名（config/models.json 的 features.asr）：
 * sensevoice 用 asr.model；custom-http 指向本机小服务时小服务也用这个模型，带默认模型；其他提供方不带（返回 undefined）
 */
export function asrModelName(asr) {
  if (!asr) return DEFAULT_SENSEVOICE_MODEL;
  if (asr.provider === 'sensevoice') return asr.model ?? DEFAULT_SENSEVOICE_MODEL;
  if (asr.provider === 'custom-http' && isLocalAsrUrl(asr.options?.url)) return DEFAULT_SENSEVOICE_MODEL;
  return undefined;
}

/** 统一为 LF 换行（shell 脚本在 Linux 上遇到 CR 会出错） */
export function toLf(text) {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * 流式查找密钥：按块喂入数据，跨块边界也能找到。
 * 返回 { push(chunk) => 是否已找到 }。
 */
export function createSecretScanner(secret) {
  const needle = Buffer.from(secret, 'utf8');
  if (needle.length === 0) throw new Error('密钥为空');
  let tail = Buffer.alloc(0);
  let found = false;
  return {
    push(chunk) {
      if (found) return true;
      const buf = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk;
      if (buf.indexOf(needle) !== -1) {
        found = true;
        return true;
      }
      tail = Buffer.from(buf.subarray(Math.max(0, buf.length - (needle.length - 1))));
      return false;
    },
  };
}

/** 从 SHASUMS256.txt 里取某个文件的 SHA-256 */
export function findShasum(text, fileName) {
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (m && m[2] === fileName) return m[1].toLowerCase();
  }
  return undefined;
}

export function formatBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

// ---------------------------------------------------------------------------
// 文件操作
// ---------------------------------------------------------------------------

const log = (msg) => console.log(`[release] ${msg}`);
const warn = (msg) => console.warn(`[release] 警告：${msg}`);

function walkFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory()) walkFiles(f, out);
    else if (e.isFile()) out.push(f);
  }
  return out;
}

function dirSize(dir) {
  return walkFiles(dir).reduce((sum, f) => sum + statSync(f).size, 0);
}

function pathSize(p) {
  const st = statSync(p);
  return st.isDirectory() ? dirSize(p) : st.size;
}

/** 拷贝目录，filter 收到相对路径（用 / 分隔），返回 false 的文件跳过 */
function copyDir(src, dest, filter = () => true) {
  cpSync(src, dest, {
    recursive: true,
    filter: (s) => {
      const rel = relative(src, s).split(sep).join('/');
      if (rel === '') return true;
      return statSync(s).isDirectory() || filter(rel);
    },
  });
}

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10 * 60_000, ...options });
  if (r.error) throw new Error(`${cmd} 执行失败：${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 退出码 ${r.status}\n${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout;
}

/** Windows 上用系统自带的 bsdtar（C:\Windows\System32\tar.exe），避免 PATH 里的 GNU tar 把 C: 当成远程主机 */
function tarCommand() {
  if (process.platform === 'win32') {
    const sys = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sys)) return sys;
  }
  return 'tar';
}

/** 找出比 dist 新的源码文件（不含测试） */
function newerSources(root, refMs) {
  const result = [];
  for (const d of ['web', 'server', 'shared']) {
    const dir = join(root, d);
    if (!existsSync(dir)) continue;
    for (const f of walkFiles(dir)) {
      if (/\.test\.tsx?$/.test(f)) continue;
      if (statSync(f).mtimeMs > refMs) result.push(relative(root, f));
    }
  }
  return result;
}

function checkDist(root) {
  const required = ['dist/web/index.html', 'dist/web/child.html', 'dist/web/elder.html', 'dist/server/index.mjs', 'dist/server/smoke.mjs'];
  const missing = required.filter((f) => !existsSync(join(root, f)));
  if (missing.length > 0) throw new Error(`缺少构建产物：${missing.join('、')}。请先执行 npm run build`);
  const refMs = Math.min(...required.map((f) => statSync(join(root, f)).mtimeMs));
  const newer = newerSources(root, refMs);
  if (newer.length > 0) {
    warn(`有 ${newer.length} 个源码文件比 dist 新（如 ${newer.slice(0, 3).join('、')}），发布包里是旧的构建结果；需要时先执行 npm run build`);
  }
}

/** 读取 config/models.json 里语音识别用的 SenseVoice 模型名；用不到本地模型时返回 undefined */
function senseVoiceModelName(root) {
  const file = join(root, 'config', 'models.json');
  if (!existsSync(file)) return DEFAULT_SENSEVOICE_MODEL;
  const asr = JSON.parse(readFileSync(file, 'utf8'))?.features?.asr;
  if (asr?.provider === 'sensevoice' && asr.options?.modelDir) {
    warn(`config/models.json 的 asr.options.modelDir=${asr.options.modelDir}，发布包里的模型仍放在 models/${asr.model ?? DEFAULT_SENSEVOICE_MODEL}/`);
  }
  return asrModelName(asr);
}

/** 下载到临时文件，完成后移到目标位置；每 20MB 打印一次进度 */
async function download(url, dest, tmpDir) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length') ?? 0);
  const tmp = join(tmpDir, `${Date.now()}-${url.split('/').pop()}`);
  let got = 0;
  let next = 20 * 1024 ** 2;
  await pipeline(
    Readable.fromWeb(res.body),
    async function* progress(source) {
      for await (const chunk of source) {
        got += chunk.length;
        if (got >= next) {
          next += 20 * 1024 ** 2;
          log(`  已下载 ${formatBytes(got)}${total ? ` / ${formatBytes(total)}` : ''}`);
        }
        yield chunk;
      }
    },
    createWriteStream(tmp),
  );
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(tmp, dest);
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** npm pack 下载 linux-x64 平台包到临时目录，解压到发布包的 node_modules；不改项目的 node_modules 和 lockfile */
function addSherpaLinux(outDir, cacheDir, tmpDir) {
  const tgzName = `${SHERPA_LINUX_PACKAGE}-${SHERPA_VERSION}.tgz`;
  const cached = join(cacheDir, tgzName);
  if (existsSync(cached)) {
    log(`使用缓存的 ${tgzName}`);
  } else {
    log(`npm pack ${SHERPA_LINUX_PACKAGE}@${SHERPA_VERSION}（下载到 ${relative(process.cwd(), tmpDir)}）`);
    const packDir = join(tmpDir, 'npm-pack');
    mkdirSync(packDir, { recursive: true });
    // 在临时目录里执行，tgz 落在当前目录；参数全是常量。Windows 上 npm 是 npm.cmd，需要经过 shell
    const cmd = `npm pack ${SHERPA_LINUX_PACKAGE}@${SHERPA_VERSION} --pack-destination . --ignore-scripts --silent`;
    if (process.platform === 'win32') run(cmd, [], { cwd: packDir, shell: true });
    else run('npm', cmd.split(' ').slice(1), { cwd: packDir });
    const tgz = join(packDir, tgzName);
    if (!existsSync(tgz)) throw new Error(`npm pack 没有生成 ${tgzName}`);
    mkdirSync(cacheDir, { recursive: true });
    renameSync(tgz, cached);
  }
  const dest = join(outDir, 'node_modules', SHERPA_LINUX_PACKAGE);
  mkdirSync(dest, { recursive: true });
  run(tarCommand(), ['-xzf', cached, '-C', dest, '--strip-components=1']);
  const pkg = JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8'));
  if (pkg.version !== SHERPA_VERSION) throw new Error(`${SHERPA_LINUX_PACKAGE} 版本是 ${pkg.version}，需要 ${SHERPA_VERSION}`);
  if (!existsSync(join(dest, 'sherpa-onnx.node'))) throw new Error(`${SHERPA_LINUX_PACKAGE} 里没有 sherpa-onnx.node`);
  const libs = readdirSync(dest).filter((f) => f.endsWith('.node') || /\.so(\.|$)/.test(f));
  log(`${SHERPA_LINUX_PACKAGE}@${pkg.version}：${libs.join('、')}`);
}

/** 下载与本机同版本的 Node.js linux-x64 官方二进制，只放 bin/node 和 LICENSE 到 runtime/node/；失败时返回 undefined */
async function addNodeRuntime(outDir, cacheDir, tmpDir) {
  const version = process.version;
  const base = `node-${version}-linux-x64`;
  const fileName = `${base}.tar.xz`;
  const cached = join(cacheDir, fileName);
  try {
    if (Number(version.slice(1).split('.')[0]) !== 22) warn(`本机 Node.js 是 ${version}，不是 22 系列，仍按本机版本下载`);
    let expected;
    try {
      const res = await fetch(`${NODE_DIST_BASE}/${version}/SHASUMS256.txt`, { signal: AbortSignal.timeout(60_000) });
      if (res.ok) expected = findShasum(await res.text(), fileName);
    } catch (err) {
      warn(`获取 SHASUMS256.txt 失败（${err.message}）`);
    }
    if (!existsSync(cached)) {
      log(`下载 ${NODE_DIST_BASE}/${version}/${fileName}`);
      await download(`${NODE_DIST_BASE}/${version}/${fileName}`, cached, tmpDir);
    } else {
      log(`使用缓存的 ${fileName}`);
    }
    if (expected) {
      const actual = await sha256File(cached);
      if (actual !== expected) {
        rmSync(cached, { force: true });
        throw new Error(`${fileName} 的 SHA-256 不匹配，已删除缓存，请重新打包`);
      }
      log(`${fileName} SHA-256 校验通过`);
    } else {
      warn(`没有拿到 ${fileName} 的 SHA-256，跳过校验`);
    }
    const extractDir = join(tmpDir, 'node');
    mkdirSync(extractDir, { recursive: true });
    run(tarCommand(), ['-xJf', cached, '-C', extractDir, `${base}/bin/node`, `${base}/LICENSE`]);
    const dest = join(outDir, 'runtime', 'node');
    mkdirSync(join(dest, 'bin'), { recursive: true });
    copyFileSync(join(extractDir, base, 'bin', 'node'), join(dest, 'bin', 'node'));
    copyFileSync(join(extractDir, base, 'LICENSE'), join(dest, 'LICENSE'));
    writeFileSync(join(dest, 'VERSION'), `${version}\n`);
    return version;
  } catch (err) {
    warn(
      `没能带上 Node.js ${version}（${err.message}）。继续打包；虚拟机上需要自己安装 Node.js 22.12 及以上，` +
        `或手动下载 ${fileName} 放到 release/.cache/ 后重新打包`,
    );
    rmSync(join(outDir, 'runtime'), { recursive: true, force: true });
    return undefined;
  }
}

/** 本机 .env 和进程环境里的 OPENAI_API_KEY（只用于比对，不打印） */
function collectSecrets(root) {
  const values = new Set();
  const envFile = join(root, '.env');
  if (existsSync(envFile)) values.add(readEnvValue(readFileSync(envFile, 'utf8'), 'OPENAI_API_KEY'));
  if (process.env.OPENAI_API_KEY) values.add(process.env.OPENAI_API_KEY.trim());
  values.delete('');
  const result = [];
  for (const v of values) {
    if (v.length < MIN_SECRET_LENGTH) warn(`OPENAI_API_KEY 少于 ${MIN_SECRET_LENGTH} 个字符，不做比对`);
    else result.push(v);
  }
  return result;
}

/** 返回含有密钥的文件（相对路径）；没有时返回 undefined */
async function findSecretIn(dir, secrets) {
  for (const f of walkFiles(dir)) {
    const scanners = secrets.map(createSecretScanner);
    for await (const chunk of createReadStream(f, { highWaterMark: 1024 * 1024 })) {
      if (scanners.some((s) => s.push(chunk))) return relative(dir, f);
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const root = fileURLToPath(new URL('..', import.meta.url));
  checkDist(root);
  checkDemoAssets(root);

  const name = `xiaoxing-${formatStamp(new Date())}`;
  const releaseDir = join(root, 'release');
  const outDir = join(releaseDir, name);
  const tarFile = join(releaseDir, `${name}.tar.gz`);
  const cacheDir = join(releaseDir, '.cache');
  const tmpDir = join(releaseDir, `.tmp-${name}`);
  for (const p of [outDir, tarFile, tmpDir]) rmSync(p, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  log(`打包到 ${relative(root, outDir)}`);

  const removePackage = () => {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(tarFile, { force: true });
  };

  let nodeVersion;
  try {
    // 构建结果、配置、演示数据（服务运行时从 {根目录}/server/data 读取）
    copyDir(join(root, 'dist'), join(outDir, 'dist'));
    copyDir(join(root, 'config'), join(outDir, 'config'), (rel) => {
      if (isSecretLikeFile(rel)) {
        warn(`跳过 config/${rel}（像是密钥或证书）`);
        return false;
      }
      return true;
    });
    copyDir(join(root, 'server', 'data'), join(outDir, 'server', 'data'), isDatasetFile);

    // 运行时数据：只带方言改写缓存和语音缓存；状态、媒体文件和证书在虚拟机上重新生成
    const dataOut = join(outDir, 'data');
    mkdirSync(dataOut, { recursive: true });
    const dialectCache = join(root, 'data', 'dialect-cache.json');
    if (existsSync(dialectCache)) copyFileSync(dialectCache, join(dataOut, 'dialect-cache.json'));
    else warn('没有 data/dialect-cache.json，虚拟机上第一次生成行程卡时会调用模型改写');
    const ttsCache = join(root, 'data', 'tts-cache');
    if (existsSync(ttsCache)) copyDir(ttsCache, join(dataOut, 'tts-cache'), (rel) => rel.toLowerCase().endsWith('.mp3'));
    else warn('没有 data/tts-cache/，虚拟机上播报时需要访问微软语音服务');

    // SenseVoice 模型：只带服务加载的文件
    const modelName = senseVoiceModelName(root);
    if (modelName) {
      const src = join(root, 'models', modelName);
      const missing = SENSEVOICE_FILES.filter((f) => !existsSync(join(src, f)) || statSync(join(src, f)).size === 0);
      if (missing.length > 0) throw new Error(`缺少 SenseVoice 模型文件 models/${modelName}/${missing.join('、')}，请先执行 npm run models`);
      mkdirSync(join(outDir, 'models', modelName, 'test_wavs'), { recursive: true });
      for (const f of SENSEVOICE_FILES) copyFileSync(join(src, f), join(outDir, 'models', modelName, f));
      for (const f of SMOKE_WAVS) {
        if (existsSync(join(src, f))) copyFileSync(join(src, f), join(outDir, 'models', modelName, f));
        else warn(`没有 models/${modelName}/${f}，虚拟机上冒烟脚本的识别一步会失败`);
      }
    } else {
      warn('config/models.json 的语音识别不是 sensevoice，不带模型');
    }

    // 运行时依赖：esbuild 的 external 里只有 sherpa-onnx-node 需要随包携带；
    // bufferutil、utf-8-validate 是 ws 的可选依赖（缺少时 ws 自动用 JS 实现），本机也没有安装，不带
    const sherpaJs = join(root, 'node_modules', SHERPA_JS_PACKAGE);
    if (!existsSync(join(sherpaJs, 'package.json'))) throw new Error(`没有 node_modules/${SHERPA_JS_PACKAGE}，请先执行 npm install`);
    copyDir(sherpaJs, join(outDir, 'node_modules', SHERPA_JS_PACKAGE));
    addSherpaLinux(outDir, cacheDir, tmpDir);

    // 脚本和说明
    mkdirSync(join(outDir, 'scripts'), { recursive: true });
    for (const f of ['start.sh', 'stop.sh']) {
      const text = readFileSync(join(root, 'scripts', f), 'utf8');
      if (text.includes('\r')) warn(`scripts/${f} 含 CR，已在发布包里转换为 LF`);
      writeFileSync(join(outDir, 'scripts', f), toLf(text), { mode: 0o755 });
    }
    // 语音识别小服务：start.sh 在 asr 指向本机 custom-http 时一起拉起（见 DEPLOY.md）；脚本统一为 LF
    const sidecarSrc = join(root, 'scripts', 'asr-sidecar');
    if (existsSync(sidecarSrc)) {
      const sidecarOut = join(outDir, 'scripts', 'asr-sidecar');
      mkdirSync(sidecarOut, { recursive: true });
      const files = readdirSync(sidecarSrc, { withFileTypes: true }).filter((e) => e.isFile() && isAsrSidecarFile(e.name));
      for (const e of files) {
        const text = readFileSync(join(sidecarSrc, e.name), 'utf8');
        writeFileSync(join(sidecarOut, e.name), toLf(text), { mode: /\.(sh|py)$/.test(e.name) ? 0o755 : 0o644 });
      }
      log(`scripts/asr-sidecar/：${files.map((e) => e.name).join('、')}`);
    }
    writeFileSync(join(outDir, '.env.example'), sanitizeEnvExample(readFileSync(join(root, '.env.example'), 'utf8')));
    copyFileSync(join(root, 'DEPLOY.md'), join(outDir, 'DEPLOY.md'));
    copyFileSync(join(root, 'README.md'), join(outDir, 'README.md'));
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const releasePkg = {
      name: pkg.name,
      version: pkg.version,
      private: true,
      description: pkg.description,
      engines: pkg.engines,
      scripts: { start: 'node dist/server/index.mjs', smoke: 'node dist/server/smoke.mjs' },
      dependencies: { [SHERPA_JS_PACKAGE]: SHERPA_VERSION },
    };
    writeFileSync(join(outDir, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`);

    if (opts.withNode) nodeVersion = await addNodeRuntime(outDir, cacheDir, tmpDir);

    // 打包
    log(`tar -czf ${relative(root, tarFile)}`);
    run(tarCommand(), ['-czf', tarFile, '-C', releaseDir, name], { timeout: 15 * 60_000 });

    // 检查密钥
    const secrets = collectSecrets(root);
    if (secrets.length === 0) {
      warn('本机没有配置 OPENAI_API_KEY，跳过密钥比对');
    } else {
      const hit = await findSecretIn(outDir, secrets);
      if (hit) {
        removePackage();
        throw new Error(`发布包里的 ${hit} 含有 OPENAI_API_KEY 的值，已删除这个包。请检查后重新打包`);
      }
      log('已扫描全部文件，不含 OPENAI_API_KEY 的值');
    }
  } catch (err) {
    // 半成品没有用，连同 tar.gz 一起删掉
    removePackage();
    throw err;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 汇总
  console.log('');
  log(`发布包：${tarFile}（${formatBytes(statSync(tarFile).size)}）`);
  log(`目录：${outDir}（解压后 ${formatBytes(dirSize(outDir))}）`);
  log(`Node.js：${nodeVersion ? `已带 ${nodeVersion}（runtime/node/bin/node）` : '未带，虚拟机上需要 Node.js 22.12 及以上'}`);
  log('顶层内容：');
  const entries = readdirSync(outDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const p = join(outDir, e.name);
    const sub = e.isDirectory() ? `  [${readdirSync(p).sort().join(', ')}]` : '';
    log(`  ${e.isDirectory() ? `${e.name}/` : e.name}  ${formatBytes(pathSize(p))}${sub}`);
  }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`[release] 失败：${err.message}`);
    process.exit(1);
  });
}
