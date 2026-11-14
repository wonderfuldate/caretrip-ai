// 冒烟脚本（需求 21.4、21.7）：用真实的中转站、微软在线语音和本地 SenseVoice 跑一遍关键链路，记录每一步的耗时。
//   1. 配置检查  2. 模型列表  3. 规划模型函数调用  4. 方言改写  5. 粤语合成  6. 粤语识别（再识别一段普通话）
//
// 运行：
//   npm run smoke                开发环境（tsx scripts/smoke.ts）
//   npm run smoke:dist           构建产物或发布包（node dist/server/smoke.mjs，由 scripts/build-server.mjs 打包）
//   加 --quick 跳过第 3、4 步，只测连通性：npm run smoke -- --quick、node dist/server/smoke.mjs --quick
//
// 任一步失败都继续后面的步骤；退出码是失败的步数，全部通过为 0。密钥只显示是否已配置。
// 项目根目录、.env、config/models.json 和 models/ 的定位与服务端相同（server/config.ts 的 findRootDir、loadConfig）：
// 打包后脚本在 dist/server/ 下，从那里往上找包含 config/models.json 的目录；也可以用 XIAOXING_ROOT 指定。
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  createModelGateway,
  redactSecret,
  type FunctionCall,
  type FunctionTool,
  type GatewayStreamEvent,
  type InputItem,
  type ModelGateway,
  type ResolvedModel,
  type ResponsesResult,
} from '../server/ai';
import { DEFAULT_FEATURES, loadConfig, type FeatureKey, type LoadedConfig } from '../server/config';
import { createSpeechService, type SpeechCallRecord, type SpeechService } from '../server/speech/index';
import { defaultSenseVoiceModelDir, SENSEVOICE_MODEL_DIR_NAME } from '../server/speech/sensevoice';
import { decodeWav } from '../shared/wav';

const USAGE = `用法：npm run smoke [-- --quick]   或   node dist/server/smoke.mjs [--quick]
  --quick   跳过规划模型函数调用和方言改写（第 3、4 步），只测连通性
退出码为失败的步数，全部通过为 0。`;

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

/** 终端里占两格的字符：中日韩文字、全角符号；BMP 以外（如 emoji）也按两格算 */
const WIDE_CHAR = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u;

function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += WIDE_CHAR.test(ch) || (ch.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
  return w;
}

function pad(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - textWidth(s)));
}

/** 按显示宽度对齐的多列文字 */
function formatTable(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, textWidth(cell))));
  return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : pad(cell, widths[i]))).join('  ').trimEnd());
}

function formatMs(ms: number): string {
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
}

/** 把一串名字按宽度折行 */
function wrapList(items: string[], maxWidth = 96): string[] {
  const lines: string[] = [];
  let line = '';
  for (const item of items) {
    const next = line ? `${line}, ${item}` : item;
    if (line && textWidth(next) > maxWidth) {
      lines.push(`${line},`);
      line = item;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

const INDENT = '    ';
const LABEL_WIDTH = 18;

interface StepIo {
  line(text?: string): void;
  /** 对齐的“标签  内容”行 */
  kv(label: string, value: string): void;
  table(rows: string[][]): void;
  /** 不影响结果的提醒 */
  warn(text: string): void;
}

const io: StepIo = {
  line: (text = '') => console.log(`${INDENT}${text}`),
  kv: (label, value) => console.log(`${INDENT}${pad(label, Math.max(LABEL_WIDTH, textWidth(label) + 2))}${value}`),
  table: (rows) => {
    for (const l of formatTable(rows)) console.log(`${INDENT}  ${l}`);
  },
  warn: (text) => console.log(`${INDENT}! ${text}`),
};

// ---------------------------------------------------------------------------
// 步骤
// ---------------------------------------------------------------------------

type StepStatus = 'pass' | 'fail' | 'skip';

interface StepResult {
  no: number;
  title: string;
  status: StepStatus;
  ms: number;
  note: string;
}

/** 在步骤里抛出表示跳过（不算失败） */
class SkipStep extends Error {}

const results: StepResult[] = [];
let apiKey = '';

function errorMessage(err: unknown): string {
  let msg = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  if (cause instanceof Error && cause.message && !msg.includes(cause.message)) msg += `（${cause.message}）`;
  return redactSecret(msg, apiKey);
}

async function runStep(no: number, title: string, fn: () => Promise<string | void>): Promise<void> {
  console.log(`\n[${no}] ${title}`);
  const started = Date.now();
  let status: StepStatus = 'pass';
  let note = '';
  try {
    note = (await fn()) ?? '';
  } catch (err) {
    status = err instanceof SkipStep ? 'skip' : 'fail';
    note = errorMessage(err);
  }
  const ms = Date.now() - started;
  const mark = { pass: '✓ 通过', fail: '✗ 失败', skip: '- 跳过' }[status];
  console.log(`${INDENT}${mark}  ${formatMs(ms)}${note ? `  ${note}` : ''}`);
  results.push({ no, title, status, ms, note });
}

// ---------------------------------------------------------------------------
// 运行时对象（第 1 步创建；创建失败时后面的步骤直接报错）
// ---------------------------------------------------------------------------

let loaded: LoadedConfig | undefined;
let gateway: ModelGateway | undefined;
let speech: SpeechService | undefined;
const speechCalls: SpeechCallRecord[] = [];

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what}没有创建（第 1 步读取配置失败）`);
  return value;
}

const FEATURE_LABELS: Record<FeatureKey, string> = {
  planner: '行程规划',
  dialect: '方言改写',
  elderQa: '长辈问答',
  helpCard: '求助卡与翻译',
  vision: '图像识别',
  asr: '语音识别',
  tts: '语音合成',
  image: '图像生成',
};

const SOURCE_LABELS = { override: '临时选择', config: '配置文件', default: '内置默认' } as const;

function describeFeature(r: ResolvedModel, sp: SpeechService): string[] {
  const name = `${r.feature} ${FEATURE_LABELS[r.feature]}`;
  const source = SOURCE_LABELS[r.source];
  switch (r.kind) {
    case 'text': {
      const opts = [r.api, r.stream ? '流式' : '', r.reasoningEffort ? `推理 ${r.reasoningEffort}` : '', `超时 ${r.timeoutMs / 1000} 秒`];
      return [name, r.model, opts.filter(Boolean).join('，'), source];
    }
    case 'image':
      return [name, r.model, `${r.api}，超时 ${r.timeoutMs / 1000} 秒`, source];
    case 'asr':
      return [name, r.provider, r.model ?? '', source];
    case 'tts': {
      const d = sp.describe().tts;
      const voices = Object.entries(d.voices).map(([k, v]) => `${k} ${v}`);
      return [name, r.provider, r.provider === 'browser' ? '浏览器朗读' : [...voices, `语速 ${d.rate}`].join('，'), source];
    }
  }
}

/** 识别模型目录，与 SpeechService 的取法一致：asr.options.modelDir，否则 {根目录}/models/{asr.model} */
function asrModelDir(config: LoadedConfig): string {
  const asr = config.models.features.asr ?? DEFAULT_FEATURES.asr;
  const dir = asr.options?.modelDir;
  return typeof dir === 'string' && dir.trim() !== ''
    ? dir.trim()
    : defaultSenseVoiceModelDir(config.app.rootDir, asr.model ?? SENSEVOICE_MODEL_DIR_NAME);
}

// ---------------------------------------------------------------------------
// 第 3 步用的只读工具：固定返回两趟车
// ---------------------------------------------------------------------------

const SEARCH_TRAINS_TOOL: FunctionTool = {
  type: 'function',
  name: 'search_trains',
  description: '查询某天两个车站之间的高铁车次、时刻和票价（只读，不会下单）',
  parameters: {
    type: 'object',
    properties: {
      from: { type: 'string', description: '出发车站，如 广州南' },
      to: { type: 'string', description: '到达车站，如 北京西' },
      date: { type: 'string', description: '出发日期，YYYY-MM-DD' },
    },
    required: ['from', 'to', 'date'],
    additionalProperties: false,
  },
};

const FIXED_TRAINS = [
  { trainNo: 'G80', from: '广州南', to: '北京西', depart: '08:00', arrive: '16:24', duration: '8小时24分', secondClass: 862, firstClass: 1380 },
  { trainNo: 'G66', from: '广州南', to: '北京西', depart: '10:00', arrive: '19:10', duration: '9小时10分', secondClass: 862, firstClass: 1380 },
];

function runSearchTrains(call: FunctionCall): string {
  if (call.name !== SEARCH_TRAINS_TOOL.name) return JSON.stringify({ error: `没有这个工具：${call.name}` });
  const args = (call.parsedArguments ?? {}) as { date?: unknown };
  return JSON.stringify({ date: typeof args.date === 'string' ? args.date : '2026-11-05', trains: FIXED_TRAINS });
}

const PLANNER_DEVELOPER =
  '你是行程规划助手。查询车次必须调用 search_trains 工具，不能凭空编造车次。' +
  '拿到查询结果后不要再调用工具，用一句中文告诉用户推荐哪一趟车、几点出发、几点到达。';
const PLANNER_USER = '帮我查一下 2026-11-05 从广州南到北京西的高铁。爸妈不想太早起床，推荐一趟。';

/** 记录一次流式调用的事件时间 */
function eventTracker(): { onEvent: (e: GatewayStreamEvent) => void; summary: () => string } {
  const started = Date.now();
  let first = 0;
  const notes: string[] = [];
  return {
    onEvent: (e) => {
      if (!first) first = Date.now() - started;
      if (e.type === 'function_call.start') notes.push(`${formatMs(Date.now() - started)} 开始调用 ${e.name}`);
      else if (e.type === 'fallback') notes.push(`流式失败，改用非流式：${e.reason}`);
    },
    summary: () => [first ? `首个事件 ${formatMs(first)}` : '', ...notes].filter(Boolean).join('，'),
  };
}

function usageText(r: ResponsesResult): string {
  const u = r.usage;
  if (!u) return '';
  return `token 输入 ${u.inputTokens ?? '?'} / 输出 ${u.outputTokens ?? '?'}`;
}

function callDetail(r: ResponsesResult, tracker: ReturnType<typeof eventTracker>): string {
  const mode = r.streamed ? '流式' : r.fallback ? '非流式（流式失败后重试）' : '非流式';
  return [formatMs(r.ms), mode, tracker.summary(), usageText(r)].filter(Boolean).join('，');
}

// ---------------------------------------------------------------------------
// 第 4 步：方言改写
// ---------------------------------------------------------------------------

const DIALECT_DEVELOPER =
  '把用户给的普通话改写成广州话（粤语）口语，语气亲切自然，像子女跟爸妈说话。' +
  '用简体字书写，不要用繁体字。只输出改写后的句子，不要加引号、解释或拼音。';
const DIALECT_INPUT = '妈妈，再过一个小时就要出门去高铁站了，记得带身份证和降压药。';
/** 常见的粤语口语用字，用来粗略判断是不是改成了粤语 */
const CANTONESE_MARKERS = ['嘅', '咗', '啲', '喺', '唔', '嚟', '佢', '咁', '冇', '睇', '攞', '嘢', '咩', '嗰', '仲', '埋', '而家', '记住', '听日', '同埋', '㗎', '噉', '俾', '畀', '晒', '啱', '揾', '搵', '喇', '啦'];
/** 常见的繁体字（简体里不用），出现说明没按要求用简体字 */
const TRADITIONAL_CHARS = '們個時車記帶證藥還這點鐘門開說話會與從後裡裏過鐵廣東邊嗎媽爸鬆輕準備';

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const quick = args.includes('--quick');
  const unknown = args.filter((a) => a !== '--quick');
  const startedAt = Date.now();

  console.log(`孝行冒烟测试  ${new Date().toLocaleString('zh-CN', { hour12: false })}${quick ? '  --quick：跳过第 3、4 步' : ''}`);
  if (unknown.length > 0) console.log(`${INDENT}! 忽略不认识的参数：${unknown.join(' ')}`);

  await runStep(1, '配置检查', async () => {
    io.kv('运行环境', `Node ${process.version}，${process.platform}-${process.arch}`);
    const config = loadConfig();
    loaded = config;
    apiKey = config.app.openaiApiKey;
    const { app } = config;
    const envFile = join(app.rootDir, '.env');
    io.kv('项目根目录', app.rootDir);
    io.kv('.env', existsSync(envFile) ? envFile : '不存在（只用进程环境变量）');
    io.kv('模型配置', existsSync(app.modelsConfigPath) ? app.modelsConfigPath : `${app.modelsConfigPath}（不存在，使用内置默认值）`);
    io.kv('数据目录', app.dataDir);
    io.kv('OPENAI_BASE_URL', app.openaiBaseUrl);
    io.kv('OPENAI_API_KEY', app.openaiApiKey ? `已配置（来自 ${config.apiKeySource}）` : '未配置');

    gateway = createModelGateway(config, {
      logger: {
        // 模型列表相关的提醒由第 2 步自己报告，这里只转发其他提醒
        warn: (msg: string) => {
          if (!/可用模型列表|获取模型列表失败/.test(msg)) io.warn(msg.replace(/^\[xiaoxing\]\s*/, ''));
        },
      },
    });
    speech = createSpeechService(config, {
      onCall: (r) => speechCalls.push(r),
      logger: { warn: (msg: string) => io.warn(msg) },
    });

    io.line('各功能使用的模型或提供方：');
    io.table([['功能', '模型或提供方', '设置', '来源'], ...gateway.resolveAll().map((r) => describeFeature(r, need(speech, '语音服务')))]);
    const asr = speech.describe().asr;
    if (asr.provider === 'sensevoice') {
      io.kv('识别模型目录', `${asrModelDir(config)}（${asr.modelReady ? '模型文件已就位' : '缺少 model.int8.onnx 或 tokens.txt，请运行 npm run models'}）`);
    }
    if (!app.openaiApiKey) throw new Error('没有配置 OPENAI_API_KEY（写在 .env 或环境变量里）');
    return `中转站 ${app.openaiBaseUrl}，密钥已配置`;
  });

  await runStep(2, '模型列表', async () => {
    const gw = need(gateway, '模型网关');
    const info = await gw.refreshModels();
    if (info.error) throw new Error(`获取模型列表失败：${info.error}`);
    const models = info.models ?? [];
    io.kv('可用模型', `${models.length} 个`);
    for (const l of wrapList(models)) io.line(`  ${l}`);

    // 文本和图像功能配置的模型都要在列表里（需求 21.4）
    const used = new Map<string, { features: string[]; available: boolean | undefined }>();
    for (const r of gw.resolveAll()) {
      if (r.kind !== 'text' && r.kind !== 'image') continue;
      const entry = used.get(r.model) ?? { features: [], available: r.available };
      entry.features.push(r.feature);
      used.set(r.model, entry);
    }
    io.line('配置的模型：');
    io.table([
      ['模型', '是否在列表中', '使用的功能'],
      ...[...used].map(([model, e]) => [model, e.available ? '在' : '不在', e.features.join('、')]),
    ]);
    const missing = [...used].filter(([, e]) => !e.available).map(([m]) => m);
    if (models.length === 0) throw new Error('中转站返回的模型列表是空的');
    if (missing.length > 0) throw new Error(`这些模型不在中转站的列表中：${missing.join('、')}`);
    return `共 ${models.length} 个模型，配置的 ${[...used.keys()].join('、')} 都在列表中`;
  });

  await runStep(3, '规划模型函数调用', async () => {
    if (quick) throw new SkipStep('--quick');
    const gw = need(gateway, '模型网关');
    const r = gw.resolve('planner');
    io.kv('模型', `${r.model}（${r.api}${r.stream ? '，流式' : ''}${r.reasoningEffort ? `，推理 ${r.reasoningEffort}` : ''}）`);
    io.kv('提问', PLANNER_USER);

    const input: InputItem[] = [{ role: 'user', content: PLANNER_USER }];
    const t1 = eventTracker();
    const r1 = await gw.responses('planner', { developer: PLANNER_DEVELOPER, input, tools: [SEARCH_TRAINS_TOOL] }, { onEvent: t1.onEvent });
    io.kv('第一轮', callDetail(r1, t1));
    for (const c of r1.functionCalls) {
      io.kv('  函数调用', `${c.name}(${c.arguments})${c.parseError ? `，${c.parseError}` : ''}`);
    }
    const calls = r1.functionCalls.filter((c) => c.name === SEARCH_TRAINS_TOOL.name);
    if (calls.length === 0) {
      const text = r1.outputText.trim().replace(/\s+/g, ' ');
      throw new Error(`模型没有调用 search_trains${text ? `，直接回复了：${text.slice(0, 120)}` : ''}`);
    }

    // 把 function_call 和 function_call_output 拼回第二轮（store 为 false，每轮重发完整历史）
    const next: InputItem[] = [
      ...input,
      ...r1.outputItems,
      ...r1.functionCalls.map((c): InputItem => ({ type: 'function_call_output', call_id: c.callId, output: runSearchTrains(c) })),
    ];
    const t2 = eventTracker();
    const r2 = await gw.responses('planner', { developer: PLANNER_DEVELOPER, input: next, tools: [SEARCH_TRAINS_TOOL] }, { onEvent: t2.onEvent });
    io.kv('第二轮', callDetail(r2, t2));
    const reply = r2.outputText.trim();
    if (reply) io.kv('  回复', reply.replace(/\s+/g, ' '));
    if (!reply) {
      const again = r2.functionCalls.map((c) => c.name).join('、');
      throw new Error(`第二轮没有文字回复${again ? `（又调用了 ${again}）` : ''}`);
    }
    const mentioned = FIXED_TRAINS.map((t) => t.trainNo).filter((no) => reply.toUpperCase().replace(/\s+/g, '').includes(no));
    if (mentioned.length > 0) io.kv('  引用车次', mentioned.join('、'));
    else io.warn('回复里没有提到工具返回的车次（G80、G66）');
    return `${r1.model}，调用 search_trains ${calls.length} 次，两轮模型耗时 ${formatMs(r1.ms + r2.ms)}`;
  });

  await runStep(4, '方言改写', async () => {
    if (quick) throw new SkipStep('--quick');
    const gw = need(gateway, '模型网关');
    const r = gw.resolve('dialect');
    io.kv('模型', `${r.model}（${r.api}${r.reasoningEffort ? `，推理 ${r.reasoningEffort}` : ''}）`);
    io.kv('普通话', DIALECT_INPUT);
    const result = await gw.responses('dialect', { developer: DIALECT_DEVELOPER, input: DIALECT_INPUT });
    const text = result.outputText.trim();
    io.kv('粤语', text || '（空）');
    io.kv('耗时', [formatMs(result.ms), usageText(result)].filter(Boolean).join('，'));
    if (!text) throw new Error('模型没有返回改写结果');
    const markers = CANTONESE_MARKERS.filter((m) => text.includes(m));
    if (markers.length > 0) io.kv('粤语用字', markers.join('、'));
    else io.warn('没有发现常见的粤语口语用字，可能仍是普通话');
    const traditional = [...new Set([...text].filter((ch) => TRADITIONAL_CHARS.includes(ch)))];
    if (traditional.length > 0) io.warn(`发现繁体字：${traditional.join('')}（提示词要求用简体字）`);
    return `${result.model}，${[...text].length} 字`;
  });

  await runStep(5, '粤语合成', async () => {
    const sp = need(speech, '语音服务');
    if (sp.ttsProvider === 'browser') throw new SkipStep('提供方为 browser，由浏览器朗读，服务端不合成');
    // 每次加不同的编号，避免命中缓存，测到真实的合成耗时
    const text = `听朝九点出门，记住带身份证同降压药。测试编号 ${String(Date.now()).slice(-6)}。`;
    io.kv('提供方', `${sp.ttsProvider}，声音 ${sp.voiceFor('yue')}，语速 ${sp.rate}`);
    io.kv('文字', text);
    const started = Date.now();
    const r = await sp.synthesize(text, 'yue');
    const total = Date.now() - started;
    if (r.handledByBrowser) throw new SkipStep('由浏览器朗读');
    const bytes = readFileSync(r.file);
    const size = statSync(r.file).size;
    // MP3 文件以帧同步字（11 个 1）或 ID3 标签开头
    const isMp3 = (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) || bytes.subarray(0, 3).toString('latin1') === 'ID3';
    io.kv('耗时', `${r.cached ? '命中缓存（不代表真实合成耗时）' : '新合成'}，合成 ${formatMs(r.ms)}，含写文件共 ${formatMs(total)}`);
    io.kv('文件', `${size} 字节（${(size / 1024).toFixed(1)} KB），${isMp3 ? 'MP3 文件头正常' : 'MP3 文件头不对'}`);
    // 测试音频不留在语音缓存里
    rmSync(r.file, { force: true });
    if (size === 0) throw new Error('合成的音频是空的');
    if (!isMp3) throw new Error('合成结果不是 MP3');
    return `${sp.voiceFor('yue')}，${formatMs(r.ms)}，${(size / 1024).toFixed(1)} KB`;
  });

  await runStep(6, '粤语识别', async () => {
    const sp = need(speech, '语音服务');
    const config = need(loaded, '配置');
    if (sp.asrProvider === 'browser') throw new SkipStep('提供方为 browser，由浏览器识别，服务端不识别');
    const dir = asrModelDir(config);
    io.kv('提供方', sp.asrProvider === 'sensevoice' ? `sensevoice，${dir}` : sp.asrProvider);
    if (sp.asrProvider === 'sensevoice') {
      const started = Date.now();
      await sp.warmup();
      io.kv('加载模型', formatMs(Date.now() - started));
    }
    const samples = [
      { file: 'yue.wav', expect: 'yue', label: '粤语' },
      { file: 'zh.wav', expect: 'zh', label: '普通话' },
    ];
    const errors: string[] = [];
    const timings: string[] = [];
    for (const s of samples) {
      try {
        const path = join(dir, 'test_wavs', s.file);
        if (!existsSync(path)) throw new Error(`找不到 ${path}，请运行 npm run models`);
        const wav = new Uint8Array(readFileSync(path));
        const decoded = decodeWav(wav);
        const seconds = decoded.samples.length / decoded.sampleRate;
        const r = await sp.transcribe(wav);
        if (r.handledByBrowser) throw new SkipStep('由浏览器识别');
        io.kv(`${s.file} ${s.label}`, `「${r.text}」`);
        io.kv('', `语言 ${r.lang || '未知'}，音频 ${seconds.toFixed(1)} 秒，识别 ${formatMs(r.ms)}`);
        if (r.lang !== s.expect) io.warn(`${s.file} 识别出的语言是 ${r.lang || '未知'}，预期 ${s.expect}`);
        if (!r.text) throw new Error('识别结果为空');
        timings.push(`${s.file} ${formatMs(r.ms)}`);
      } catch (err) {
        if (err instanceof SkipStep) throw err;
        const msg = errorMessage(err);
        io.line(`✗ ${s.file}：${msg}`);
        errors.push(`${s.file}：${msg}`);
      }
    }
    if (errors.length > 0) throw new Error(errors.join('；'));
    return timings.join('，');
  });

  // ---- 调用记录 ----
  const modelCalls = gateway?.getCalls().reverse() ?? [];
  if (modelCalls.length > 0 || speechCalls.length > 0) {
    console.log('\n调用记录');
    io.table([
      ['功能', '模型或声音', '方式', '耗时', '结果'],
      ...modelCalls.map((c) => [
        c.feature,
        c.model,
        [c.api, c.stream ? '流式' : '', c.fallback ? '退回非流式' : ''].filter(Boolean).join('，'),
        formatMs(c.ms),
        c.ok ? '成功' : `失败：${redactSecret(c.error ?? '', apiKey)}`,
      ]),
      ...speechCalls.map((c) => [c.feature, c.model, c.provider, formatMs(c.ms), c.ok ? '成功' : `失败：${c.error ?? ''}`]),
    ]);
  }

  // ---- 汇总 ----
  const count = (s: StepStatus): number => results.filter((r) => r.status === s).length;
  const failed = count('fail');
  console.log('\n汇总');
  io.table([
    ['步骤', '结果', '耗时', '说明'],
    ...results.map((r) => [`${r.no}. ${r.title}`, { pass: '通过', fail: '失败', skip: '跳过' }[r.status], formatMs(r.ms), r.note]),
  ]);
  console.log(
    `\n共 ${results.length} 步：通过 ${count('pass')}，失败 ${failed}，跳过 ${count('skip')}；总耗时 ${formatMs(Date.now() - startedAt)}。` +
      (failed === 0 ? '冒烟测试通过。' : `退出码 ${failed}。`),
  );
  return failed;
}

main().then(
  (code) => {
    process.exitCode = code;
    // 原生模块的工作线程等可能让进程迟迟不退出；输出写完后强制退出
    setTimeout(() => process.exit(code), 1000).unref();
  },
  (err: unknown) => {
    console.error(`冒烟脚本异常：${errorMessage(err)}`);
    process.exit(1);
  },
);
