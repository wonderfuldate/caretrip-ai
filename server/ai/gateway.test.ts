import { describe, expect, it } from 'vitest';
import { parseModelsConfig, type ModelsConfig } from '../config';
import {
  DEFAULT_INSTRUCTIONS,
  GatewayError,
  ModelGateway,
  type FunctionTool,
  type GatewayStreamEvent,
  type ModelGatewayOptions,
} from './gateway';

const KEY = 'sk-test-secret-1234567890';

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, any> | undefined;
}

type Handler = (req: RecordedRequest, signal: AbortSignal | undefined, index: number) => Response | Promise<Response>;

function fakeFetch(handler: Handler): { impl: typeof fetch; calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req: RecordedRequest = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(req);
    return handler(req, init?.signal ?? undefined, calls.length - 1);
  }) as typeof fetch;
  return { impl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** 把 SSE 文本按固定字节数切块，模拟网络分块 */
function sseResponse(text: string, chunkSize = 7): Response {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

function sse(events: Record<string, unknown>[]): string {
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

function makeGateway(fetchImpl: typeof fetch, extra: Partial<ModelGatewayOptions> = {}): ModelGateway {
  const models: ModelsConfig = { features: {} };
  return new ModelGateway({
    baseUrl: 'http://relay.test/v1/',
    apiKey: KEY,
    models,
    fetch: fetchImpl,
    logger: { warn: () => undefined },
    ...extra,
  });
}

const FC1 = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'search_trains', arguments: '{"from":"广州南","to":"北京西"}', status: 'completed' };
const FC2 = { id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'get_weather', arguments: '{"city":', status: 'completed' };
const MSG = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: '我先查一下高铁。', annotations: [] }],
};
const RESPONSE = {
  id: 'resp_1',
  object: 'response',
  status: 'completed',
  output: [{ id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'enc' }, MSG, FC1, FC2],
  usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
};
const EXPECTED_ITEMS = [
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '我先查一下高铁。' }] },
  { type: 'function_call', call_id: 'call_1', name: 'search_trains', arguments: '{"from":"广州南","to":"北京西"}' },
  { type: 'function_call', call_id: 'call_2', name: 'get_weather', arguments: '{"city":' },
];

const TOOL: FunctionTool = {
  type: 'function',
  name: 'search_trains',
  parameters: { type: 'object', properties: { from: { type: 'string' } }, required: ['from'], additionalProperties: false },
};

function hangUntilAbort(_req: RecordedRequest, signal: AbortSignal | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
  });
}

describe('ModelGateway.responses 非流式', () => {
  it('请求体带 store:false、developer 消息在最前、严格工具和结构化输出', async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse(RESPONSE));
    const gw = makeGateway(impl);
    await gw.responses('dialect', {
      developer: '孝行规则',
      input: [{ role: 'user', content: '你好' }],
      tools: [TOOL],
      toolChoice: 'auto',
      textFormat: { type: 'json_schema', name: 'out', schema: { type: 'object' } },
      maxOutputTokens: 300,
    });
    const req = calls[0]!;
    expect(req.url).toBe('http://relay.test/v1/responses');
    expect(req.method).toBe('POST');
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(req.body).toMatchObject({
      model: 'gpt-6.1-sol',
      store: false,
      stream: false,
      instructions: DEFAULT_INSTRUCTIONS,
      reasoning: { effort: 'low' },
      tool_choice: 'auto',
      max_output_tokens: 300,
      text: { format: { type: 'json_schema', name: 'out', strict: true } },
    });
    expect(req.body!.input).toEqual([
      { role: 'developer', content: '孝行规则' },
      { role: 'user', content: '你好' },
    ]);
    expect(req.body!.tools[0]).toEqual({ ...TOOL, strict: true });
  });

  it('instructions 为 null 时不发送该字段；字符串输入视为一条 user 消息', async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse(RESPONSE));
    await makeGateway(impl).responses('elderQa', { input: '你好', instructions: null });
    expect(calls[0]!.body).not.toHaveProperty('instructions');
    expect(calls[0]!.body!.input).toEqual([{ role: 'user', content: '你好' }]);
  });

  it('规范化结果：文字、函数调用（含解析失败）、可拼回的条目去掉 reasoning 和 id', async () => {
    const { impl } = fakeFetch(() => jsonResponse(RESPONSE));
    const r = await makeGateway(impl).responses('elderQa', { input: '查车' });
    expect(r.outputText).toBe('我先查一下高铁。');
    expect(r.functionCalls[0]).toEqual({
      callId: 'call_1',
      name: 'search_trains',
      arguments: '{"from":"广州南","to":"北京西"}',
      parsedArguments: { from: '广州南', to: '北京西' },
    });
    expect(r.functionCalls[1]!.parsedArguments).toBeUndefined();
    expect(r.functionCalls[1]!.parseError).toMatch(/JSON/);
    expect(r.outputItems).toEqual(EXPECTED_ITEMS);
    expect(r).toMatchObject({ id: 'resp_1', status: 'completed', streamed: false, api: 'responses', model: 'gpt-6.1-sol' });
    expect(r.usage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 120 });
  });
});

describe('ModelGateway.responses 流式', () => {
  const STREAM = sse([
    { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
    { type: 'response.output_item.added', output_index: 1, item: { ...MSG, content: [], status: 'in_progress' } },
    { type: 'response.output_text.delta', item_id: 'msg_1', delta: '我先' },
    { type: 'response.output_text.delta', item_id: 'msg_1', delta: '查一下高铁。' },
    { type: 'response.output_item.done', output_index: 1, item: MSG },
    { type: 'response.output_item.added', output_index: 2, item: { ...FC1, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"from"' },
    { type: 'response.output_item.done', output_index: 2, item: FC1 },
    { type: 'response.output_item.added', output_index: 3, item: { ...FC2, arguments: '', status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 3, item: FC2 },
    { type: 'response.completed', response: RESPONSE },
  ]);

  it('跨块拼接 SSE，按顺序推送文字增量、函数调用开始和完成，结果以 completed 为准', async () => {
    const { impl, calls } = fakeFetch(() => sseResponse(STREAM, 7));
    const gw = makeGateway(impl);
    const events: GatewayStreamEvent[] = [];
    const r = await gw.responses('planner', { input: '规划' }, { onEvent: (e) => events.push(e) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body!.stream).toBe(true);
    expect(events.map((e) => (e.type === 'text.delta' ? e.delta : e.type === 'function_call.start' ? e.name : e.type))).toEqual([
      '我先',
      '查一下高铁。',
      'search_trains',
      'get_weather',
      'completed',
    ]);
    expect(r.streamed).toBe(true);
    expect(r.outputText).toBe('我先查一下高铁。');
    expect(r.outputItems).toEqual(EXPECTED_ITEMS);
    expect(r.functionCalls.map((c) => c.name)).toEqual(['search_trains', 'get_weather']);
    const [log] = gw.getCalls();
    expect(log).toMatchObject({ feature: 'planner', api: 'responses', stream: true, ok: true });
    expect(log!.fallback).toBeUndefined();
  });

  it('completed 事件里没有 output 时用流中收集的条目', async () => {
    const text = sse([
      { type: 'response.output_item.done', item: MSG },
      { type: 'response.output_item.done', item: FC1 },
      { type: 'response.completed', response: { id: 'resp_2', status: 'completed', output: [] } },
    ]);
    const { impl } = fakeFetch(() => sseResponse(text, 3));
    const r = await makeGateway(impl).responses('planner', { input: '规划' });
    expect(r.outputItems).toEqual(EXPECTED_ITEMS.slice(0, 2));
    expect(r.id).toBe('resp_2');
  });

  it('流在完成前中断时改用非流式重试一次，并补发事件', async () => {
    const broken = STREAM.slice(0, STREAM.indexOf('event: response.completed'));
    const { impl, calls } = fakeFetch((_req, _signal, index) => (index === 0 ? sseResponse(broken) : jsonResponse(RESPONSE)));
    const gw = makeGateway(impl);
    const events: GatewayStreamEvent[] = [];
    const r = await gw.responses('planner', { input: '规划' }, { onEvent: (e) => events.push(e) });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body!.stream).toBe(false);
    const afterFallback = events.slice(events.findIndex((e) => e.type === 'fallback'));
    expect(afterFallback.map((e) => e.type)).toEqual(['fallback', 'function_call.start', 'function_call.start', 'text.delta', 'completed']);
    expect(r.fallback).toMatch(/中断/);
    expect(r.streamed).toBe(false);
    expect(r.outputItems).toEqual(EXPECTED_ITEMS);
    expect(gw.getCalls()[0]).toMatchObject({ ok: true, fallback: true, stream: true });
  });

  it('中转站对流式请求直接返回 JSON 时照常解析，不重试', async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse(RESPONSE));
    const events: GatewayStreamEvent[] = [];
    const r = await makeGateway(impl).responses('planner', { input: '规划' }, { onEvent: (e) => events.push(e) });
    expect(calls).toHaveLength(1);
    expect(r.functionCalls).toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(['function_call.start', 'function_call.start', 'text.delta', 'completed']);
  });

  it('流中出现 response.failed 且重试也失败时抛出模型错误', async () => {
    const failed = sse([{ type: 'response.failed', response: { status: 'failed', error: { message: 'upstream overloaded' } } }]);
    const { impl, calls } = fakeFetch((_req, _signal, index) =>
      index === 0 ? sseResponse(failed) : jsonResponse({ status: 'failed', error: { message: 'still overloaded' } }),
    );
    await expect(makeGateway(impl).responses('planner', { input: '规划' })).rejects.toMatchObject({
      code: 'upstream',
      message: 'still overloaded',
    });
    expect(calls).toHaveLength(2);
  });
});

describe('ModelGateway 超时与错误', () => {
  it('超时后抛出 timeout 错误并记录失败；流式超时不再重试', async () => {
    const { impl, calls } = fakeFetch(hangUntilAbort);
    const gw = makeGateway(impl);
    await expect(gw.responses('elderQa', { input: '你好' }, { timeoutMs: 50 })).rejects.toMatchObject({ code: 'timeout' });
    await expect(gw.responses('planner', { input: '规划' }, { timeoutMs: 50 })).rejects.toBeInstanceOf(GatewayError);
    expect(calls).toHaveLength(2);
    const [planner, elderQa] = gw.getCalls();
    expect(elderQa).toMatchObject({ feature: 'elderQa', ok: false });
    expect(elderQa!.error).toMatch(/超时/);
    expect(planner).toMatchObject({ feature: 'planner', ok: false });
  });

  it('调用方取消时抛出 aborted 错误', async () => {
    const { impl } = fakeFetch(hangUntilAbort);
    const controller = new AbortController();
    const p = makeGateway(impl).responses('elderQa', { input: '你好' }, { signal: controller.signal });
    controller.abort();
    await expect(p).rejects.toMatchObject({ code: 'aborted' });
  });

  it('HTTP 非 2xx 时错误带状态码和中转站说明，但不含密钥；401 不重试', async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse({ error: { message: `invalid api key ${KEY}`, type: 'auth' } }, 401));
    const gw = makeGateway(impl);
    const err = (await gw.responses('planner', { input: '规划' }).catch((e: unknown) => e)) as GatewayError;
    expect(err).toBeInstanceOf(GatewayError);
    expect(err).toMatchObject({ code: 'http', status: 401 });
    expect(err.message).toMatch(/401/);
    expect(err.message).toMatch(/invalid api key/);
    expect(err.message).not.toContain(KEY);
    expect(JSON.stringify(gw.getCalls())).not.toContain(KEY);
    expect(calls).toHaveLength(1);
  });

  it('网络错误时抛出 network 错误', async () => {
    const { impl } = fakeFetch(() => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 1.2.3.4:80') });
    });
    await expect(makeGateway(impl).responses('elderQa', { input: '你好' })).rejects.toMatchObject({
      code: 'network',
      message: expect.stringContaining('ECONNREFUSED'),
    });
  });

  it('没有配置密钥时直接报错，不发请求', async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse(RESPONSE));
    const gw = makeGateway(impl, { apiKey: '' });
    await expect(gw.responses('elderQa', { input: '你好' })).rejects.toMatchObject({ code: 'config' });
    expect((await gw.refreshModels()).error).toMatch(/OPENAI_API_KEY/);
    expect(calls).toHaveLength(0);
  });
});

describe('ModelGateway 调用记录', () => {
  it('只保留最近 50 条，新的在前', async () => {
    const { impl } = fakeFetch(() => jsonResponse({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }));
    const gw = makeGateway(impl);
    for (let i = 0; i < 60; i += 1) await gw.chat('elderQa', [{ role: 'user', content: String(i) }]);
    const calls = gw.getCalls();
    expect(calls).toHaveLength(50);
    expect(calls[0]!.id).toBe('call-60');
    expect(calls[49]!.id).toBe('call-11');
    expect(calls[0]).toMatchObject({ feature: 'elderQa', model: 'gpt-6.1-sol', api: 'chat', ok: true });
    expect(typeof calls[0]!.ms).toBe('number');
    expect(Number.isNaN(Date.parse(calls[0]!.at))).toBe(false);
  });
});

describe('Chat Completions', () => {
  it('功能配置为 chat 时把 Responses 写法转换成 Chat Completions，并把结果转换回来', async () => {
    const { impl, calls } = fakeFetch(() =>
      jsonResponse({
        id: 'chatcmpl-1',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'search_trains', arguments: '{"from":"广州南"}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
    const models = parseModelsConfig('{"features":{"elderQa":{"model":"m-chat","api":"chat"}}}');
    const gw = makeGateway(impl, { models });
    const r = await gw.responses('elderQa', {
      developer: '规则',
      input: [
        { role: 'user', content: '查车' },
        { type: 'function_call', call_id: 'call_1', name: 'search_trains', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: '[]' },
      ],
      tools: [TOOL],
      toolChoice: { type: 'function', name: 'search_trains' },
    });
    const req = calls[0]!;
    expect(req.url).toBe('http://relay.test/v1/chat/completions');
    expect(req.body!.model).toBe('m-chat');
    expect(req.body!.messages).toEqual([
      { role: 'system', content: '规则' },
      { role: 'user', content: '查车' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_trains', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '[]' },
    ]);
    expect(req.body!.tools[0]).toEqual({ type: 'function', function: { name: 'search_trains', parameters: TOOL.parameters, strict: true } });
    expect(req.body!.tool_choice).toEqual({ type: 'function', function: { name: 'search_trains' } });
    expect(r).toMatchObject({ api: 'chat', model: 'm-chat', status: 'tool_calls', outputText: '' });
    expect(r.functionCalls[0]).toMatchObject({ callId: 'call_9', name: 'search_trains', parsedArguments: { from: '广州南' } });
    expect(r.outputItems).toEqual([{ type: 'function_call', call_id: 'call_9', name: 'search_trains', arguments: '{"from":"广州南"}' }]);
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  });

  it('chat 方法返回文字，并带上功能配置的推理强度', async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse({ choices: [{ message: { role: 'assistant', content: '好嘅' }, finish_reason: 'stop' }] }));
    const r = await makeGateway(impl).chat('dialect', [{ role: 'user', content: '好的' }]);
    expect(r.text).toBe('好嘅');
    expect(r.finishReason).toBe('stop');
    expect(calls[0]!.body).toEqual({ model: 'gpt-6.1-sol', messages: [{ role: 'user', content: '好的' }], reasoning_effort: 'low' });
  });
});

describe('模型列表与解析', () => {
  it('拉取模型列表，标记不可用的模型并写警告；临时选择从下一次调用起生效', async () => {
    const overrides: Record<string, string> = { planner: 'missing-model' };
    const warnings: string[] = [];
    const { impl, calls } = fakeFetch((req) =>
      req.url.endsWith('/models') ? jsonResponse({ object: 'list', data: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-image-2' }] }) : jsonResponse(RESPONSE),
    );
    const gw = makeGateway(impl, { getOverrides: () => overrides, logger: { warn: (m: string) => warnings.push(m) } });
    const list = await gw.refreshModels();
    expect(calls[0]).toMatchObject({ url: 'http://relay.test/v1/models', method: 'GET' });
    expect(list.models).toEqual(['gpt-6.1-sol', 'gpt-image-2']);
    expect(list.error).toBeNull();
    expect(warnings.join('\n')).toContain('missing-model');

    const info = gw.getModelsInfo();
    expect(info.features).toHaveLength(8);
    expect(info.features.find((f) => f.feature === 'planner')).toMatchObject({ model: 'missing-model', source: 'override', available: false });
    expect(info.features.find((f) => f.feature === 'dialect')).toMatchObject({ available: true, source: 'default' });
    expect(info.features.find((f) => f.feature === 'tts')).toMatchObject({ provider: 'edge', available: undefined });

    await gw.responses('planner', { input: '规划' }, { stream: false });
    expect(calls[1]!.body!.model).toBe('missing-model');
    delete overrides.planner;
    await gw.responses('planner', { input: '规划' }, { stream: false });
    expect(calls[2]!.body!.model).toBe('gpt-6.1-sol');
    expect(gw.getModelsInfo().calls).toHaveLength(2);
  });

  it('拉取失败时不抛出，记录错误并保留上一次的列表', async () => {
    let fail = false;
    const { impl } = fakeFetch(() => (fail ? new Response('bad gateway', { status: 502 }) : jsonResponse({ data: [{ id: 'gpt-6.1-sol' }] })));
    const gw = makeGateway(impl);
    await gw.refreshModels();
    fail = true;
    const list = await gw.refreshModels();
    expect(list.models).toEqual(['gpt-6.1-sol']);
    expect(list.error).toMatch(/502/);
  });
});
