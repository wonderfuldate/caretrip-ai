// 测试用的假模型网关：按顺序回放事先写好的 ResponsesResult，记录每次请求。不依赖中转站。
import type { FunctionCall, InputItem, ResponsesCallOptions, ResponsesRequest, ResponsesResult } from '../ai';

export interface FakeCall {
  name: string;
  /** 对象会被序列化成 JSON 字符串；字符串原样作为 arguments */
  args: unknown;
}

/** 一步回放：模型输出（函数调用和文字）、抛出的错误，或自定义函数 */
export type FakeStep =
  | { calls?: FakeCall[]; text?: string }
  | ResponsesResult
  | Error
  | ((req: ResponsesRequest, opts: ResponsesCallOptions) => Promise<ResponsesResult> | ResponsesResult);

let seq = 0;

/** 组装一个 ResponsesResult */
export function fakeResult(calls: FakeCall[] = [], text = ''): ResponsesResult {
  const functionCalls: FunctionCall[] = calls.map((c) => {
    seq += 1;
    const args = typeof c.args === 'string' ? c.args : JSON.stringify(c.args);
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      parsed = undefined;
    }
    return { callId: `call_${seq}`, name: c.name, arguments: args, parsedArguments: parsed };
  });
  const outputItems: InputItem[] = [];
  if (text !== '') outputItems.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  for (const f of functionCalls) outputItems.push({ type: 'function_call', call_id: f.callId, name: f.name, arguments: f.arguments });
  return {
    feature: 'planner',
    model: 'fake-model',
    api: 'responses',
    status: 'completed',
    outputText: text,
    functionCalls,
    outputItems,
    ms: 1,
    streamed: true,
    raw: {},
  };
}

export class FakeGateway {
  readonly requests: { request: ResponsesRequest; input: InputItem[] }[] = [];
  private readonly steps: FakeStep[];

  constructor(steps: FakeStep[] = []) {
    this.steps = [...steps];
  }

  /** 追加回放步骤 */
  push(...steps: FakeStep[]): void {
    this.steps.push(...steps);
  }

  get remaining(): number {
    return this.steps.length;
  }

  async responses(_feature: string, request: ResponsesRequest, opts: ResponsesCallOptions = {}): Promise<ResponsesResult> {
    // input 在循环中会继续追加，这里保存一份副本
    const input = typeof request.input === 'string' ? [{ role: 'user' as const, content: request.input }] : [...request.input];
    this.requests.push({ request, input });
    const step = this.steps.shift();
    if (step === undefined) throw new Error('假网关没有更多的回放步骤');
    if (step instanceof Error) throw step;
    const pending = (async () =>
      typeof step === 'function' ? step(request, opts) : 'functionCalls' in step ? step : fakeResult(step.calls, step.text))();
    // 和真实网关一样，取消信号触发时立即失败（一键重置、新的一轮或测试结束时，挂起的步骤不会一直等下去）
    const result = await abortable(pending, opts.signal);
    // 和真实网关一样，按函数调用的顺序推送 function_call.start
    for (const call of result.functionCalls) opts.onEvent?.({ type: 'function_call.start', name: call.name, callId: call.callId });
    opts.onEvent?.({ type: 'completed', result });
    return result;
  }
}

/** 取消信号触发时以“调用已取消”失败；没有信号时原样返回 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  const cancelled = () => new Error('调用已取消');
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(cancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** 可以在测试中手动完成的 Promise */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
