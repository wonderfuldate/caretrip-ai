// 模型网关：用 Node 内置 fetch 以 OpenAI 兼容方式调用中转站（需求 21）。
//
// - 业务模块统一用 Responses API 的写法（responses 方法）。功能配置为 api: "chat" 时，网关把同一个请求
//   转换成 Chat Completions 发出，再把结果转换回来，业务代码不用改（需求 21.3）。
// - 每次请求都带 store: false。中转站不保存会话，多轮时由调用方把 outputItems 和 function_call_output
//   拼回下一轮 input，不使用 previous_response_id。
// - 中转站会给每个 Responses 请求注入一段 Codex 系统指令（响应的 instructions 字段可见）。
//   孝行的规则通过 request.developer 放在 input 第一条 developer 消息里；instructions 字段默认发送一句简短说明，
//   替换注入的指令。实测结论见 DEFAULT_INSTRUCTIONS。
// - 密钥只放在请求头里；所有错误信息在抛出和记录前都会打码。
import { DEFAULT_FEATURES, FEATURE_KEYS, type FeatureKey, type LoadedConfig, type ModelsConfig } from '../config';
import {
  resolveModel,
  type ImageFeatureKey,
  type ReasoningEffort,
  type ResolvedImageModel,
  type ResolvedModel,
  type ResolvedSpeechProvider,
  type ResolvedTextModel,
  type SpeechFeatureKey,
  type TextFeatureKey,
} from './resolve';
import { iterateSse } from './sse';

/**
 * 默认的 instructions。请求没有指定 instructions 时发送它，用来替换中转站注入的 Codex 系统指令。
 *
 * 中转站实测结论（scripts/dev/check-gateway.ts，gpt-6.1-sol）：
 * - 不设置 instructions 时，中转站注入约 2.2 万字的 Codex 系统指令（“You are Codex …”），
 *   一句话的请求输入就有 4 千多 token。
 * - 显式设置 instructions 时，响应的 instructions 字段就是我们设置的内容，注入的 Codex 指令被替换，输入 token 大幅减少。
 * - developer 消息在两种情况下都生效（要求“只回复 OK”时模型照做）；instructions 与 developer 冲突时以 developer 为准。
 * 所以孝行的规则放在 developer 消息里，instructions 只放这句简短的身份说明。
 * 传 instructions: null 可以不发送这个字段（保留中转站注入的指令）。
 */
export const DEFAULT_INSTRUCTIONS = '你是“孝行”长辈出行服务的后台模型。严格遵守 developer 消息中的规则，只输出任务要求的内容。';

// ---------------------------------------------------------------------------
// 请求类型（Responses API 写法）
// ---------------------------------------------------------------------------

export type InputContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string; detail?: 'low' | 'high' | 'auto' }
  | { type: 'output_text'; text: string };

export interface MessageItem {
  type?: 'message';
  role: 'user' | 'assistant' | 'system' | 'developer';
  content: string | InputContentPart[];
}

export interface FunctionCallItem {
  type: 'function_call';
  call_id: string;
  name: string;
  /** 模型给出的原始 JSON 字符串 */
  arguments: string;
}

export interface FunctionCallOutputItem {
  type: 'function_call_output';
  call_id: string;
  output: string;
}

export type InputItem = MessageItem | FunctionCallItem | FunctionCallOutputItem;

export interface FunctionTool {
  type: 'function';
  name: string;
  description?: string;
  /** JSON Schema；strict 为 true 时所有属性都要列在 required 中，并设置 additionalProperties: false */
  parameters: Record<string, unknown>;
  /** 默认 true */
  strict?: boolean;
}

export type ToolChoice = 'auto' | 'none' | 'required' | { type: 'function'; name: string };

/** 结构化输出（text.format） */
export interface JsonSchemaFormat {
  type: 'json_schema';
  name: string;
  schema: Record<string, unknown>;
  description?: string;
  /** 默认 true */
  strict?: boolean;
}

export interface ResponsesRequest {
  /** 字符串视为一条 user 消息 */
  input: string | InputItem[];
  /** 孝行的规则，放在 input 第一条 developer 消息 */
  developer?: string;
  /**
   * instructions 字段。不传时使用网关的默认值（DEFAULT_INSTRUCTIONS），替换中转站注入的 Codex 指令；
   * 传 null 时不发送这个字段。实测结论见 DEFAULT_INSTRUCTIONS。
   */
  instructions?: string | null;
  tools?: FunctionTool[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  textFormat?: JsonSchemaFormat;
  /** 覆盖功能配置的推理强度 */
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
}

export interface ResponsesCallOptions {
  /** 是否流式；默认取功能配置的 stream（planner 默认开启） */
  stream?: boolean;
  /** 事件回调：文字增量、函数调用开始、退回非流式、完成。非流式调用也会在结束时补发 */
  onEvent?: (event: GatewayStreamEvent) => void;
  signal?: AbortSignal;
  /** 覆盖功能配置的超时 */
  timeoutMs?: number;
}

export type GatewayStreamEvent =
  | { type: 'text.delta'; delta: string }
  /** 模型开始调用某个工具，供规划助手推送“正在查高铁”这类进度 */
  | { type: 'function_call.start'; name: string; callId?: string }
  /** 流式失败，改用非流式重试；之前收到的文字增量应丢弃 */
  | { type: 'fallback'; reason: string }
  | { type: 'completed'; result: ResponsesResult };

// ---------------------------------------------------------------------------
// 结果类型
// ---------------------------------------------------------------------------

export interface FunctionCall {
  callId: string;
  name: string;
  /** 原始 JSON 字符串 */
  arguments: string;
  /** JSON 解析结果；解析失败时为 undefined，并给出 parseError */
  parsedArguments: unknown;
  parseError?: string;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ResponsesResult {
  feature: TextFeatureKey;
  model: string;
  api: 'responses' | 'chat';
  id?: string;
  /** completed、incomplete（例如输出长度到上限），Chat Completions 时为 finish_reason */
  status?: string;
  outputText: string;
  functionCalls: FunctionCall[];
  /** 可以原样拼回下一轮 input 的条目：只有 message 和 function_call，去掉了 id 和 reasoning 条目 */
  outputItems: InputItem[];
  usage?: Usage;
  ms: number;
  /** 结果是否来自流式响应 */
  streamed: boolean;
  /** 流式失败后改用非流式时，记录流式失败的原因 */
  fallback?: string;
  /** 中转站返回的原始 response（排查用，不要下发浏览器） */
  raw: unknown;
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } };

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content: string | null | ChatContentPart[];
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ChatCallOptions {
  reasoningEffort?: ReasoningEffort;
  maxTokens?: number;
  /** 原样作为 response_format 发出 */
  responseFormat?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ChatResult {
  feature: TextFeatureKey;
  model: string;
  text: string;
  finishReason?: string;
  usage?: Usage;
  ms: number;
  raw: unknown;
}

export interface ImageCallOptions {
  size?: string;
  quality?: string;
  n?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ImageResult {
  feature: ImageFeatureKey;
  model: string;
  images: { b64Json?: string; url?: string; revisedPrompt?: string }[];
  ms: number;
}

export type GatewayApi = 'responses' | 'chat' | 'images';

export interface ModelCallLog {
  id: string;
  /** 调用开始时间（真实时间） */
  at: string;
  feature: FeatureKey;
  model: string;
  api: GatewayApi;
  ms: number;
  ok: boolean;
  error?: string;
  stream?: boolean;
  /** 流式失败后改用了非流式 */
  fallback?: boolean;
}

export interface AvailableModels {
  /** 中转站的可用模型 id；还没获取到或从未获取成功时为 null */
  models: string[] | null;
  fetchedAt: string | null;
  /** 最近一次获取失败的原因 */
  error: string | null;
}

/** /api/models 需要的数据 */
export interface ModelsInfo {
  available: AvailableModels;
  features: ResolvedModel[];
  /** 最近的调用记录，新的在前 */
  calls: ModelCallLog[];
}

export type GatewayErrorCode =
  | 'config'
  | 'timeout'
  | 'aborted'
  | 'network'
  | 'http'
  | 'upstream'
  | 'stream'
  | 'bad_response'
  | 'unknown';

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status?: number;

  constructor(message: string, code: GatewayErrorCode, status?: number) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 把密钥和类似密钥的片段换成 *** */
export function redactSecret(text: string, secret: string): string {
  let out = text;
  if (secret.length >= 4) out = out.split(secret).join('***');
  return out.replace(/\b(sk-|Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/g, '$1***');
}

/** 从中转站的错误响应体中取出可读的错误说明 */
export function extractErrorDetail(body: string): string {
  const trimmed = body.trim();
  if (trimmed === '') return '';
  try {
    const json: unknown = JSON.parse(trimmed);
    if (isObj(json)) {
      const err = json.error;
      const msg = (isObj(err) ? str(err.message) : str(err)) ?? str(json.message) ?? str(json.detail);
      if (msg) return truncate(msg, 500);
    }
  } catch {
    // 不是 JSON，按纯文本处理
  }
  return truncate(trimmed.replace(/\s+/g, ' '), 300);
}

function formatMs(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 100) / 10} 秒` : `${ms} 毫秒`;
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && cause.message !== err.message) return `${err.message}（${cause.message}）`;
    return err.message;
  }
  return String(err);
}

function normalizeUsage(u: unknown): Usage | undefined {
  if (!isObj(u)) return undefined;
  const usage: Usage = {};
  const input = num(u.input_tokens) ?? num(u.prompt_tokens);
  const output = num(u.output_tokens) ?? num(u.completion_tokens);
  const total = num(u.total_tokens);
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (total !== undefined) usage.totalTokens = total;
  return usage;
}

function parseFunctionCall(callId: string, name: string, args: string): FunctionCall {
  const call: FunctionCall = { callId, name, arguments: args, parsedArguments: undefined };
  try {
    call.parsedArguments = args.trim() === '' ? {} : JSON.parse(args);
  } catch (err) {
    call.parseError = `参数不是合法的 JSON：${(err as Error).message}`;
  }
  return call;
}

// ---------------------------------------------------------------------------
// Responses API：请求体与结果规范化
// ---------------------------------------------------------------------------

/** 组装 POST /responses 的请求体（不含 stream） */
export function buildResponsesBody(
  model: string,
  req: ResponsesRequest,
  defaultEffort?: ReasoningEffort,
  defaultInstructions: string | null = DEFAULT_INSTRUCTIONS,
): Obj {
  const input: InputItem[] = typeof req.input === 'string' ? [{ role: 'user', content: req.input }] : [...req.input];
  if (req.developer) input.unshift({ role: 'developer', content: req.developer });
  const body: Obj = { model, input, store: false };
  const instructions = req.instructions === undefined ? defaultInstructions : req.instructions;
  if (instructions !== null && instructions !== '') body.instructions = instructions;
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.parameters,
      strict: t.strict ?? true,
    }));
  }
  if (req.toolChoice !== undefined) body.tool_choice = req.toolChoice;
  if (req.parallelToolCalls !== undefined) body.parallel_tool_calls = req.parallelToolCalls;
  if (req.textFormat) {
    const f = req.textFormat;
    body.text = {
      format: {
        type: 'json_schema',
        name: f.name,
        ...(f.description ? { description: f.description } : {}),
        schema: f.schema,
        strict: f.strict ?? true,
      },
    };
  }
  const effort = req.reasoningEffort ?? defaultEffort;
  if (effort) body.reasoning = { effort };
  if (req.maxOutputTokens !== undefined) body.max_output_tokens = req.maxOutputTokens;
  return body;
}

export interface NormalizedOutput {
  id?: string;
  status?: string;
  outputText: string;
  functionCalls: FunctionCall[];
  outputItems: InputItem[];
  usage?: Usage;
}

/** 把 Responses API 的 response 对象整理成统一结果 */
export function normalizeResponse(raw: unknown): NormalizedOutput {
  const r = isObj(raw) ? raw : {};
  const output = Array.isArray(r.output) ? r.output : [];
  const texts: string[] = [];
  const functionCalls: FunctionCall[] = [];
  const outputItems: InputItem[] = [];
  for (const item of output) {
    if (!isObj(item)) continue;
    if (item.type === 'message') {
      const parts: unknown[] = Array.isArray(item.content)
        ? item.content
        : typeof item.content === 'string'
          ? [{ type: 'output_text', text: item.content }]
          : [];
      const text = parts
        .map((p) => (isObj(p) && p.type === 'output_text' ? (str(p.text) ?? '') : ''))
        .join('');
      if (text !== '') {
        texts.push(text);
        outputItems.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      }
    } else if (item.type === 'function_call') {
      const callId = str(item.call_id) ?? str(item.id) ?? '';
      const name = str(item.name) ?? '';
      const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
      functionCalls.push(parseFunctionCall(callId, name, args));
      outputItems.push({ type: 'function_call', call_id: callId, name, arguments: args });
    }
    // reasoning 等其他条目丢弃：store 为 false 时，下一轮引用它们的 id 会报错
  }
  const outputText = texts.length > 0 ? texts.join('') : (str(r.output_text) ?? '');
  const result: NormalizedOutput = { outputText, functionCalls, outputItems };
  const id = str(r.id);
  const status = str(r.status);
  const usage = normalizeUsage(r.usage);
  if (id) result.id = id;
  if (status) result.status = status;
  if (usage) result.usage = usage;
  return result;
}

function upstreamError(raw: unknown): string | undefined {
  if (!isObj(raw)) return undefined;
  if (raw.status === 'failed' || isObj(raw.error)) {
    const err = raw.error;
    return (isObj(err) ? str(err.message) : str(err)) ?? '模型处理失败';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Chat Completions：从 Responses 写法转换
// ---------------------------------------------------------------------------

function toChatContent(content: string | InputContentPart[], role: ChatMessage['role']): string | ChatContentPart[] {
  if (typeof content === 'string') return content;
  const hasImage = content.some((p) => p.type === 'input_image');
  if (!hasImage || role === 'assistant') {
    return content.map((p) => (p.type === 'input_image' ? '' : p.text)).join('');
  }
  return content.map((p): ChatContentPart =>
    p.type === 'input_image'
      ? { type: 'image_url', image_url: { url: p.image_url, ...(p.detail ? { detail: p.detail } : {}) } }
      : { type: 'text', text: p.text },
  );
}

/** 把 Responses 写法的请求转换成 POST /chat/completions 的请求体 */
export function buildChatBody(model: string, req: ResponsesRequest, defaultEffort?: ReasoningEffort): Obj {
  const messages: ChatMessage[] = [];
  if (req.instructions) messages.push({ role: 'system', content: req.instructions });
  if (req.developer) messages.push({ role: 'system', content: req.developer });
  const items: InputItem[] = typeof req.input === 'string' ? [{ role: 'user', content: req.input }] : req.input;
  for (const item of items) {
    if (item.type === 'function_call') {
      const call: ChatToolCall = { id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } };
      const last = messages[messages.length - 1];
      if (last && last.role === 'assistant') last.tool_calls = [...(last.tool_calls ?? []), call];
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
    } else if (item.type === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: item.output });
    } else {
      const role = item.role === 'developer' ? 'system' : item.role;
      messages.push({ role, content: toChatContent(item.content, role) });
    }
  }
  const body: Obj = { model, messages };
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.parameters,
        strict: t.strict ?? true,
      },
    }));
  }
  if (req.toolChoice !== undefined) {
    body.tool_choice =
      typeof req.toolChoice === 'string' ? req.toolChoice : { type: 'function', function: { name: req.toolChoice.name } };
  }
  if (req.parallelToolCalls !== undefined) body.parallel_tool_calls = req.parallelToolCalls;
  if (req.textFormat) {
    const f = req.textFormat;
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: f.name,
        ...(f.description ? { description: f.description } : {}),
        schema: f.schema,
        strict: f.strict ?? true,
      },
    };
  }
  const effort = req.reasoningEffort ?? defaultEffort;
  if (effort) body.reasoning_effort = effort;
  if (req.maxOutputTokens !== undefined) body.max_completion_tokens = req.maxOutputTokens;
  return body;
}

function chatMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (isObj(p) ? (str(p.text) ?? '') : '')).join('');
  return '';
}

/** 把 Chat Completions 的响应整理成和 Responses 一样的结果 */
export function normalizeChatCompletion(raw: unknown): NormalizedOutput {
  const r = isObj(raw) ? raw : {};
  const choice = Array.isArray(r.choices) ? r.choices[0] : undefined;
  if (!isObj(choice) || !isObj(choice.message)) {
    throw new GatewayError('中转站返回的 Chat Completions 结果里没有 choices', 'bad_response');
  }
  const msg = choice.message;
  const outputText = chatMessageText(msg.content);
  const functionCalls: FunctionCall[] = [];
  const outputItems: InputItem[] = [];
  if (outputText !== '') {
    outputItems.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: outputText }] });
  }
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    if (!isObj(tc) || !isObj(tc.function)) continue;
    const callId = str(tc.id) ?? '';
    const name = str(tc.function.name) ?? '';
    const args = str(tc.function.arguments) ?? '';
    functionCalls.push(parseFunctionCall(callId, name, args));
    outputItems.push({ type: 'function_call', call_id: callId, name, arguments: args });
  }
  const result: NormalizedOutput = { outputText, functionCalls, outputItems };
  const id = str(r.id);
  const status = str(choice.finish_reason);
  const usage = normalizeUsage(r.usage);
  if (id) result.id = id;
  if (status) result.status = status;
  if (usage) result.usage = usage;
  return result;
}

// ---------------------------------------------------------------------------
// 网关
// ---------------------------------------------------------------------------

export interface ModelGatewayOptions {
  baseUrl: string;
  apiKey: string;
  models: ModelsConfig;
  /** 演示控制条的临时选择，后续由 DemoState.modelOverrides 提供；每次调用时读取，切换从下一次调用起生效 */
  getOverrides?: () => Readonly<Record<string, string>> | undefined;
  /** 可注入的 fetch，便于测试 */
  fetch?: typeof fetch;
  defaults?: typeof DEFAULT_FEATURES;
  logger?: Pick<Console, 'warn'>;
  /** 调用记录保留条数，默认 50 */
  maxCallLogs?: number;
  /** 获取模型列表的超时，默认 10 秒 */
  modelsTimeoutMs?: number;
  /** 请求没有指定 instructions 时发送的内容，默认 DEFAULT_INSTRUCTIONS；null 表示不发送 */
  defaultInstructions?: string | null;
}

interface StreamOutcome {
  raw: unknown;
  streamed: boolean;
  /** 已经通知过的函数调用（call_id 或条目 id） */
  announced: Set<string>;
  textEmitted: boolean;
}

/** 这些情况不值得用非流式再试一次 */
function shouldFallback(err: unknown): boolean {
  if (!(err instanceof GatewayError)) return true;
  if (err.code === 'timeout' || err.code === 'aborted' || err.code === 'config') return false;
  if (err.code === 'http' && (err.status === 401 || err.status === 403 || err.status === 429)) return false;
  return true;
}

/** 回退时剩余时间少于这个值就不再重试，直接报错 */
const MIN_FALLBACK_MS = 3000;

export class ModelGateway {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly models: ModelsConfig;
  private readonly getOverrides: () => Readonly<Record<string, string>> | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly defaults: typeof DEFAULT_FEATURES;
  private readonly logger: Pick<Console, 'warn'>;
  private readonly maxCallLogs: number;
  private readonly modelsTimeoutMs: number;
  private readonly defaultInstructions: string | null;
  private available: AvailableModels = { models: null, fetchedAt: null, error: null };
  private calls: ModelCallLog[] = [];
  private seq = 0;

  constructor(options: ModelGatewayOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.models = options.models;
    this.getOverrides = options.getOverrides ?? (() => undefined);
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.defaults = options.defaults ?? DEFAULT_FEATURES;
    this.logger = options.logger ?? console;
    this.maxCallLogs = options.maxCallLogs ?? 50;
    this.modelsTimeoutMs = options.modelsTimeoutMs ?? 10_000;
    this.defaultInstructions = options.defaultInstructions === undefined ? DEFAULT_INSTRUCTIONS : options.defaultInstructions;
  }

  // ---- 模型解析与列表 ----

  resolve(feature: TextFeatureKey): ResolvedTextModel;
  resolve(feature: ImageFeatureKey): ResolvedImageModel;
  resolve(feature: SpeechFeatureKey): ResolvedSpeechProvider;
  resolve(feature: FeatureKey): ResolvedModel;
  resolve(feature: FeatureKey): ResolvedModel {
    return resolveModel(feature, {
      overrides: this.getOverrides() ?? {},
      config: this.models.features,
      defaults: this.defaults,
      ...(this.available.models ? { availableModels: this.available.models } : {}),
    });
  }

  resolveAll(): ResolvedModel[] {
    return FEATURE_KEYS.map((f) => this.resolve(f));
  }

  getAvailableModels(): AvailableModels {
    return { ...this.available, models: this.available.models ? [...this.available.models] : null };
  }

  /**
   * GET {baseUrl}/models，缓存可用模型列表。失败时记录错误并保留上一次的列表，不抛出。
   * 服务启动时调用一次；配置的模型不在列表中时写警告日志（需求 21.4）。
   */
  async refreshModels(): Promise<AvailableModels> {
    try {
      this.ensureKey();
      const json = await this.withTimeout(this.modelsTimeoutMs, undefined, async (signal) =>
        readJson(await this.send('GET', '/models', undefined, signal)),
      );
      const data = isObj(json) && Array.isArray(json.data) ? json.data : undefined;
      if (!data) throw new GatewayError('模型列表格式不正确：缺少 data 数组', 'bad_response');
      const ids = data.map((m) => (isObj(m) ? str(m.id) : undefined)).filter((id): id is string => !!id);
      this.available = { models: [...new Set(ids)], fetchedAt: new Date().toISOString(), error: null };
      for (const r of this.resolveAll()) {
        // 只有文本和图像功能会被标记为不可用（asr、tts 的 available 总是 undefined）
        if (r.available === false) {
          this.logger.warn(`[xiaoxing] 功能 ${r.feature} 使用的模型 ${r.model} 不在中转站的可用模型列表中`);
        }
      }
    } catch (err) {
      const message = this.toGatewayError(err).message;
      this.available = { ...this.available, error: message };
      this.logger.warn(`[xiaoxing] 获取模型列表失败：${message}`);
    }
    return this.getAvailableModels();
  }

  /** /api/models 需要的数据：可用模型、各功能当前解析结果、最近调用记录 */
  getModelsInfo(): ModelsInfo {
    return { available: this.getAvailableModels(), features: this.resolveAll(), calls: this.getCalls() };
  }

  /** 最近的调用记录，新的在前 */
  getCalls(): ModelCallLog[] {
    return this.calls.slice().reverse();
  }

  // ---- 调用 ----

  /**
   * 文本功能的统一入口。按功能配置走 Responses API（默认）或 Chat Completions。
   * 流式时解析 SSE 并通过 onEvent 推送事件，最终结果以 response.completed 中的完整 response 为准；
   * 中转站不支持流式或流异常结束时，自动改用非流式重试一次（共用同一个超时预算）。
   */
  async responses(feature: TextFeatureKey, request: ResponsesRequest, opts: ResponsesCallOptions = {}): Promise<ResponsesResult> {
    const r = this.resolve(feature);
    const timeoutMs = opts.timeoutMs ?? r.timeoutMs;
    const started = Date.now();

    if (r.api === 'chat') {
      // Chat Completions 只实现非流式；onEvent 在结束时一次性补发
      return this.track({ feature, model: r.model, api: 'chat', at: started }, async () => {
        const body = buildChatBody(r.model, request, r.reasoningEffort);
        const raw = await this.withTimeout(timeoutMs, opts.signal, async (signal) =>
          readJson(await this.send('POST', '/chat/completions', body, signal)),
        );
        const result: ResponsesResult = {
          ...normalizeChatCompletion(raw),
          feature,
          model: r.model,
          api: 'chat',
          ms: Date.now() - started,
          streamed: false,
          raw,
        };
        this.finishEvents(result, { raw, streamed: false, announced: new Set(), textEmitted: false }, opts.onEvent);
        return result;
      });
    }

    const stream = opts.stream ?? r.stream;
    const meta: Omit<ModelCallLog, 'id' | 'ms' | 'ok' | 'at'> & { at: number } = {
      feature,
      model: r.model,
      api: 'responses',
      at: started,
      stream,
    };
    return this.track(meta, async () => {
      const body = buildResponsesBody(r.model, request, r.reasoningEffort, this.defaultInstructions);
      let outcome: StreamOutcome;
      let fallback: string | undefined;
      if (stream) {
        try {
          outcome = await this.withTimeout(timeoutMs, opts.signal, (signal) =>
            this.postResponses({ ...body, stream: true }, signal, opts.onEvent),
          );
        } catch (err) {
          const remaining = timeoutMs - (Date.now() - started);
          if (!shouldFallback(err) || remaining < MIN_FALLBACK_MS) throw err;
          fallback = redactSecret(errorText(err), this.apiKey);
          meta.fallback = true;
          this.emit(opts.onEvent, { type: 'fallback', reason: fallback });
          outcome = await this.withTimeout(remaining, opts.signal, (signal) =>
            this.postResponses({ ...body, stream: false }, signal, opts.onEvent),
          );
        }
      } else {
        outcome = await this.withTimeout(timeoutMs, opts.signal, (signal) =>
          this.postResponses({ ...body, stream: false }, signal, opts.onEvent),
        );
      }
      const failed = upstreamError(outcome.raw);
      if (failed) throw new GatewayError(failed, 'upstream');
      const result: ResponsesResult = {
        ...normalizeResponse(outcome.raw),
        feature,
        model: r.model,
        api: 'responses',
        ms: Date.now() - started,
        streamed: outcome.streamed,
        raw: outcome.raw,
      };
      if (fallback) result.fallback = fallback;
      this.finishEvents(result, outcome, opts.onEvent);
      return result;
    });
  }

  /** 直接调用 POST /chat/completions，返回文字 */
  async chat(feature: TextFeatureKey, messages: ChatMessage[], opts: ChatCallOptions = {}): Promise<ChatResult> {
    const r = this.resolve(feature);
    const timeoutMs = opts.timeoutMs ?? r.timeoutMs;
    const started = Date.now();
    return this.track({ feature, model: r.model, api: 'chat', at: started }, async () => {
      const body: Obj = { model: r.model, messages };
      const effort = opts.reasoningEffort ?? r.reasoningEffort;
      if (effort) body.reasoning_effort = effort;
      if (opts.maxTokens !== undefined) body.max_completion_tokens = opts.maxTokens;
      if (opts.responseFormat) body.response_format = opts.responseFormat;
      const raw = await this.withTimeout(timeoutMs, opts.signal, async (signal) =>
        readJson(await this.send('POST', '/chat/completions', body, signal)),
      );
      const out = normalizeChatCompletion(raw);
      const result: ChatResult = { feature, model: r.model, text: out.outputText, ms: Date.now() - started, raw };
      if (out.status) result.finishReason = out.status;
      if (out.usage) result.usage = out.usage;
      return result;
    });
  }

  /** POST /images/generations（P1 回忆短片封面，最小实现） */
  async images(feature: ImageFeatureKey, prompt: string, opts: ImageCallOptions = {}): Promise<ImageResult> {
    const r = this.resolve(feature);
    const timeoutMs = opts.timeoutMs ?? r.timeoutMs;
    const started = Date.now();
    return this.track({ feature, model: r.model, api: 'images', at: started }, async () => {
      const body: Obj = { model: r.model, prompt, n: opts.n ?? 1 };
      if (opts.size) body.size = opts.size;
      if (opts.quality) body.quality = opts.quality;
      const raw = await this.withTimeout(timeoutMs, opts.signal, async (signal) =>
        readJson(await this.send('POST', '/images/generations', body, signal)),
      );
      const data = isObj(raw) && Array.isArray(raw.data) ? raw.data : undefined;
      if (!data) throw new GatewayError('图像生成结果里没有 data 数组', 'bad_response');
      const images = data.filter(isObj).map((d) => {
        const img: ImageResult['images'][number] = {};
        const b64 = str(d.b64_json);
        const url = str(d.url);
        const revised = str(d.revised_prompt);
        if (b64) img.b64Json = b64;
        if (url) img.url = url;
        if (revised) img.revisedPrompt = revised;
        return img;
      });
      return { feature, model: r.model, images, ms: Date.now() - started };
    });
  }

  // ---- 内部实现 ----

  private ensureKey(): void {
    if (!this.apiKey) throw new GatewayError('未配置 OPENAI_API_KEY，无法调用中转站', 'config');
  }

  private emit(onEvent: ResponsesCallOptions['onEvent'], event: GatewayStreamEvent): void {
    if (!onEvent) return;
    try {
      onEvent(event);
    } catch (err) {
      // 回调出错不影响模型调用本身
      this.logger.warn(`[xiaoxing] 模型事件回调出错：${errorText(err)}`);
    }
  }

  /** 补发流里没有出现的函数调用和文字，最后发 completed */
  private finishEvents(result: ResponsesResult, outcome: StreamOutcome, onEvent: ResponsesCallOptions['onEvent']): void {
    if (!onEvent) return;
    for (const call of result.functionCalls) {
      if (!outcome.announced.has(call.callId)) this.emit(onEvent, { type: 'function_call.start', name: call.name, callId: call.callId });
    }
    if (!outcome.textEmitted && result.outputText !== '') this.emit(onEvent, { type: 'text.delta', delta: result.outputText });
    this.emit(onEvent, { type: 'completed', result });
  }

  /** 记录一次调用（成功或失败），并把错误统一成打过码的 GatewayError */
  private async track<T>(
    meta: Omit<ModelCallLog, 'id' | 'ms' | 'ok' | 'at'> & { at: number },
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      this.ensureKey();
      const value = await fn();
      this.record(meta, true);
      return value;
    } catch (err) {
      const gErr = this.toGatewayError(err);
      this.record(meta, false, gErr.message);
      throw gErr;
    }
  }

  private record(meta: Omit<ModelCallLog, 'id' | 'ms' | 'ok' | 'at'> & { at: number }, ok: boolean, error?: string): void {
    this.seq += 1;
    const { at, ...rest } = meta;
    const entry: ModelCallLog = { id: `call-${this.seq}`, at: new Date(at).toISOString(), ...rest, ms: Date.now() - at, ok };
    if (error !== undefined) entry.error = error;
    this.calls.push(entry);
    if (this.calls.length > this.maxCallLogs) this.calls.splice(0, this.calls.length - this.maxCallLogs);
  }

  private toGatewayError(err: unknown): GatewayError {
    if (err instanceof GatewayError) {
      const message = redactSecret(err.message, this.apiKey);
      return message === err.message ? err : new GatewayError(message, err.code, err.status);
    }
    return new GatewayError(redactSecret(errorText(err), this.apiKey), 'unknown');
  }

  /** 给一次 HTTP 尝试（含读取响应体）加超时，并接上调用方的取消信号 */
  private async withTimeout<T>(timeoutMs: number, outer: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onOuterAbort = (): void => controller.abort();
    if (outer?.aborted) controller.abort();
    else outer?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      return await fn(controller.signal);
    } catch (err) {
      if (timedOut) throw new GatewayError(`调用超时（超过 ${formatMs(timeoutMs)}）`, 'timeout');
      if (controller.signal.aborted) throw new GatewayError('调用已取消', 'aborted');
      throw err;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    }
  }

  private async send(method: 'GET' | 'POST', path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new GatewayError(`无法连接中转站：${errorText(err)}`, 'network');
    }
    if (!res.ok) {
      const detail = extractErrorDetail(await res.text().catch(() => ''));
      throw new GatewayError(`中转站返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`, 'http', res.status);
    }
    return res;
  }

  /** 发出一次 Responses 请求；响应是 SSE 时边读边推事件，否则按 JSON 解析 */
  private async postResponses(body: Obj, signal: AbortSignal, onEvent: ResponsesCallOptions['onEvent']): Promise<StreamOutcome> {
    const res = await this.send('POST', '/responses', body, signal);
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) return this.readResponsesStream(res, onEvent);
    return { raw: await readJson(res), streamed: false, announced: new Set(), textEmitted: false };
  }

  private async readResponsesStream(res: Response, onEvent: ResponsesCallOptions['onEvent']): Promise<StreamOutcome> {
    if (!res.body) throw new GatewayError('流式响应没有内容', 'stream');
    const announced = new Set<string>();
    let textEmitted = false;
    let final: Obj | undefined;
    const doneItems: unknown[] = [];

    const announce = (item: Obj): void => {
      if (item.type !== 'function_call' || typeof item.name !== 'string') return;
      const keys = [str(item.call_id), str(item.id)].filter((k): k is string => !!k);
      if (keys.some((k) => announced.has(k))) {
        for (const k of keys) announced.add(k);
        return;
      }
      for (const k of keys) announced.add(k);
      this.emit(onEvent, { type: 'function_call.start', name: item.name, ...(item.call_id ? { callId: String(item.call_id) } : {}) });
    };

    for await (const ev of iterateSse(res.body)) {
      if (ev.data === '' || ev.data === '[DONE]') continue;
      let payload: unknown;
      try {
        payload = JSON.parse(ev.data);
      } catch {
        continue; // 心跳或不认识的数据
      }
      if (!isObj(payload)) continue;
      const type = str(payload.type) ?? ev.event ?? '';
      switch (type) {
        case 'response.output_text.delta': {
          const delta = str(payload.delta);
          if (delta) {
            textEmitted = true;
            this.emit(onEvent, { type: 'text.delta', delta });
          }
          break;
        }
        case 'response.output_item.added':
        case 'response.output_item.done': {
          if (isObj(payload.item)) {
            announce(payload.item);
            if (type === 'response.output_item.done') doneItems.push(payload.item);
          }
          break;
        }
        case 'response.completed':
        case 'response.incomplete':
          if (isObj(payload.response)) final = payload.response;
          break;
        case 'response.failed':
          throw new GatewayError(upstreamError(payload.response) ?? '模型处理失败', 'upstream');
        case 'error': {
          const err = payload.error;
          const msg = str(payload.message) ?? (isObj(err) ? str(err.message) : str(err)) ?? '流式响应出错';
          throw new GatewayError(msg, 'upstream');
        }
        default:
          break;
      }
    }
    if (!final) throw new GatewayError('流式响应在完成前中断', 'stream');
    // 个别中转站在 completed 事件里不带 output，这时用流中收集的条目
    if ((!Array.isArray(final.output) || final.output.length === 0) && doneItems.length > 0) {
      final = { ...final, output: doneItems };
    }
    return { raw: final, streamed: true, announced, textEmitted };
  }
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new GatewayError(`中转站返回的不是 JSON：${truncate(text.replace(/\s+/g, ' '), 200)}`, 'bad_response');
  }
}

/** 按 loadConfig() 的结果创建网关 */
export function createModelGateway(
  loaded: Pick<LoadedConfig, 'app' | 'models'>,
  options: Omit<ModelGatewayOptions, 'baseUrl' | 'apiKey' | 'models'> = {},
): ModelGateway {
  return new ModelGateway({
    baseUrl: loaded.app.openaiBaseUrl,
    apiKey: loaded.app.openaiApiKey,
    models: loaded.models,
    ...options,
  });
}
