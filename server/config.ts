// 服务端配置：读取 .env 和 config/models.json。密钥只留在服务端，不写入状态，不下发浏览器。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const DEFAULT_OPENAI_BASE_URL = 'http://sub2api.chitucao.top/v1';
export const DEFAULT_HTTP_PORT = 8080;
export const DEFAULT_HTTPS_PORT = 8443;
export const DEFAULT_DATA_DIR = './data';
export const DEFAULT_MODELS_CONFIG = './config/models.json';

/**
 * 解析 .env 文本，返回键值对。纯函数，不读写 process.env。
 * 支持：空行和 # 注释、可选的 export 前缀、单双引号包裹的值、未加引号值后面的 # 行内注释、
 * CRLF 换行和 UTF-8 BOM。双引号内支持 \n、\r、\t、\"、\\ 转义；单引号内按原样保留。
 * 不合法的行（没有等号或键名不合法）直接忽略；同名键以最后一次为准。
 */
export function parseEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice('export '.length).trimStart() : line;
    const eq = body.indexOf('=');
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) continue;
    result[key] = parseEnvValue(body.slice(eq + 1).trim());
  }
  return result;
}

function parseEnvValue(raw: string): string {
  if (raw.startsWith("'")) {
    const end = raw.indexOf("'", 1);
    if (end > 0) return raw.slice(1, end);
  } else if (raw.startsWith('"')) {
    // 找到第一个未转义的结束引号
    for (let i = 1; i < raw.length; i += 1) {
      if (raw[i] === '\\') {
        i += 1;
        continue;
      }
      if (raw[i] === '"') return unescapeDouble(raw.slice(1, i));
    }
  }
  // 未加引号（或引号没有闭合）：去掉空白加 # 开头的行内注释
  const hash = raw.search(/\s#/);
  return (hash >= 0 ? raw.slice(0, hash) : raw).trim();
}

function unescapeDouble(s: string): string {
  return s.replace(/\\([nrt"\\])/g, (_m, c: string) => {
    switch (c) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      default:
        return c;
    }
  });
}

// ---------------------------------------------------------------------------
// 按功能配置模型（config/models.json）
// ---------------------------------------------------------------------------

export const FEATURE_KEYS = ['planner', 'dialect', 'elderQa', 'helpCard', 'vision', 'asr', 'tts', 'image'] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

const ReasoningEffort = z.enum(['minimal', 'low', 'medium', 'high']);

/** 文本类功能：规划、方言改写、长辈问答、求助卡、拍照问路 */
const TextFeatureSchema = z.strictObject({
  model: z.string().min(1),
  api: z.enum(['responses', 'chat']).default('responses'),
  reasoningEffort: ReasoningEffort.optional(),
  stream: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

/** 图像生成（P1 回忆短片封面） */
const ImageFeatureSchema = z.strictObject({
  model: z.string().min(1),
  api: z.literal('images').default('images'),
  timeoutMs: z.number().int().positive().optional(),
});

/** 语音识别：本地 SenseVoice、浏览器自带或自定义 HTTP 服务 */
const AsrFeatureSchema = z.strictObject({
  provider: z.enum(['sensevoice', 'browser', 'custom-http']),
  model: z.string().min(1).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

/** 语音合成：微软在线神经语音、浏览器自带或自定义 HTTP 服务；voices 按方言代码配置声音 */
const TtsFeatureSchema = z.strictObject({
  provider: z.enum(['edge', 'browser', 'custom-http']),
  voices: z.record(z.string(), z.string().min(1)).optional(),
  rate: z.string().regex(/^[+-]\d{1,3}%$/, '语速格式应为 -20% 这样的百分比').optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

export const ModelsConfigSchema = z.strictObject({
  features: z
    .strictObject({
      planner: TextFeatureSchema.optional(),
      dialect: TextFeatureSchema.optional(),
      elderQa: TextFeatureSchema.optional(),
      helpCard: TextFeatureSchema.optional(),
      vision: TextFeatureSchema.optional(),
      asr: AsrFeatureSchema.optional(),
      tts: TtsFeatureSchema.optional(),
      image: ImageFeatureSchema.optional(),
    })
    .default({}),
});

export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;
export type TextFeatureConfig = z.infer<typeof TextFeatureSchema>;
export type ImageFeatureConfig = z.infer<typeof ImageFeatureSchema>;
export type AsrFeatureConfig = z.infer<typeof AsrFeatureSchema>;
export type TtsFeatureConfig = z.infer<typeof TtsFeatureSchema>;

/** 内置默认值：配置文件没写某个功能时使用（解析顺序：临时选择 → 配置文件 → 内置默认值） */
export const DEFAULT_FEATURES: Required<ModelsConfig['features']> = {
  planner: { model: 'gpt-6.1-sol', api: 'responses', stream: true },
  dialect: { model: 'gpt-6.1-sol', api: 'responses', reasoningEffort: 'low' },
  elderQa: { model: 'gpt-6.1-sol', api: 'responses', reasoningEffort: 'low' },
  helpCard: { model: 'gpt-6.1-sol', api: 'responses', reasoningEffort: 'low' },
  vision: { model: 'gpt-6.1-sol', api: 'responses', reasoningEffort: 'low' },
  asr: { provider: 'sensevoice', model: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8' },
  tts: { provider: 'edge', voices: { yue: 'zh-HK-HiuGaaiNeural', cmn: 'zh-CN-XiaoxiaoNeural' }, rate: '-20%' },
  image: { model: 'gpt-image-2', api: 'images' },
};

/** 解析 models.json 文本；JSON 或结构不合法时抛出带说明的错误 */
export function parseModelsConfig(text: string, source = 'config/models.json'): ModelsConfig {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`${source} 不是合法的 JSON：${(err as Error).message}`);
  }
  const parsed = ModelsConfigSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`${source} 格式不正确：\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// 应用配置
// ---------------------------------------------------------------------------

export interface AppConfig {
  rootDir: string;
  openaiBaseUrl: string;
  /** 只在服务端使用；日志里用 describeConfig 打码 */
  openaiApiKey: string;
  httpPort: number;
  httpsPort: number;
  dataDir: string;
  webDir: string;
  modelsConfigPath: string;
  /** TLS_CERT_FILE、TLS_KEY_FILE：自备证书；没有配置时使用 {dataDir}/certs 下的自签名证书 */
  tlsCertFile?: string;
  tlsKeyFile?: string;
  /** TLS_HOSTS：自签名证书额外包含的主机名或 IP（逗号分隔） */
  tlsHosts: string[];
}

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  return [...new Set(value.split(',').map((s) => s.trim()).filter((s) => s !== ''))];
}

function parsePort(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${name} 必须是 1～65535 之间的整数，当前为 "${value}"`);
  }
  return n;
}

function resolvePath(rootDir: string, value: string | undefined, fallback: string): string {
  const p = value && value.trim() !== '' ? value.trim() : fallback;
  return isAbsolute(p) ? p : resolve(rootDir, p);
}

/** 根据环境变量键值对得到应用配置。纯函数，便于测试。 */
export function resolveAppConfig(env: Record<string, string | undefined>, rootDir: string): AppConfig {
  const baseUrl = (env.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
  return {
    rootDir,
    openaiBaseUrl: baseUrl,
    openaiApiKey: env.OPENAI_API_KEY?.trim() ?? '',
    httpPort: parsePort('HTTP_PORT', env.HTTP_PORT, DEFAULT_HTTP_PORT),
    httpsPort: parsePort('HTTPS_PORT', env.HTTPS_PORT, DEFAULT_HTTPS_PORT),
    dataDir: resolvePath(rootDir, env.DATA_DIR, DEFAULT_DATA_DIR),
    webDir: resolvePath(rootDir, env.WEB_DIR, './dist/web'),
    modelsConfigPath: resolvePath(rootDir, env.MODELS_CONFIG, DEFAULT_MODELS_CONFIG),
    ...(env.TLS_CERT_FILE?.trim() ? { tlsCertFile: resolvePath(rootDir, env.TLS_CERT_FILE, '') } : {}),
    ...(env.TLS_KEY_FILE?.trim() ? { tlsKeyFile: resolvePath(rootDir, env.TLS_KEY_FILE, '') } : {}),
    tlsHosts: parseList(env.TLS_HOSTS),
  };
}

/** 启动日志用：密钥只显示是否已配置 */
export function describeConfig(config: AppConfig): Record<string, string | number> {
  return {
    rootDir: config.rootDir,
    openaiBaseUrl: config.openaiBaseUrl,
    openaiApiKey: config.openaiApiKey ? '已配置' : '未配置',
    httpPort: config.httpPort,
    httpsPort: config.httpsPort,
    dataDir: config.dataDir,
    webDir: config.webDir,
    modelsConfigPath: config.modelsConfigPath,
    tls: config.tlsCertFile && config.tlsKeyFile ? '自备证书' : '自签名证书',
    tlsHosts: config.tlsHosts.join(',') || '无',
  };
}

/**
 * 找到项目根目录：从当前文件所在目录往上找包含 config/models.json 的目录。
 * 开发时当前文件在 server/，打包后在 dist/server/，发布包里结构相同。找不到时用当前工作目录。
 */
export function findRootDir(startDir = dirname(fileURLToPath(import.meta.url))): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'config', 'models.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

export interface LoadedConfig {
  app: AppConfig;
  models: ModelsConfig;
  /** 密钥来自哪里，只用于启动日志排查 */
  apiKeySource: '.env' | '环境变量' | '未配置';
}

/**
 * 读取 .env 和 models.json。进程环境变量优先于 .env 文件（便于在虚拟机上临时覆盖）。
 * .env 不存在时只用进程环境变量；models.json 不存在时使用内置默认值。
 */
export function loadConfig(options: { rootDir?: string; env?: NodeJS.ProcessEnv } = {}): LoadedConfig {
  const rootDir = options.rootDir ?? process.env.XIAOXING_ROOT ?? findRootDir();
  const envFile = join(rootDir, '.env');
  const fileEnv = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
  const processEnv = options.env ?? process.env;
  const merged: Record<string, string | undefined> = { ...fileEnv };
  for (const [k, v] of Object.entries(processEnv)) {
    if (v !== undefined && v !== '') merged[k] = v;
  }
  const app = resolveAppConfig(merged, rootDir);
  const models = existsSync(app.modelsConfigPath)
    ? parseModelsConfig(readFileSync(app.modelsConfigPath, 'utf8'), app.modelsConfigPath)
    : ModelsConfigSchema.parse({});
  const apiKeySource = processEnv.OPENAI_API_KEY ? '环境变量' : fileEnv.OPENAI_API_KEY ? '.env' : '未配置';
  return { app, models, apiKeySource };
}
