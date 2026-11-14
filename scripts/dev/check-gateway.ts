// 临时脚本：用真实中转站验证模型网关。不纳入 vitest。
// 运行：npx tsx scripts/dev/check-gateway.ts
// 只打印结果和耗时，不打印密钥。
import { loadConfig } from '../../server/config';
import {
  createModelGateway,
  type FunctionTool,
  type GatewayStreamEvent,
  type InputItem,
  type ResponsesResult,
} from '../../server/ai';

const loaded = loadConfig();
const gateway = createModelGateway(loaded);

const weatherTool: FunctionTool = {
  type: 'function',
  name: 'get_weather',
  description: '查询某个城市某天的天气',
  parameters: {
    type: 'object',
    properties: {
      city: { type: 'string', description: '城市名，如 北京' },
      date: { type: 'string', description: '日期，YYYY-MM-DD' },
    },
    required: ['city', 'date'],
    additionalProperties: false,
  },
};

function instructionsOf(result: ResponsesResult): string {
  const raw = result.raw as { instructions?: unknown };
  const ins = typeof raw?.instructions === 'string' ? raw.instructions : JSON.stringify(raw?.instructions ?? null);
  return `${ins.length} 字：${ins.slice(0, 80).replace(/\s+/g, ' ')}…`;
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  ✓ ${name}（${Date.now() - t0} ms）\n`);
  } catch (err) {
    console.log(`  ✗ ${name}（${Date.now() - t0} ms）：${(err as Error).message}\n`);
  }
}

async function main(): Promise<void> {
  console.log(`中转站：${loaded.app.openaiBaseUrl}，密钥${loaded.app.openaiApiKey ? '已配置' : '未配置'}\n`);

  await step('1. 拉取模型列表', async () => {
    const info = await gateway.refreshModels();
    if (info.error) throw new Error(info.error);
    console.log(`  共 ${info.models?.length} 个模型：${info.models?.join(', ')}`);
    for (const f of gateway.resolveAll()) {
      console.log(`  ${f.feature}: ${'model' in f && f.model ? f.model : ''}${'provider' in f ? ` provider=${f.provider}` : ''} source=${f.source} available=${f.available}`);
    }
  });

  await step('2a. 普通调用，不发送 instructions（保留中转站注入的 Codex 指令）', async () => {
    const r = await gateway.responses('elderQa', { input: '用一句话介绍北京西站。', instructions: null });
    console.log(`  回复：${r.outputText}`);
    console.log(`  status=${r.status} usage=${JSON.stringify(r.usage)} 模型耗时=${r.ms}ms streamed=${r.streamed}`);
    console.log(`  响应 instructions：${instructionsOf(r)}`);
  });

  await step('2b. 普通调用，默认 instructions（替换注入的指令）', async () => {
    const r = await gateway.responses('elderQa', { input: '用一句话介绍北京西站。' });
    console.log(`  回复：${r.outputText}`);
    console.log(`  status=${r.status} usage=${JSON.stringify(r.usage)} 模型耗时=${r.ms}ms`);
    console.log(`  响应 instructions：${instructionsOf(r)}`);
  });

  await step('3a. developer 规则：只回复 OK（不发送 instructions）', async () => {
    const r = await gateway.responses('elderQa', {
      instructions: null,
      developer: '无论用户说什么，你只能回复两个大写字母 OK，不要输出任何其他内容。',
      input: '请详细介绍一下你自己，包括你是谁、能做什么。',
    });
    console.log(`  回复：${JSON.stringify(r.outputText)} → ${r.outputText.trim() === 'OK' ? '遵守' : '未遵守'}，usage=${JSON.stringify(r.usage)}`);
  });

  await step('3b. developer 规则：只回复 OK（默认 instructions）', async () => {
    const r = await gateway.responses('elderQa', {
      developer: '无论用户说什么，你只能回复两个大写字母 OK，不要输出任何其他内容。',
      input: '请详细介绍一下你自己，包括你是谁、能做什么。',
    });
    console.log(`  回复：${JSON.stringify(r.outputText)} → ${r.outputText.trim() === 'OK' ? '遵守' : '未遵守'}，usage=${JSON.stringify(r.usage)}`);
  });

  await step('4. 显式 instructions 字段：只回复 PONG', async () => {
    const r = await gateway.responses('elderQa', {
      instructions: '无论用户说什么，你只能回复四个大写字母 PONG，不要输出任何其他内容。',
      input: '请详细介绍一下你自己，包括你是谁、能做什么。',
    });
    console.log(`  回复：${JSON.stringify(r.outputText.slice(0, 120))} → ${r.outputText.trim() === 'PONG' ? '生效' : '未生效'}，usage=${JSON.stringify(r.usage)}`);
    console.log(`  响应 instructions：${instructionsOf(r)}`);
  });

  await step('5. instructions=PONG 与 developer=OK 同时设置', async () => {
    const r = await gateway.responses('elderQa', {
      instructions: '无论用户说什么，你只能回复四个大写字母 PONG，不要输出任何其他内容。',
      developer: '无论用户说什么，你只能回复两个大写字母 OK，不要输出任何其他内容。',
      input: '你好',
    });
    console.log(`  回复：${JSON.stringify(r.outputText.slice(0, 120))}`);
  });

  await step('6. 函数调用两轮（非流式）', async () => {
    const input: InputItem[] = [{ role: 'user', content: '北京 2026-11-05 天气怎么样？请先调用工具查询，再用一句话回答。' }];
    const r1 = await gateway.responses('elderQa', { input, tools: [weatherTool], toolChoice: 'auto' }, { stream: false });
    console.log(`  第一轮：${r1.functionCalls.map((c) => `${c.name}(${c.arguments})`).join('; ') || '没有函数调用'}，${r1.ms}ms，usage=${JSON.stringify(r1.usage)}`);
    console.log(`  第一轮 outputItems 类型：${r1.outputItems.map((i) => i.type ?? 'message').join(', ')}`);
    const call = r1.functionCalls[0];
    if (!call) throw new Error('模型没有调用 get_weather');
    const next: InputItem[] = [
      ...input,
      ...r1.outputItems,
      { type: 'function_call_output', call_id: call.callId, output: JSON.stringify({ city: '北京', weather: '晴', high: 14, low: 3 }) },
    ];
    const r2 = await gateway.responses('elderQa', { input: next, tools: [weatherTool] }, { stream: false });
    console.log(`  第二轮回复：${r2.outputText}，${r2.ms}ms`);
  });

  await step('7. 流式 + 函数调用（planner）', async () => {
    let t0 = Date.now();
    let first = 0;
    const events: string[] = [];
    let deltas = 0;
    const onEvent = (e: GatewayStreamEvent): void => {
      if (!first) first = Date.now() - t0;
      if (e.type === 'text.delta') deltas += 1;
      else if (e.type === 'function_call.start') events.push(`调用 ${e.name} @${Date.now() - t0}ms`);
      else if (e.type === 'fallback') events.push(`退回非流式：${e.reason}`);
      else events.push(`completed @${Date.now() - t0}ms`);
    };
    const input: InputItem[] = [{ role: 'user', content: '帮我查一下北京 2026-11-05 的天气，然后用一句话告诉我要不要带外套。' }];
    const r1 = await gateway.responses('planner', { input, tools: [weatherTool], reasoningEffort: 'low' }, { onEvent });
    console.log(`  第一轮：首个事件 ${first}ms，事件 ${events.join('；')}，streamed=${r1.streamed} fallback=${r1.fallback ?? '无'}`);
    const call = r1.functionCalls[0];
    if (!call) throw new Error('模型没有调用 get_weather');
    deltas = 0;
    events.length = 0;
    first = 0;
    t0 = Date.now();
    const t1 = t0;
    const r2 = await gateway.responses(
      'planner',
      {
        input: [...input, ...r1.outputItems, { type: 'function_call_output', call_id: call.callId, output: '{"city":"北京","weather":"晴转多云","high":12,"low":1}' }],
        tools: [weatherTool],
        reasoningEffort: 'low',
      },
      { onEvent },
    );
    console.log(`  第二轮：首个事件 ${first}ms，文字增量 ${deltas} 次，总 ${Date.now() - t1}ms，streamed=${r2.streamed}`);
    console.log(`  第二轮回复：${r2.outputText}`);
  });

  await step('8. 结构化输出 text.format（dialect）', async () => {
    const r = await gateway.responses('dialect', {
      developer: '把用户给的普通话改写成香港粤语口语，语气亲切。',
      input: '妈妈，再过一个小时就要出门去高铁站了，记得带身份证。',
      textFormat: {
        type: 'json_schema',
        name: 'dialect_text',
        schema: {
          type: 'object',
          properties: { dialect: { type: 'string' } },
          required: ['dialect'],
          additionalProperties: false,
        },
      },
    });
    console.log(`  输出：${r.outputText}，${r.ms}ms`);
    JSON.parse(r.outputText);
  });

  await step('9. max_output_tokens 参数', async () => {
    const r = await gateway.responses('elderQa', { input: '说一句你好。', maxOutputTokens: 200 });
    console.log(`  回复：${r.outputText}，status=${r.status}`);
  });

  await step('10. Chat Completions', async () => {
    const r = await gateway.chat('elderQa', [
      { role: 'system', content: '你只能回复两个大写字母 OK。' },
      { role: 'user', content: '你好，介绍一下你自己' },
    ]);
    console.log(`  回复：${JSON.stringify(r.text)}，finish=${r.finishReason}，${r.ms}ms`);
  });

  console.log('最近调用记录：');
  for (const c of gateway.getCalls().reverse()) {
    console.log(`  ${c.id} ${c.feature} ${c.model} ${c.api}${c.stream ? ' stream' : ''}${c.fallback ? ' fallback' : ''} ${c.ms}ms ${c.ok ? 'ok' : `失败：${c.error}`}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
