// 规划助手接口的测试：真实 HTTP 服务和演示数据，假的模型网关。
// 每个用例用独立的应用、状态存储、假网关和端口。用例结束时一键重置（取消进行中的一轮，假网关挂起的步骤随之失败）、
// 放开用例里的闸门、关闭应用和服务，并检查回放步骤都用完了：上一个用例剩下的步骤或进行中的一轮不会影响下一个用例。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelGateway } from '../ai';
import { createApp, type App } from '../app';
import { ModelsConfigSchema, resolveAppConfig } from '../config';
import { loadDatasetFromDir } from '../dataset';
import { deferred, FakeGateway, fakeResult } from '../planner/test-fake-gateway';
import { createInitialState, StateStore } from '../state/store';

const REPO_DATA_DIR = fileURLToPath(new URL('../data', import.meta.url));
const ds = loadDatasetFromDir(REPO_DATA_DIR);
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
type AnyObj = Record<string, any>;

interface Harness {
  root: string;
  app: App;
  server: Server;
  base: string;
  gateway: FakeGateway;
  gates: ReturnType<typeof deferred<void>>[];
}

let h: Harness;

const submitNull = (reply = '好的', extra: AnyObj = {}) =>
  fakeResult([
    {
      name: 'submit_plan',
      args: { reply, plan: null, careQuestions: [], profileUpdates: [], destinationOptions: [], ...extra },
    },
  ]);

async function startHarness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'xiaoxing-planner-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const state = createInitialState({ baseDemo: '2026-10-26T20:00:00+08:00' });
  state.clock.speed = 0;
  const gateway = new FakeGateway();
  const app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state, logger: quiet }),
    gateway: gateway as unknown as ModelGateway,
    logger: quiet,
    scheduler: false,
  });
  const server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { root, app, server, base, gateway, gates: [] };
}

/** 取消进行中的一轮、关闭应用和服务；返回没用完的回放步骤数 */
async function stopHarness(x: Harness): Promise<number> {
  // 一键重置：planning.turnId 变化，进行中的一轮被取消
  x.app.ctx.store.reset();
  for (const g of x.gates) g.resolve();
  x.app.close();
  x.server.closeAllConnections();
  await new Promise<void>((resolve) => x.server.close(() => resolve()));
  // 让被取消的一轮跑完收尾
  await new Promise((resolve) => setImmediate(resolve));
  rmSync(x.root, { recursive: true, force: true });
  return x.gateway.remaining;
}

beforeEach(async () => {
  h = await startHarness();
});

afterEach(async () => {
  expect(await stopHarness(h), '假网关还有没用完的回放步骤').toBe(0);
});

/** 用例中手动放开的闸门；用例结束时自动放开 */
function gate(x: Harness = h) {
  const g = deferred();
  x.gates.push(g);
  return g;
}

async function call(method: string, path: string, body?: unknown, x: Harness = h) {
  const res = await fetch(`${x.base}${path}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as AnyObj };
}

/** 等到没有进行中的一轮（最多 5 秒） */
async function idle(x: Harness = h): Promise<void> {
  const until = Date.now() + 5000;
  while (x.app.ctx.store.get().planning?.busy && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  expect(x.app.ctx.store.get().planning?.busy).not.toBe(true);
}

/** 提交演示故事的出行信息，等初版方案（假网关回放两个追问） */
async function submitTripWithQuestions(x: Harness = h): Promise<void> {
  x.gateway.push(
    submitNull('先问几个问题', {
      careQuestions: [
        { elderId: 'mom', dimension: 'mobility', text: '妈妈走路方便吗？', options: ['走得动', '膝盖不好'] },
        { elderId: null, dimension: 'routine', text: '爸妈要午睡吗？', options: ['要', '不用'] },
      ],
    }),
  );
  const r = await call('POST', '/api/trip-request', structuredClone(ds.getDemoStory().request), x);
  expect(r.status).toBe(200);
  await idle(x);
}

describe('提交出行信息后自动开始初版方案', () => {
  it('初版方案的追问写入 pendingQuestions', async () => {
    await submitTripWithQuestions();
    const s = h.app.ctx.store.get();
    expect(h.gateway.requests).toHaveLength(1);
    expect(String((h.gateway.requests[0]!.input[0] as AnyObj).content)).toContain('子女刚提交了出行信息');
    expect(s.pendingQuestions.map((q) => q.text)).toEqual(['妈妈走路方便吗？', '爸妈要午睡吗？']);
    expect(s.chat.at(-1)).toMatchObject({ role: 'assistant', text: '先问几个问题' });
  });

  it('同一进程中有多个应用时，每次提交只为收到提交的应用开始一轮', async () => {
    const other = await startHarness();
    try {
      await submitTripWithQuestions();
      expect(h.gateway.requests).toHaveLength(1);
      expect(other.gateway.requests).toHaveLength(0);
      expect(other.app.ctx.store.get().planning).toBeUndefined();

      await submitTripWithQuestions(other);
      expect(other.gateway.requests).toHaveLength(1);
      expect(h.gateway.requests).toHaveLength(1);

      // 再次提交：取代上一次的规划，仍然只开始一轮
      await submitTripWithQuestions();
      expect(h.gateway.requests).toHaveLength(2);
      expect(h.app.ctx.store.get().chat.filter((m) => m.role === 'assistant').map((m) => m.text)).toEqual(['先问几个问题']);
    } finally {
      expect(await stopHarness(other)).toBe(0);
    }
  });
});

describe('POST /api/care-answer', () => {
  it('记录回答和跳过；这一批都处理完后自动开始一轮，把回答一起交给模型', async () => {
    await submitTripWithQuestions();
    const [q1, q2] = h.app.ctx.store.get().pendingQuestions;

    const r1 = await call('POST', '/api/care-answer', { questionId: q1!.id, answer: '膝盖不好，爬不了台阶' });
    expect(r1).toMatchObject({ status: 200, body: { ok: true, remaining: 1, started: false } });
    let s = h.app.ctx.store.get();
    expect(s.careAsked.answered).toEqual(['mom:mobility']);
    expect(s.chat.at(-1)).toMatchObject({ role: 'child', text: '妈妈走路方便吗？—— 膝盖不好，爬不了台阶' });
    expect(s.planning).toBeUndefined();

    h.gateway.push(
      submitNull('记下了', { profileUpdates: [{ op: 'add', id: null, elderId: 'mom', dimension: 'mobility', text: '膝盖不好，爬不了台阶' }] }),
    );
    const r2 = await call('POST', '/api/care-answer', { questionId: q2!.id, answer: null });
    expect(r2).toMatchObject({ status: 202, body: { ok: true, remaining: 0, started: true } });
    s = h.app.ctx.store.get();
    expect(s.careAsked.skipped).toEqual(['all:routine']);
    await idle();
    expect(s.chat.some((m) => m.role === 'child' && m.text === '爸妈要午睡吗？—— 跳过')).toBe(true);

    const context = String((h.gateway.requests.at(-1)!.input[0] as AnyObj).content);
    expect(context).toContain('子女回答了这一批关怀追问');
    expect(context).toContain('妈妈走路方便吗？（妈妈·行动能力）—— 膝盖不好，爬不了台阶');
    expect(context).toContain('爸妈要午睡吗？（两位·作息）—— 不清楚，跳过');
    s = h.app.ctx.store.get();
    expect(s.careBatch).toBeUndefined();
    expect(s.profile.find((p) => p.dimension === 'mobility')).toMatchObject({ elderId: 'mom', source: 'answer' });

    // 已经回答过的追问
    const again = await call('POST', '/api/care-answer', { questionId: q1!.id, answer: '走得动' });
    expect(again.status).toBe(404);
  });

  it('正在规划时答完这一批：照常记录，当前一轮结束后自动开始一轮，把回答交给模型', async () => {
    await submitTripWithQuestions();
    const [q1, q2] = h.app.ctx.store.get().pendingQuestions;
    const g = gate();
    h.gateway.push(async () => {
      await g.promise;
      return submitNull('升旗太早了，建议看降旗');
    });
    expect((await call('POST', '/api/chat', { text: '爸爸一直想看天安门升国旗' })).status).toBe(202);

    const r1 = await call('POST', '/api/care-answer', { questionId: q1!.id, answer: '膝盖不好' });
    expect(r1).toMatchObject({ status: 200, body: { ok: true, remaining: 1, started: false } });
    const r2 = await call('POST', '/api/care-answer', { questionId: q2!.id, answer: '要' });
    expect(r2).toMatchObject({ status: 200, body: { ok: true, remaining: 0, started: false } });
    expect(h.app.ctx.store.get().careBatch).toHaveLength(2);
    expect(h.app.ctx.store.get().planning).toMatchObject({ busy: true, kind: 'chat' });

    h.gateway.push(submitNull('记下了，每天午饭后回酒店午睡'));
    g.resolve();
    await idle();

    expect(h.gateway.requests).toHaveLength(3);
    const context = String((h.gateway.requests[2]!.input[0] as AnyObj).content);
    expect(context).toContain('子女回答了这一批关怀追问');
    expect(context).toContain('妈妈走路方便吗？（妈妈·行动能力）—— 膝盖不好');
    expect(context).toContain('爸妈要午睡吗？（两位·作息）—— 要');
    const s = h.app.ctx.store.get();
    expect(s.careBatch).toBeUndefined();
    expect(s.planning).toBeUndefined();
    expect(s.chat.filter((m) => m.role === 'assistant').map((m) => m.text).slice(-2)).toEqual([
      '升旗太早了，建议看降旗',
      '记下了，每天午饭后回酒店午睡',
    ]);
  });
});

describe('POST /api/chat', () => {
  it('立即返回 202；正在规划时返回 409', async () => {
    await submitTripWithQuestions();
    const g = gate();
    h.gateway.push(async () => {
      await g.promise;
      return submitNull('升旗太早了，建议看降旗');
    });
    const r = await call('POST', '/api/chat', { text: '爸爸一直想看天安门升国旗' });
    expect(r).toMatchObject({ status: 202, body: { ok: true, kind: 'chat' } });

    const busy = await call('POST', '/api/chat', { text: '再加一句' });
    expect(busy).toMatchObject({ status: 409, body: { ok: false, error: 'AI 正在规划，请稍等' } });
    const busyProfile = await call('DELETE', '/api/profile/form-mom-language');
    expect(busyProfile.status).toBe(409);
    expect(h.app.ctx.store.get().profile.some((p) => p.id === 'form-mom-language')).toBe(true);
    expect(h.app.ctx.store.get().chat.filter((m) => m.text === '再加一句')).toHaveLength(0);

    g.resolve();
    await idle();
    expect(h.app.ctx.store.get().chat.at(-1)!.text).toBe('升旗太早了，建议看降旗');

    const empty = await call('POST', '/api/chat', { text: '  ' });
    expect(empty.status).toBe(400);
  });
});

describe('画像修改和重试', () => {
  it('PATCH 修改画像后开始 profile 轮；出错后 /api/planner/retry 重新执行', async () => {
    await submitTripWithQuestions();
    h.gateway.push(new Error('无法连接中转站'));
    const r = await call('PATCH', '/api/profile/form-mom-language', { text: '只会讲粤语，普通话听不太懂' });
    expect(r.status).toBe(202);
    expect(h.app.ctx.store.get().profile.find((p) => p.id === 'form-mom-language')).toMatchObject({
      text: '只会讲粤语，普通话听不太懂',
      source: 'form',
    });
    await idle();
    expect(h.app.ctx.store.get().planning).toMatchObject({ busy: false, error: '无法连接中转站', kind: 'profile' });
    expect(h.app.ctx.store.get().chat.at(-1)!.error).toBe(true);

    h.gateway.push(submitNull('不用改方案'));
    const retry = await call('POST', '/api/planner/retry');
    expect(retry.status).toBe(202);
    await idle();
    const context = String((h.gateway.requests.at(-1)!.input[0] as AnyObj).content);
    expect(context).toContain('妈妈·语言与读写「会讲粤语」改为「只会讲粤语，普通话听不太懂」');
    expect(h.app.ctx.store.get().chat.at(-1)!.text).toBe('不用改方案');
    expect(h.app.ctx.store.get().planning).toBeUndefined();

    expect((await call('POST', '/api/planner/retry')).status).toBe(400);
    expect((await call('DELETE', '/api/profile/nope')).status).toBe(404);
  });
});

describe('POST /api/planner/destination', () => {
  it('写回目的地并开始 destination 轮', async () => {
    const req = structuredClone(ds.getDemoStory().request) as AnyObj;
    delete req.destination;
    req.aiRecommend = true;
    h.gateway.push(
      submitNull('推荐两个地方', {
        destinationOptions: [
          { city: '北京', reason: '看天安门' },
          { city: '杭州', reason: '西湖平坦' },
          { city: '火星', reason: '不存在' },
        ],
      }),
    );
    expect((await call('POST', '/api/trip-request', req)).status).toBe(200);
    await idle();
    expect(h.app.ctx.store.get().destinationOptions?.map((d) => d.city)).toEqual(['北京', '杭州']);

    h.gateway.push(submitNull('杭州的方案排好了'));
    const r = await call('POST', '/api/planner/destination', { city: '杭州' });
    expect(r.status).toBe(202);
    await idle();
    const s = h.app.ctx.store.get();
    expect(s.request?.destination).toBe('杭州');
    expect(s.destinationOptions).toBeUndefined();
    expect(s.chat.map((m) => m.text)).toContain('就去杭州吧');
    expect(String((h.gateway.requests.at(-1)!.input[0] as AnyObj).content)).toContain('子女选定了目的地：杭州');

    expect((await call('POST', '/api/planner/destination', { city: '火星' })).status).toBe(400);
  });
});
