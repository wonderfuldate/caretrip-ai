// 规划对话循环的单元测试：用假的模型网关回放函数调用序列，真实演示数据和状态存储。
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { profileFromTripRequest } from '../../shared/trip-request';
import type { DemoState, TripRequest } from '../../shared/types';
import { loadDatasetFromDir } from '../dataset';
import { createInitialState, StateStore } from '../state/store';
import { demoDraft } from '../orders/test-plan';
import { assemblePlan } from './assemble';
import { budgetNote } from './context';
import {
  PLANNER_ERROR_REPLY,
  PlannerBusyError,
  PlannerStartError,
  recoverStalePlanning,
  startPlannerTurn,
  type PlannerDeps,
} from './loop';
import { deferred, FakeGateway, fakeResult, type FakeCall, type FakeStep } from './test-fake-gateway';

const DATA_DIR = fileURLToPath(new URL('../data', import.meta.url));
const ds = loadDatasetFromDir(DATA_DIR);
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
type AnyObj = Record<string, any>;

function makeStore(edit?: (s: DemoState) => void): StateStore {
  const state = createInitialState({ baseDemo: '2026-10-26T20:00:00+08:00' });
  state.clock.speed = 0;
  const request = structuredClone(ds.getDemoStory().request) as TripRequest;
  state.request = request;
  state.profile = profileFromTripRequest(request);
  edit?.(state);
  return new StateStore({ state, logger: quiet });
}

function setup(steps: FakeStep[], edit?: (s: DemoState) => void) {
  const store = makeStore(edit);
  const gateway = new FakeGateway(steps);
  const deps: PlannerDeps = { store, dataset: ds, gateway, logger: quiet };
  return { store, gateway, deps };
}

const demoPlanDraft = (): AnyObj => ({
  legs: [
    { direction: 'outbound', mode: 'train', productId: 'G66', seatClass: 'first', seatPref: '靠过道' },
    { direction: 'return', mode: 'flight', productId: 'CZ3106', seatClass: 'economy', seatPref: null },
  ],
  serviceIds: [],
  pickup: { type: 'car', serviceId: 'bjw-car' },
  hotel: { hotelId: 'bj-hotel-xinqiao-novotel', roomTypeId: 'elder-twin' },
  days: [
    ['2026-10-29', 'bj-palace-museum', []],
    ['2026-10-30', 'bj-badaling', ['八达岭北索道']],
    ['2026-10-31', 'bj-summer-palace', []],
    ['2026-11-01', 'bj-temple-of-heaven', []],
  ].map(([date, attractionId, aids]) => ({
    date,
    title: '游玩',
    slots: [{ start: '09:00', end: '11:30', kind: 'attraction', attractionId, text: '上午游览', walkLevel: null, aids }],
  })),
});

const submitArgs = (plan: unknown, extra: AnyObj = {}): AnyObj => ({
  reply: '给爸妈排好了：去程坐高铁，返程坐飞机。',
  plan,
  careQuestions: [],
  profileUpdates: [],
  destinationOptions: [],
  ...extra,
});

const submit = (plan: unknown, extra: AnyObj = {}) => ({ name: 'submit_plan', args: submitArgs(plan, extra) });
const trains = { name: 'search_trains', args: { from: '广州', to: '北京', date: '2026-10-28', earliestDepart: '09:00', latestArrive: null } };
const hotels = { name: 'search_hotels', args: { city: '北京', nearStationId: 'bj-west', tags: null, maxPricePerNight: null } };

/** 最后一次请求的 input 中，某个 call_id 的 function_call_output */
function outputOf(gateway: FakeGateway, callIndex: number): AnyObj[] {
  const input = gateway.requests[callIndex]!.input;
  return input.filter((i: AnyObj) => i.type === 'function_call_output').map((i: AnyObj) => JSON.parse(i.output));
}

describe('runPlannerTurn：查询工具 → submit_plan', () => {
  it('执行查询工具、拼回结果，submit_plan 成功后在一次更新中应用回复、方案、画像和追问', async () => {
    const { store, gateway, deps } = setup([
      { calls: [trains, hotels] },
      {
        calls: [
          submit(demoPlanDraft(), {
            careQuestions: [
              { elderId: 'mom', dimension: 'mobility', text: '妈妈走路方便吗？', options: ['走得动', '膝盖不好', ' 膝盖不好 ', ''] },
              { elderId: 'dad', dimension: 'health', text: '爸爸身体有什么要注意的吗？', options: ['没有', '高血压'] },
              { elderId: null, dimension: 'routine', text: '爸妈要午睡吗？', options: ['要', '不用'] },
              { elderId: null, dimension: 'transportMode', text: '爸妈坐过飞机吗？', options: ['坐过', '没坐过'] },
            ],
            profileUpdates: [{ op: 'add', id: null, elderId: null, dimension: 'companion', text: '结婚 40 周年' }],
          }),
        ],
      },
    ]);
    const turn = startPlannerTurn(deps, { kind: 'initial' });
    expect(store.get().planning).toMatchObject({ busy: true, kind: 'initial', turnId: turn.turnId });
    const outcome = await turn.done;
    expect(outcome).toMatchObject({ status: 'ok', planChanged: true, modelCalls: 2 });

    // 第一次请求：开发者提示词、全部 9 个工具、一条结构化上下文
    const first = gateway.requests[0]!;
    expect(first.request.developer).toContain('孝行');
    expect(first.request.tools?.map((t) => t.name)).toHaveLength(9);
    expect(first.request.toolChoice).toBe('auto');
    expect(first.input).toHaveLength(1);
    const context = String((first.input[0] as AnyObj).content);
    expect(context).toContain('【出行信息】');
    expect(context).toContain('mom：妈妈');
    expect(context).toContain('[form-mom-language]');
    // 出发地和目的地的车站和机场，模型第一次调用就能并行查服务
    expect(context).toContain('【相关车站和机场】');
    expect(context).toContain('- gz-south：广州 广州南站（火车站）');
    expect(context).toContain('- pkx：北京 北京大兴国际机场（机场）');
    expect(context).toContain('【本轮】');
    // 第二次请求：拼回了函数调用和工具结果
    const outputs = outputOf(gateway, 1);
    expect(outputs[0]!.trains[0].id).toBe('G66');
    expect(outputs[1]!.hotels.length).toBeGreaterThan(0);

    const s = store.get();
    expect(s.planning).toBeUndefined();
    expect(s.plan?.total).toBe(9031);
    expect(s.plan?.legs.map((l) => l.productId)).toEqual(['G66', 'CZ3106']);
    const reply = s.chat.at(-1)!;
    expect(reply.role).toBe('assistant');
    expect(reply.text).toContain('给爸妈排好了');
    // 系统附上合计和超预算提示
    expect(reply.text).toContain('现在合计 9031 元，比预算 8000 元多 1031 元。');
    // 追问：最多 3 个，生成编号，选项去重去空
    expect(s.pendingQuestions.map((q) => q.dimension)).toEqual(['mobility', 'health', 'routine']);
    expect(s.pendingQuestions[0]).toMatchObject({ elderId: 'mom', options: ['走得动', '膝盖不好'] });
    expect(s.pendingQuestions[2]!.elderId).toBeUndefined();
    expect(new Set(s.pendingQuestions.map((q) => q.id)).size).toBe(3);
    // 画像：elderId 为 null 时每位长辈各加一条；初版方案时来源为 AI 推断
    const added = s.profile.filter((p) => p.text === '结婚 40 周年');
    expect(added.map((p) => p.elderId).sort()).toEqual(['dad', 'mom']);
    expect(added.every((p) => p.source === 'inferred')).toBe(true);
  });

  it('chat 轮追加子女的话，plan 为 null 时方案不变、不附合计', async () => {
    const { store, deps } = setup([{ calls: [submit(null, { reply: '升旗要凌晨四五点出门排队，建议改看傍晚的降旗。' })] }]);
    const t1 = startPlannerTurn(deps, { kind: 'chat', text: '爸爸一直想看天安门升国旗' });
    expect(store.get().chat.at(-1)).toMatchObject({ role: 'child', text: '爸爸一直想看天安门升国旗' });
    await t1.done;
    const s = store.get();
    expect(s.plan).toBeUndefined();
    expect(s.chat.at(-1)).toMatchObject({ role: 'assistant', text: '升旗要凌晨四五点出门排队，建议改看傍晚的降旗。' });
  });
});

describe('runPlannerTurn：submit_plan 校验失败', () => {
  it('编号错误时把错误交还模型，重试后成功', async () => {
    const bad = demoPlanDraft();
    bad.legs[0].productId = 'G9999';
    const { store, gateway, deps } = setup([{ calls: [submit(bad)] }, { calls: [submit(demoPlanDraft())] }]);
    const outcome = await startPlannerTurn(deps, { kind: 'initial' }).done;
    expect(outcome.status).toBe('ok');
    expect(gateway.requests).toHaveLength(2);
    const errors = outputOf(gateway, 1);
    expect(errors[0]!.error).toContain('去程车次 G9999 不存在');
    expect(store.get().plan?.legs[0]!.productId).toBe('G66');
  });

  it('重试 2 次仍失败按出错处理：追加出错提示，方案和对话不变，可以重试', async () => {
    const bad = demoPlanDraft();
    bad.hotel.roomTypeId = 'presidential';
    const { store, gateway, deps } = setup([{ calls: [submit(bad)] }, { calls: [submit(bad)] }, { calls: [submit(bad)] }]);
    // 先放一份已有的方案
    const first = new FakeGateway([{ calls: [submit(demoPlanDraft())] }]);
    await startPlannerTurn({ ...deps, gateway: first }, { kind: 'initial' }).done;
    const planBefore = store.get().plan;
    expect(planBefore).toBeDefined();

    const outcome = await startPlannerTurn(deps, { kind: 'chat', text: '酒店便宜一点' }).done;
    expect(outcome.status).toBe('error');
    expect(gateway.requests).toHaveLength(3);
    const s = store.get();
    expect(s.plan).toEqual(planBefore);
    expect(s.chat.map((m) => m.text).slice(-2)).toEqual(['酒店便宜一点', PLANNER_ERROR_REPLY]);
    expect(s.chat.at(-1)!.error).toBe(true);
    expect(s.planning).toMatchObject({ busy: false, kind: 'chat', lastTurn: { kind: 'chat', text: '酒店便宜一点' } });
    expect(s.planning?.error).toContain('方案校验没有通过');

    // 重试：去掉出错提示，不重复追加子女的话
    gateway.push({ calls: [submit(null, { reply: '好的' })] });
    const retried = await startPlannerTurn(deps, { kind: 'retry' }).done;
    expect(retried.status).toBe('ok');
    const after = store.get();
    expect(after.chat.filter((m) => m.error)).toHaveLength(0);
    expect(after.chat.filter((m) => m.text === '酒店便宜一点')).toHaveLength(1);
    expect(after.chat.at(-1)!.text).toBe('好的');
    expect(after.planning).toBeUndefined();
    // 重试用的是上一轮的输入
    expect(String((gateway.requests.at(-1)!.input[0] as AnyObj).content)).toContain('子女说：“酒店便宜一点”');
  });

  it('模型调用出错（超时、网络）按出错处理', async () => {
    const { store, deps } = setup([new Error('调用超时（超过 60 秒）')]);
    const outcome = await startPlannerTurn(deps, { kind: 'initial' }).done;
    expect(outcome).toMatchObject({ status: 'error', error: '调用超时（超过 60 秒）' });
    expect(store.get().planning).toMatchObject({ busy: false, error: '调用超时（超过 60 秒）', lastTurn: { kind: 'initial' } });
    expect(store.get().chat.at(-1)).toMatchObject({ role: 'assistant', text: PLANNER_ERROR_REPLY, error: true });
  });
});

describe('runPlannerTurn：强制调用 submit_plan', () => {
  it('模型只回复文字时，用 tool_choice 强制 submit_plan 再调用一次', async () => {
    const { store, gateway, deps } = setup([{ text: '好的，我来安排。' }, { calls: [submit(null, { reply: '好的' })] }]);
    const outcome = await startPlannerTurn(deps, { kind: 'chat', text: '你好' }).done;
    expect(outcome.status).toBe('ok');
    expect(gateway.requests.map((r) => r.request.toolChoice)).toEqual(['auto', { type: 'function', name: 'submit_plan' }]);
    // 第二次的 input 带上了模型的文字和提示
    const second = gateway.requests[1]!.input;
    expect(second.some((i: AnyObj) => i.type === 'message' && i.role === 'assistant')).toBe(true);
    expect(String((second.at(-1) as AnyObj).content)).toContain('submit_plan');
    expect(store.get().chat.at(-1)!.text).toBe('好的');
  });

  it('强制后仍没有调用 submit_plan 按出错处理', async () => {
    const { store, deps } = setup([{ text: '嗯' }, { text: '嗯嗯' }]);
    const outcome = await startPlannerTurn(deps, { kind: 'chat', text: '你好' }).done;
    expect(outcome.status).toBe('error');
    expect(store.get().planning?.error).toContain('没有提交方案');
  });

  it('最后一次模型调用强制 submit_plan', async () => {
    const steps: FakeStep[] = [{ calls: [trains] }, { calls: [trains] }, { calls: [submit(null)] }];
    const { gateway, deps } = setup(steps);
    const outcome = await startPlannerTurn(deps, { kind: 'chat', text: '你好' }, { maxModelCalls: 3 }).done;
    expect(outcome.status).toBe('ok');
    expect(gateway.requests.at(-1)!.request.toolChoice).toEqual({ type: 'function', name: 'submit_plan' });
  });
});

describe('进度推送', () => {
  it('按工具名映射进度文字，去重后逐条推送', async () => {
    const seen: string[][] = [];
    const { store, deps } = setup([
      { calls: [trains, { ...trains }, hotels] },
      { calls: [{ name: 'search_flights', args: { from: '北京', to: '广州', date: '2026-11-01', earliestDepart: null, latestArrive: null } }, trains] },
      { calls: [submit(null)] },
    ]);
    store.subscribe((s) => {
      if (s.planning?.busy) seen.push([...s.planning.progress]);
    });
    await startPlannerTurn(deps, { kind: 'chat', text: '你好' }).done;
    const distinct = seen.filter((p, i) => i === 0 || p.length !== seen[i - 1]!.length);
    expect(distinct.at(-1)).toEqual(['正在查高铁', '正在挑选适老酒店', '正在查航班', '正在整理方案']);
    // 每个新进度只推送一次
    expect(seen.filter((p) => p.length === 1)).toHaveLength(1);
  });
});

describe('回放完整的函数调用序列：并行查询 → submit_plan（演示主线）', () => {
  // 第一次调用并行查高铁、航班、酒店、景点和 4 个车站机场的服务；第二次提交演示方案草稿
  const queries: FakeCall[] = [
    trains,
    { name: 'search_flights', args: { from: '北京', to: '广州', date: '2026-11-01', earliestDepart: null, latestArrive: null } },
    hotels,
    { name: 'search_attractions', args: { city: '北京', date: '2026-10-29', maxWalkLevel: null } },
    ...['gz-south', 'bj-west', 'pkx', 'can'].map((stationId) => ({ name: 'list_services', args: { stationId } })),
  ];
  const reply = '给爸妈排好了：去程坐 G66 一等座，返程坐 CZ3106 回广州，北京西站有专车接。';
  const replay = (): FakeStep[] => [{ calls: queries }, { calls: [submit(demoDraft(), { reply })] }];
  const PROGRESS = ['正在查高铁', '正在查航班', '正在挑选适老酒店', '正在安排景点', '正在预约车站服务', '正在整理方案'];

  /** 记录进行中的一轮每次进度变化后的 progress（去掉空的和没有变化的） */
  function trackProgress(store: StateStore): string[][] {
    const steps: string[][] = [];
    store.subscribe((s) => {
      const p = s.planning?.busy ? s.planning.progress : [];
      if (p.length > 0 && p.length !== steps.at(-1)?.length) steps.push([...p]);
    });
    return steps;
  }

  /** 从 first 开始的两次请求是回放序列：工具结果拼回第二次请求，方案、回复和预算提示已应用 */
  function expectReplayApplied(store: StateStore, gateway: FakeGateway, first: number): void {
    const second = gateway.requests[first + 1]!.input as AnyObj[];
    const calls = second.filter((i) => i.type === 'function_call');
    const outputs = second.filter((i) => i.type === 'function_call_output');
    expect(calls.map((c) => c.name)).toEqual(queries.map((q) => q.name));
    expect(outputs).toHaveLength(queries.length);
    expect(outputs.map((o) => o.call_id)).toEqual(calls.map((c) => c.call_id));
    const [tr, fl, ho, at, ...svc] = outputs.map((o) => JSON.parse(o.output) as AnyObj);
    expect([tr, fl, ho, at, ...svc].filter((o) => 'error' in o!)).toEqual([]);
    expect(tr!.trains.map((t: AnyObj) => t.id)).toContain('G66');
    expect(fl!.flights.map((f: AnyObj) => f.id)).toContain('CZ3106');
    expect(ho!.hotels.map((h: AnyObj) => h.id)).toContain('bj-hotel-xinqiao-novotel');
    expect(at!.attractions.map((a: AnyObj) => a.id)).toContain('bj-palace-museum');
    expect(svc.flatMap((o) => o!.services.map((x: AnyObj) => x.id))).toEqual(
      expect.arrayContaining(['gzs-guide', 'bjw-car', 'pkx-wheelchair', 'pkx-priority', 'can-wheelchair']),
    );

    const s = store.get();
    const assembled = assemblePlan(demoDraft(), s.request!, ds);
    if (!assembled.ok) throw new Error(`组装失败：${assembled.errors.join('；')}`);
    expect(s.planning).toBeUndefined();
    expect(s.plan?.total).toBe(assembled.plan.total);
    expect(s.plan).toEqual(assembled.plan);
    const last = s.chat.at(-1)!;
    expect(last).toMatchObject({ role: 'assistant', text: `${reply}\n${budgetNote(assembled.plan, s.request!.budget)}` });
    expect(last.text.endsWith('现在合计 9031 元，比预算 8000 元多 1031 元。')).toBe(true);
    expect(last.error).toBeUndefined();
  }

  it('工具结果按调用拼回第二次请求，进度按出现顺序去重推送，方案合计与 assemblePlan 一致并附上预算提示', async () => {
    const { store, gateway, deps } = setup(replay());
    const progress = trackProgress(store);
    const outcome = await startPlannerTurn(deps, { kind: 'initial' }).done;
    expect(outcome).toMatchObject({ status: 'ok', planChanged: true, modelCalls: 2 });
    expect(gateway.requests).toHaveLength(2);
    expect(gateway.requests[0]!.request.parallelToolCalls).toBe(true);
    // 每条进度推送一次，按工具出现的顺序（4 次 list_services 只推一条）
    expect(progress).toEqual(PROGRESS.map((_, i) => PROGRESS.slice(0, i + 1)));
    expectReplayApplied(store, gateway, 0);
  });

  it('第一次网关调用抛错时本轮按出错处理；重试时同样的回放序列成功', async () => {
    const { store, gateway, deps } = setup([new Error('无法连接中转站'), ...replay()]);
    const progress = trackProgress(store);
    const failed = await startPlannerTurn(deps, { kind: 'initial' }).done;
    expect(failed).toMatchObject({ status: 'error', error: '无法连接中转站', modelCalls: 1 });
    let s = store.get();
    expect(s.plan).toBeUndefined();
    expect(s.planning).toMatchObject({ busy: false, kind: 'initial', progress: [], error: '无法连接中转站', lastTurn: { kind: 'initial' } });
    expect(s.chat).toEqual([expect.objectContaining({ role: 'assistant', text: PLANNER_ERROR_REPLY, error: true })]);
    expect(progress).toEqual([]);

    const retried = await startPlannerTurn(deps, { kind: 'retry' }).done;
    expect(retried).toMatchObject({ status: 'ok', planChanged: true, modelCalls: 2 });
    expect(gateway.requests).toHaveLength(3);
    expect(gateway.remaining).toBe(0);
    // 重试用上一轮同样的上下文重新开始
    expect(gateway.requests[1]!.input).toEqual(gateway.requests[0]!.input);
    expect(progress).toEqual(PROGRESS.map((_, i) => PROGRESS.slice(0, i + 1)));
    expectReplayApplied(store, gateway, 1);
    // 出错提示由重试的回复取代
    s = store.get();
    expect(s.chat.filter((m) => m.error)).toHaveLength(0);
    expect(s.chat).toHaveLength(1);
  });
});

describe('同一时间只允许一轮', () => {
  it('busy 时新的请求抛出 PlannerBusyError，状态不变', async () => {
    const gate = deferred();
    const { store, deps } = setup([
      async () => {
        await gate.promise;
        return fakeResult([submit(null)]);
      },
    ]);
    const turn = startPlannerTurn(deps, { kind: 'chat', text: '第一句' });
    const version = store.version;
    expect(() => startPlannerTurn(deps, { kind: 'chat', text: '第二句' })).toThrow(PlannerBusyError);
    expect(store.version).toBe(version);
    gate.resolve();
    await turn.done;
    expect(store.get().chat.filter((m) => m.role === 'child').map((m) => m.text)).toEqual(['第一句']);
  });

  it('重新提交出行信息（supersede）取消进行中的一轮，旧结果丢弃', async () => {
    const gate = deferred();
    const { store, deps } = setup([
      async (_req, opts) => {
        await new Promise<void>((resolve) => opts.signal?.addEventListener('abort', () => resolve(), { once: true }));
        await gate.promise;
        return fakeResult([submit(null, { reply: '旧的' })]);
      },
      { calls: [submit(null, { reply: '新的' })] },
    ]);
    const old = startPlannerTurn(deps, { kind: 'chat', text: '旧的一轮' });
    const fresh = startPlannerTurn(deps, { kind: 'initial', supersede: true });
    gate.resolve();
    expect((await old.done).status).toBe('superseded');
    expect((await fresh.done).status).toBe('ok');
    const texts = store.get().chat.map((m) => m.text);
    expect(texts).toContain('新的');
    expect(texts).not.toContain('旧的');
  });

  it('一键重置取消进行中的一轮：挂起的模型调用随之失败，结果丢弃', async () => {
    const gate = deferred();
    const { store, deps } = setup([
      async () => {
        await gate.promise;
        return fakeResult([submit(null, { reply: '旧的' })]);
      },
    ]);
    const turn = startPlannerTurn(deps, { kind: 'chat', text: '你好' });
    store.reset();
    expect((await turn.done).status).toBe('superseded');
    gate.resolve();
    expect(store.get().chat).toEqual([]);
    expect(store.get().planning).toBeUndefined();
  });

  it('没有出行信息、没有可重试的一轮时不能开始', () => {
    const { deps } = setup([], (s) => {
      delete s.request;
    });
    expect(() => startPlannerTurn(deps, { kind: 'initial' })).toThrow(PlannerStartError);
    const other = setup([]);
    expect(() => startPlannerTurn(other.deps, { kind: 'retry' })).toThrow('没有需要重试的规划');
  });

  it('服务重启后遗留的 busy 改为出错状态', () => {
    const store = makeStore((s) => {
      s.planning = { busy: true, kind: 'chat', turnId: 'turn-old', progress: ['正在查高铁'], startedAt: '2026-10-26T20:00:00+08:00', lastTurn: { kind: 'chat', text: '你好' } };
    });
    expect(recoverStalePlanning(store)).toBe(true);
    expect(store.get().planning).toMatchObject({ busy: false, error: '服务重启，上一轮规划中断', lastTurn: { kind: 'chat', text: '你好' } });
    expect(store.get().chat.at(-1)!.error).toBe(true);
  });
});
