// 规划对话循环（design.md 组件 7 和“关键流程：一轮规划对话”；需求 3～7）。
//
// 一轮 = 一次 startPlannerTurn：
// 1. 同步地在一次 store.update 中检查并占用 planning（busy 时抛 PlannerBusyError → 409），追加子女的话；
// 2. 异步地用 Responses API 流式调用 planner：执行查询工具，把 outputItems 和 function_call_output 拼回 input 继续，
//    最多 10 次模型调用、整轮最长 150 秒；收到 function_call.start 时按工具名推送进度；
// 3. 模型调用 submit_plan：校验失败把错误交还模型，最多重试 2 次；成功就在一次 store.update 中应用回复、方案、画像、追问和推荐目的地；
//    模型只回复文字没有调用 submit_plan 时，强制 tool_choice 为 submit_plan 再调用一次；
// 4. 出错（超时、网络、重试仍失败）时追加“AI 暂时没有响应，请点重试”，记录 lastTurn 供重试，方案和对话不变。
// 一键重置或重新提交出行信息后 planning.turnId 变化，进行中的一轮被取消，结果丢弃。
import { randomUUID } from 'node:crypto';
import { demoNow } from '../../shared/clock';
import type { CareQuestion, DemoState, DestinationChoice, PlanningKind, ProfileItem } from '../../shared/types';
import type { InputItem, ModelGateway, ResponsesRequest, ToolChoice } from '../ai';
import type { Dataset } from '../dataset';
import type { Logger, StateStore } from '../state/store';
import { applyProfileUpdates, filterCareQuestions, MAX_CARE_QUESTIONS, toPendingQuestions } from './care';
import { budgetNote, buildTurnContext, describeCareAnswers, type TurnKind } from './context';
import { PLANNER_PROMPT } from './prompt';
import { executeTool, PLANNER_TOOLS, submitPlan, type PlannerToolName, type SubmitPlanOutcome, type ToolContext } from './tools';

export const PLANNER_BUSY_MESSAGE = 'AI 正在规划，请稍等';
export const PLANNER_ERROR_REPLY = 'AI 暂时没有响应，请点重试';

export const DEFAULT_MAX_MODEL_CALLS = 10;
export const DEFAULT_MAX_SUBMIT_RETRIES = 2;
export const DEFAULT_TURN_TIMEOUT_MS = 150_000;
/** 网关没有提供 resolve 时单次调用的超时 */
const FALLBACK_CALL_TIMEOUT_MS = 60_000;

/** 工具名 → 进度文字（需求 3.1） */
export const TOOL_PROGRESS: Readonly<Record<PlannerToolName, string>> = {
  search_trains: '正在查高铁',
  search_flights: '正在查航班',
  search_hotels: '正在挑选适老酒店',
  search_attractions: '正在安排景点',
  list_services: '正在预约车站服务',
  get_station: '正在查看车站设施',
  get_weather: '正在查看天气',
  list_destinations: '正在挑选目的地',
  submit_plan: '正在整理方案',
};

/** 规划助手用到的模型网关方法（测试时可以传回放结果的假网关） */
export type PlannerGateway = Pick<ModelGateway, 'responses'> & Partial<Pick<ModelGateway, 'resolve'>>;

export interface PlannerDeps {
  store: StateStore;
  dataset: Dataset;
  gateway: PlannerGateway;
  logger: Logger;
}

export interface PlannerOptions {
  maxModelCalls?: number;
  maxSubmitRetries?: number;
  turnTimeoutMs?: number;
  /** 真实时间（毫秒），默认 Date.now */
  now?: () => number;
}

export interface PlannerTurnInput {
  kind: PlanningKind;
  /** chat：子女的话；destination：城市；profile：画像修改的说明；careAnswers 由 careBatch 生成，不用传 */
  text?: string;
  /** 追加到对话的子女消息；chat 默认为 text */
  childText?: string;
  /**
   * 在占用 planning 的同一次 store.update 中执行的修改（如写入选定的目的地、修改画像）；返回字符串时作为本轮的 text。
   * 抛错时状态不变，错误原样抛出。
   */
  prepare?: (draft: DemoState) => string | void;
  /** 取消进行中的一轮并开始新的一轮（提交出行信息后的初版方案） */
  supersede?: boolean;
}

export type TurnOutcome =
  | { status: 'ok'; turnId: string; reply: string; planChanged: boolean; modelCalls: number; ms: number }
  | { status: 'error'; turnId: string; error: string; modelCalls: number; ms: number }
  | { status: 'superseded'; turnId: string; modelCalls: number; ms: number };

export interface StartedTurn {
  turnId: string;
  kind: TurnKind;
  /** 本轮结束（成功、出错或被取消）时完成，不会 reject */
  done: Promise<TurnOutcome>;
}

/** 正在规划时又发起一轮 */
export class PlannerBusyError extends Error {
  readonly status = 409;
  constructor() {
    super(PLANNER_BUSY_MESSAGE);
    this.name = 'PlannerBusyError';
  }
}

/** 不能开始这一轮（还没有出行信息、没有可以重试的一轮等），status 为接口应返回的状态码 */
export class PlannerStartError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'PlannerStartError';
    this.status = status;
  }
}

/** 本轮失败的原因（会写入 planning.error） */
class TurnFailure extends Error {}
/** 本轮已被一键重置或新的一轮取代 */
class TurnSuperseded extends Error {}

interface Runtime {
  turnId: string;
  controller: AbortController;
}

/** 每个状态存储上正在进行的一轮（进程内） */
const runtimes = new WeakMap<StateStore, Runtime>();
const watched = new WeakSet<StateStore>();

/** planning.turnId 变化（一键重置、新的一轮）时取消进行中的模型调用 */
function watchStore(store: StateStore): void {
  if (watched.has(store)) return;
  watched.add(store);
  store.subscribe((state) => {
    const rt = runtimes.get(store);
    if (rt && state.planning?.turnId !== rt.turnId) {
      runtimes.delete(store);
      rt.controller.abort();
    }
  });
}

const newId = (prefix: string) => () => `${prefix}-${randomUUID().slice(0, 8)}`;

function demoIso(store: StateStore, now: () => number): string {
  return demoNow(store.get().clock, now());
}

/** 当前是否有进行中的一轮 */
export function isPlanning(state: Pick<DemoState, 'planning'>): boolean {
  return state.planning?.busy === true;
}

/**
 * 开始一轮规划。同步完成状态检查和占用（busy 时抛 PlannerBusyError，不能开始时抛 PlannerStartError），
 * 模型调用在后台进行，结果通过 done 返回。
 */
export function startPlannerTurn(deps: PlannerDeps, input: PlannerTurnInput, options: PlannerOptions = {}): StartedTurn {
  const { store } = deps;
  const now = options.now ?? Date.now;
  watchStore(store);
  const turnId = `turn-${randomUUID().slice(0, 8)}`;

  const started = store.update((d) => {
    if (d.planning?.busy && !input.supersede) throw new PlannerBusyError();
    const at = demoNow(d.clock, now());
    let kind: TurnKind;
    let text: string;
    let careAnswers: string | undefined;
    if (input.kind === 'retry') {
      const last = d.planning?.lastTurn;
      if (!last || d.planning?.error === undefined) throw new PlannerStartError('没有需要重试的规划');
      kind = last.kind;
      text = last.text;
      careAnswers = last.careAnswers;
      // 上一次的出错提示由这次重试取代
      d.chat = d.chat.filter((m) => !m.error);
    } else {
      kind = input.kind;
      text = (input.text ?? '').trim();
      if (kind === 'chat' && text === '') throw new PlannerStartError('请输入要对 AI 说的话');
    }
    if (!d.request) throw new PlannerStartError('请先提交出行信息', 409);
    const prepared = input.prepare?.(d);
    if (typeof prepared === 'string') text = prepared;

    if (input.kind !== 'retry') {
      if (kind === 'initial') {
        delete d.careBatch;
        delete d.destinationOptions;
      } else if (d.careBatch && d.careBatch.length > 0) {
        // 已回答还没交给模型的追问随本轮一起交给模型
        const desc = describeCareAnswers(d.careBatch, d.request.elders);
        if (kind === 'careAnswers') text = desc;
        else careAnswers = desc;
        delete d.careBatch;
      }
      if (kind === 'careAnswers' && text === '') throw new PlannerStartError('没有需要交给 AI 的追问回答');
      const childText = input.childText ?? (kind === 'chat' ? text : undefined);
      if (childText) d.chat.push({ role: 'child', text: childText, at });
    }
    d.planning = {
      busy: true,
      kind,
      turnId,
      progress: [],
      startedAt: at,
      lastTurn: { kind, text, ...(careAnswers ? { careAnswers } : {}) },
    };
    return { kind, text, careAnswers };
  });

  const previous = runtimes.get(store);
  if (previous) previous.controller.abort();
  const controller = new AbortController();
  runtimes.set(store, { turnId, controller });

  const done = runTurn(deps, { turnId, ...started, controller }, options);
  return { turnId, kind: started.kind, done };
}

interface TurnRun {
  turnId: string;
  kind: TurnKind;
  text: string;
  careAnswers: string | undefined;
  controller: AbortController;
}

async function runTurn(deps: PlannerDeps, run: TurnRun, options: PlannerOptions): Promise<TurnOutcome> {
  const { store, logger } = deps;
  const now = options.now ?? Date.now;
  const timeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const t0 = now();
  const deadline = t0 + timeoutMs;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    run.controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const isCurrent = () => store.get().planning?.turnId === run.turnId;
  const counter = { calls: 0 };

  try {
    const outcome = await converse(deps, run, { ...options, deadline, isCurrent, counter });
    const applied = store.update((d) => applySuccess(d, run, outcome, deps, demoNow(d.clock, now())));
    if (!applied) return { status: 'superseded', turnId: run.turnId, modelCalls: counter.calls, ms: now() - t0 };
    // 子女在本轮进行中答完了一批追问：接着把它们交给模型
    startCareAnswersTurnIfReady(deps, options);
    const last = store.get().chat.at(-1);
    return {
      status: 'ok',
      turnId: run.turnId,
      reply: last?.role === 'assistant' ? last.text : '',
      planChanged: outcome.plan !== null,
      modelCalls: counter.calls,
      ms: now() - t0,
    };
  } catch (err) {
    if (!isCurrent() || err instanceof TurnSuperseded) {
      return { status: 'superseded', turnId: run.turnId, modelCalls: counter.calls, ms: now() - t0 };
    }
    const message = timedOut
      ? `规划超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`
      : err instanceof Error
        ? err.message
        : String(err);
    logger.warn(`[xiaoxing] 规划助手本轮出错（${run.kind}）：${message}`);
    store.update((d) => {
      if (d.planning?.turnId !== run.turnId) return;
      d.chat.push({ role: 'assistant', text: PLANNER_ERROR_REPLY, at: demoNow(d.clock, now()), error: true });
      d.planning = { ...d.planning, busy: false, error: message };
    });
    return { status: 'error', turnId: run.turnId, error: message, modelCalls: counter.calls, ms: now() - t0 };
  } finally {
    clearTimeout(timer);
    if (runtimes.get(store)?.turnId === run.turnId) runtimes.delete(store);
  }
}

interface ConverseOptions extends PlannerOptions {
  deadline: number;
  isCurrent: () => boolean;
  counter: { calls: number };
}

const FORCE_SUBMIT: ToolChoice = { type: 'function', name: 'submit_plan' };
const NUDGE_SUBMIT = '（系统提示）本轮还没有调用 submit_plan。请把要回复子女的话放进 reply，按要求填写其余字段，调用 submit_plan 结束本轮。';

/** 函数调用循环：返回 submit_plan 校验通过的结果；失败时抛出 TurnFailure 或网关错误 */
async function converse(deps: PlannerDeps, run: TurnRun, o: ConverseOptions): Promise<SubmitPlanOutcome> {
  const { store, dataset, gateway } = deps;
  const now = o.now ?? Date.now;
  const maxCalls = o.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS;
  const maxRetries = o.maxSubmitRetries ?? DEFAULT_MAX_SUBMIT_RETRIES;
  const callTimeout = gateway.resolve?.('planner').timeoutMs ?? FALLBACK_CALL_TIMEOUT_MS;

  const state = store.get();
  const request = state.request;
  if (!request) throw new TurnFailure('还没有出行信息');
  const toolCtx: ToolContext = { dataset, request };
  const cities = [request.origin, ...(request.destination ? [request.destination] : [])];
  const stations = cities.flatMap((c) => dataset.stationsInCity(c));
  const input: InputItem[] = [
    {
      role: 'user',
      content: buildTurnContext(state, run.kind, run.text, {
        now: demoIso(store, now),
        stations,
        ...(run.careAnswers ? { extraCareAnswers: run.careAnswers } : {}),
      }),
    },
  ];

  const pushProgress = (label: string | undefined): void => {
    if (!label || !o.isCurrent()) return;
    if (store.get().planning?.progress.includes(label)) return;
    store.update((d) => {
      if (d.planning?.turnId === run.turnId && !d.planning.progress.includes(label)) d.planning.progress.push(label);
    });
  };

  let failures = 0;
  let lastErrors: string[] = [];
  let forced = false;
  for (let i = 0; i < maxCalls; i += 1) {
    if (!o.isCurrent()) throw new TurnSuperseded();
    const remaining = o.deadline - now();
    if (remaining < 1000) throw new TurnFailure('规划超时');
    const toolChoice: ToolChoice = forced || i === maxCalls - 1 ? FORCE_SUBMIT : 'auto';
    const request: ResponsesRequest = {
      developer: PLANNER_PROMPT,
      input,
      tools: PLANNER_TOOLS,
      toolChoice,
      parallelToolCalls: true,
    };
    o.counter.calls += 1;
    const result = await gateway.responses('planner', request, {
      stream: true,
      signal: run.controller.signal,
      timeoutMs: Math.min(callTimeout, remaining),
      onEvent: (e) => {
        if (e.type === 'function_call.start') pushProgress(TOOL_PROGRESS[e.name as PlannerToolName]);
      },
    });
    if (!o.isCurrent()) throw new TurnSuperseded();
    input.push(...result.outputItems);

    if (result.functionCalls.length === 0) {
      if (toolChoice !== 'auto') throw new TurnFailure('模型没有提交方案');
      forced = true;
      input.push({ role: 'user', content: NUDGE_SUBMIT });
      continue;
    }
    forced = false;

    let submitted: SubmitPlanOutcome | undefined;
    for (const call of result.functionCalls) {
      let output: unknown;
      if (call.name === 'submit_plan') {
        if (submitted) {
          output = { error: '本轮已经提交过 submit_plan' };
        } else {
          const outcome = submitPlan(call.arguments, toolCtx);
          if ('error' in outcome) {
            failures += 1;
            lastErrors = outcome.errors;
            output = { error: outcome.error };
          } else {
            submitted = outcome;
            output = { ok: true };
          }
        }
      } else {
        output = executeTool(call.name, call.arguments, toolCtx);
      }
      input.push({ type: 'function_call_output', call_id: call.callId, output: JSON.stringify(output) });
    }
    if (submitted) return submitted;
    if (failures > maxRetries) {
      throw new TurnFailure(`方案校验没有通过（已重试 ${maxRetries} 次）：${lastErrors.slice(0, 3).join('；')}`);
    }
  }
  throw new TurnFailure(
    failures > 0
      ? `方案校验没有通过：${lastErrors.slice(0, 3).join('；')}`
      : `模型调用了 ${maxCalls} 次仍没有提交方案`,
  );
}

/** 校验推荐目的地：必须是预置目的地，去重，最多 3 个 */
function validDestinationOptions(options: readonly DestinationChoice[], dataset: Dataset): DestinationChoice[] {
  const out: DestinationChoice[] = [];
  for (const o of options) {
    const dest = dataset.getDestination(o.city) ?? dataset.getDestination(dataset.resolveCity(o.city) ?? '');
    if (!dest || out.some((x) => x.city === dest.city)) continue;
    out.push({ city: dest.city, reason: o.reason.trim() });
    if (out.length >= 3) break;
  }
  return out;
}

/** 在一次 store.update 中应用 submit_plan 的结果；本轮已被取代时返回 false */
function applySuccess(d: DemoState, run: TurnRun, outcome: SubmitPlanOutcome, deps: PlannerDeps, at: string): boolean {
  if (d.planning?.turnId !== run.turnId || !d.request) return false;
  const { args, plan } = outcome;
  const elders = d.request.elders;

  let reply = args.reply.trim();
  if (plan) {
    d.plan = plan;
    reply = [reply, budgetNote(plan, d.request.budget)].filter((s) => s !== '').join('\n');
  }
  d.chat.push({ role: 'assistant', text: reply || '好的。', at });

  // 初版方案时没有子女的回答，画像更新来自 AI 对出行信息的推断
  const source: ProfileItem['source'] = run.kind === 'initial' || run.kind === 'destination' ? 'inferred' : 'answer';
  d.profile = applyProfileUpdates(d.profile, args.profileUpdates, { elders, source, newId: newId('p') });

  const careAsked = d.careAsked;
  const kept: CareQuestion[] = filterCareQuestions(d.pendingQuestions, { careAsked, plan: d.plan });
  const candidates = toPendingQuestions(args.careQuestions, elders, newId('q'));
  const fresh = filterCareQuestions(candidates, { careAsked, plan: d.plan, pending: kept });
  d.pendingQuestions = [...kept, ...fresh].slice(0, MAX_CARE_QUESTIONS);

  if (d.request.destination === undefined) {
    const options = validDestinationOptions(args.destinationOptions, deps.dataset);
    if (options.length > 0) d.destinationOptions = options;
  } else {
    delete d.destinationOptions;
  }
  delete d.planning;
  return true;
}

/** 追问都处理完、还有没交给模型的回答、并且没有进行中的一轮时，开始 careAnswers 轮；返回是否开始了 */
export function startCareAnswersTurnIfReady(deps: PlannerDeps, options: PlannerOptions = {}): StartedTurn | undefined {
  const s = deps.store.get();
  if (isPlanning(s) || s.planning?.error !== undefined) return undefined;
  if (s.pendingQuestions.length > 0 || !s.careBatch || s.careBatch.length === 0 || !s.request) return undefined;
  try {
    return startPlannerTurn(deps, { kind: 'careAnswers' }, options);
  } catch (err) {
    if (err instanceof PlannerBusyError || err instanceof PlannerStartError) return undefined;
    throw err;
  }
}

/**
 * 服务重启后，快照里可能留着 busy 为 true 的 planning（上一个进程在规划途中退出）。
 * 把它改为出错状态，子女端显示重试按钮。返回是否做了修改。
 */
export function recoverStalePlanning(store: StateStore, now: () => number = Date.now): boolean {
  const s = store.get();
  if (!s.planning?.busy || runtimes.has(store)) return false;
  store.update((d) => {
    if (!d.planning?.busy) return;
    d.chat.push({ role: 'assistant', text: PLANNER_ERROR_REPLY, at: demoNow(d.clock, now()), error: true });
    d.planning = { ...d.planning, busy: false, error: '服务重启，上一轮规划中断' };
  });
  return true;
}
