// 演示主线的后端集成测试（任务 7 检查点：后端主链路）。
// 一个真实的 HTTP 服务（createApp + 真实演示数据），按演示主线依次调用接口：
// 填信息 → 规划 → 追问 → 修改（降旗、换便宜的酒店）→ 支付 → 送出 → 打开和位置共享 → 前一天提醒 → 陪行 → 晚点 →
// 问答 → 求助 → 会合和入住 → 游玩日 → 一键重置。
// 模型全部用假网关：规划、长辈问答、求助卡按顺序回放（FakeGateway），方言改写统一改成“粤：原文”（FakeDialectGateway）；
// 语音用真实的 SpeechService 配假的识别和合成引擎。不连中转站、不访问微软语音、不加载 SenseVoice。
// 调度器不自动启动：提醒到点用“倍速跑一小会儿再暂停 + 手动检查一次”模拟（和调度器每秒检查一次的效果相同）。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demoNow } from '../shared/clock';
import { selectNowCard } from '../shared/now-card';
import { formatYuan } from '../shared/order';
import { addMinutes } from '../shared/time';
import type { DemoState, Reminder, TripRequest } from '../shared/types';
import type { ModelGateway, ResponsesCallOptions, ResponsesRequest, ResponsesResult } from './ai';
import { createApp, type App } from './app';
import { ModelsConfigSchema, resolveAppConfig } from './config';
import { demoStartOf } from './demo/scheduler';
import { demoDraft, loadRealDataset } from './orders/test-plan';
import { assemblePlan } from './planner/assemble';
import { budgetNote } from './planner/context';
import type { PlanDraft } from './planner/submit-plan';
import { FakeGateway, fakeResult, type FakeCall } from './planner/test-fake-gateway';
import { SpeechService } from './speech';
import { createInitialState, StateStore } from './state/store';
import { EDGE_TTS, FakeDialectGateway, yue } from './tripcard/test-dialect-gateway';

const ds = loadRealDataset();
const story = ds.getDemoStory();
const DEMO_START = demoStartOf(ds);
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const TTS_URL_RE = /^\/media\/tts\/[0-9a-f]{40}\.mp3$/;
type AnyObj = Record<string, any>;

// ---------------------------------------------------------------------------
// 假模型网关：dialect 统一改写，其余功能（planner、elderQa、helpCard）按顺序回放
// ---------------------------------------------------------------------------

class StoryGateway {
  /** 规划、长辈问答、求助卡的回放队列 */
  readonly replay = new FakeGateway();
  /** 方言改写：每条改成“粤：原文” */
  readonly dialect = new FakeDialectGateway();
  /** 回放队列收到的每次请求的功能键 */
  readonly features: string[] = [];

  responses(feature: string, request: ResponsesRequest, opts: ResponsesCallOptions = {}): Promise<ResponsesResult> {
    if (feature === 'dialect') return this.dialect.responses(feature, request, opts);
    this.features.push(feature);
    return this.replay.responses(feature, request, opts);
  }

  getCalls() {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 回放脚本
// ---------------------------------------------------------------------------

/** 初版方案第一次调用：并行查高铁、航班、酒店、景点和 4 个车站机场的服务（与 planner/loop.test.ts 的演示主线相同） */
const QUERIES: FakeCall[] = [
  { name: 'search_trains', args: { from: '广州', to: '北京', date: '2026-10-28', earliestDepart: '09:00', latestArrive: null } },
  { name: 'search_flights', args: { from: '北京', to: '广州', date: '2026-11-01', earliestDepart: null, latestArrive: null } },
  { name: 'search_hotels', args: { city: '北京', nearStationId: 'bj-west', tags: null, maxPricePerNight: null } },
  { name: 'search_attractions', args: { city: '北京', date: '2026-10-29', maxWalkLevel: null } },
  ...['gz-south', 'bj-west', 'pkx', 'can'].map((stationId) => ({ name: 'list_services', args: { stationId } })),
];

const submit = (plan: PlanDraft | null, reply: string, extra: AnyObj = {}) =>
  fakeResult([
    {
      name: 'submit_plan',
      args: { reply, plan, careQuestions: [], profileUpdates: [], destinationOptions: [], ...extra },
    },
  ]);

const CARE_QUESTIONS = [
  { elderId: 'mom', dimension: 'mobility', text: '妈妈走路方便吗？', options: ['走得动', '膝盖不好', '需要轮椅'] },
  { elderId: 'dad', dimension: 'health', text: '爸爸身体有什么要注意的吗？', options: ['没有', '高血压', '糖尿病'] },
  { elderId: null, dimension: 'transportMode', text: '爸妈坐过飞机吗？', options: ['坐过', '没坐过'] },
];

const careAnswerOf = (dimension: string): string => story.careAnswers.find((a) => a.dimension === dimension)!.text;

/** 故宫那天午睡之后加上天安门广场看降旗（免费，不影响合计） */
function withFlagLowering(d: PlanDraft): PlanDraft {
  const day = d.days.find((x) => x.date === '2026-10-29')!;
  day.title = '故宫·傍晚看降旗';
  day.slots.push({
    start: '16:30',
    end: '17:30',
    kind: 'attraction',
    attractionId: 'bj-tiananmen',
    text: '天安门广场看降旗',
    walkLevel: null,
    aids: [],
  });
  return d;
}

/** 酒店换成天坛东门亚朵的适老双床房 */
function withCheaperHotel(d: PlanDraft): PlanDraft {
  d.hotel = { hotelId: 'bj-hotel-tiantan-atour', roomTypeId: 'elder-twin' };
  return d;
}

const finalDraft = () => withCheaperHotel(withFlagLowering(demoDraft()));

const REPLY_INITIAL = '给爸妈排好了：去程坐 G66 一等座，返程坐 CZ3106 回广州，北京西站有专车接。';
const REPLY_CARE = '记下了：妈妈膝盖不好，长城坐缆车；爸爸早晚 8 点吃降压药，车上会提醒。';
const REPLY_FLAG = '升旗要凌晨四五点出门排队，爸爸有高血压、妈妈膝盖不好，不太合适。建议改看傍晚的降旗，排在故宫那天午睡之后。';
const REPLY_LOWERING = '好的，故宫那天午睡后 16:30 去天安门广场看降旗。';
const REPLY_HOTEL = '换成了天坛东门亚朵：同样有电梯、淋浴带扶手，离地铁 3 分钟，每晚便宜 260 元。';
const MESSAGE = '爸妈，结婚四十周年快乐！';

// ---------------------------------------------------------------------------
// 测试服务
// ---------------------------------------------------------------------------

let root: string;
let app: App;
let server: Server;
let base: string;
const gw = new StoryGateway();
const tts: { text: string; voice: string }[] = [];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-story-'));
  const loaded = {
    app: resolveAppConfig({ DATA_DIR: join(root, 'data'), WEB_DIR: join(root, 'web'), OPENAI_API_KEY: 'sk-test' }, root),
    models: ModelsConfigSchema.parse({}),
  };
  const speech = new SpeechService({
    rootDir: root,
    dataDir: join(root, 'speech'),
    tts: EDGE_TTS,
    logger: quiet,
    asrEngine: async () => {
      throw new Error('演示主线测试只用文字和常见问题，不应调用语音识别');
    },
    ttsEngine: async (text, voice) => {
      tts.push({ text, voice });
      return new Uint8Array([0xff, 0xf3, 1, 2]);
    },
  });
  // 首次启动的状态：演示时钟停在“下单时”（倍速 0，时间只由跳转和测试中的短暂倍速推进）
  const state = createInitialState({ baseDemo: DEMO_START });
  state.clock.speed = 0;
  app = createApp({
    loaded,
    dataset: ds,
    store: new StateStore({ state, logger: quiet }),
    gateway: gw as unknown as ModelGateway,
    speech,
    logger: quiet,
    scheduler: false,
  });
  server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  app?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  // 让后台的收尾（方言朗读、预合成）跑完再删临时目录
  await sleep(20);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 调用接口并检查状态码；不符时把响应体带进失败信息 */
async function api(method: string, path: string, body?: unknown, status = 200): Promise<AnyObj> {
  const res = await fetch(`${base}${path}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: AnyObj;
  try {
    json = JSON.parse(text) as AnyObj;
  } catch {
    json = { raw: text };
  }
  expect(res.status, `${method} ${path} 返回 ${res.status}：${text.slice(0, 3000)}`).toBe(status);
  return json;
}

/** GET /api/state：状态和此刻的演示时间 */
async function snapshot(): Promise<{ state: DemoState; now: string }> {
  const r = await api('GET', '/api/state');
  const state = r.state as DemoState;
  return { state, now: demoNow(state.clock, r.serverNow as number) };
}

async function waitFor(what: string, cond: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`等待超时：${what}`);
    await sleep(5);
  }
}

/** 等到没有进行中的一轮规划，并且没有出错 */
async function plannerIdle(): Promise<void> {
  await waitFor('规划结束', () => app.ctx.store.get().planning?.busy !== true);
  const planning = app.ctx.store.get().planning;
  expect(planning?.error, `规划出错：${planning?.error}`).toBeUndefined();
}

/** 跳到预设时间点（GET /api/demo/presets 里的 key） */
async function jumpPreset(key: string): Promise<AnyObj> {
  const presets = (await api('GET', '/api/demo/presets')).presets as { key: string; at: string }[];
  const preset = presets.find((p) => p.key === key);
  expect(preset, `没有预设时间点 ${key}：${JSON.stringify(presets)}`).toBeDefined();
  const r = await api('POST', '/api/demo/clock', { action: 'jump', preset: key });
  expect(r.demoNow).toBe(preset!.at);
  return r;
}

const jumpAt = (at: string) => api('POST', '/api/demo/clock', { action: 'jump', at });

/** 让演示时钟往前走至少 seconds 秒（倍速 600 跑一小会儿再暂停），再像调度器那样检查一次提醒，返回新展示的提醒 */
async function passSeconds(seconds: number): Promise<Reminder[]> {
  await api('POST', '/api/demo/clock', { action: 'speed', speed: 600 });
  await sleep(Math.ceil((seconds * 1000) / 600) + 5);
  await api('POST', '/api/demo/clock', { action: 'speed', speed: 0 });
  return app.scheduler.tick();
}

const elder = (body: AnyObj, status = 200) => api('POST', '/api/elder/action', body, status);
const outbound = (s: DemoState) => s.tripCard!.legs.find((l) => l.direction === 'outbound')!;
const lastTimeline = (s: DemoState) => s.timeline.at(-1)!;

describe('演示主线：后端接口按顺序走通（假模型）', () => {
  let request: TripRequest;
  /** 推后接站前的接站时间 */
  let meetAtBefore: string;

  it('1. 套餐目录和填入示例信息', async () => {
    const catalog = await api('GET', '/api/catalog');
    expect(catalog.packages.length).toBeGreaterThan(0);
    expect(catalog.cities.map((c: AnyObj) => c.city)).toEqual(expect.arrayContaining(['广州', '北京']));
    expect(catalog.destinations.map((d: AnyObj) => d.city)).toContain('北京');

    const sample = await api('POST', '/api/demo/sample');
    request = sample.request as TripRequest;
    expect(request).toMatchObject({
      packageType: 'gift',
      origin: '广州',
      destination: '北京',
      departDate: '2026-10-28',
      returnDate: '2026-11-01',
      budget: 8000,
      pickup: { type: 'car' },
    });
    expect(request.elders.map((e) => [e.title, e.name, e.age, e.dialect])).toEqual([
      ['妈妈', '陈秀英', 66, 'yue'],
      ['爸爸', '林国强', 70, 'yue'],
    ]);
    expect(sample.childLines).toContain('酒店便宜一点');
    expect(sample.demoStartAt).toBe(DEMO_START);
  });

  it('2. 提交出行信息后自动规划：查询工具 → submit_plan，方案、预算提示和关怀追问', async () => {
    gw.replay.push({ calls: QUERIES }, submit(demoDraft(), REPLY_INITIAL, { careQuestions: CARE_QUESTIONS }));
    const r = await api('POST', '/api/trip-request', request);
    expect(r.request).toMatchObject({ destination: '北京', budget: 8000 });
    await plannerIdle();

    const { state: s } = await snapshot();
    expect(gw.replay.requests).toHaveLength(2);
    // 查询结果拼回第二次请求，都没有出错
    const outputs = gw.replay.requests[1]!.input.filter((i: AnyObj) => i.type === 'function_call_output');
    expect(outputs).toHaveLength(QUERIES.length);
    expect(outputs.map((o: AnyObj) => JSON.parse(o.output)).filter((o: AnyObj) => 'error' in o)).toEqual([]);

    const plan = s.plan!;
    expect(plan.legs.map((l) => [l.direction, l.productId])).toEqual([
      ['outbound', 'G66'],
      ['return', 'CZ3106'],
    ]);
    expect(plan.pickup).toMatchObject({ type: 'car', name: '张师傅' });
    expect(plan.hotel).toMatchObject({ hotelId: 'bj-hotel-xinqiao-novotel', name: '北京新侨诺富特饭店', nights: 4 });
    expect(plan.total).toBe(9031);
    expect(plan.overBudget).toBe(1031);
    expect(s.chat.at(-1)).toMatchObject({ role: 'assistant', text: `${REPLY_INITIAL}\n${budgetNote(plan, 8000)}` });
    expect(s.chat.at(-1)!.text).toContain('比预算 8000 元多 1031 元');
    expect(s.pendingQuestions.map((q) => q.text)).toEqual(CARE_QUESTIONS.map((q) => q.text));
    expect(s.profile.some((p) => p.id === 'form-mom-language')).toBe(true);
  });

  it('3. 回答关怀追问；升旗改降旗；“酒店便宜一点”换成天坛东门亚朵，合计不超预算', async () => {
    const questions = app.ctx.store.get().pendingQuestions;
    const [q1, q2, q3] = questions;
    const a1 = await api('POST', '/api/care-answer', { questionId: q1!.id, answer: careAnswerOf('mobility') });
    expect(a1).toMatchObject({ remaining: 2, started: false });
    const a2 = await api('POST', '/api/care-answer', { questionId: q2!.id, answer: careAnswerOf('health') });
    expect(a2).toMatchObject({ remaining: 1, started: false });
    // 这一批答完：自动开始一轮，把回答一起交给模型
    gw.replay.push(
      submit(demoDraft(), REPLY_CARE, {
        profileUpdates: [
          { op: 'add', id: null, elderId: 'mom', dimension: 'mobility', text: '膝盖不好，爬不了台阶' },
          { op: 'add', id: null, elderId: 'dad', dimension: 'health', text: '高血压，早晚 8 点吃降压药' },
        ],
      }),
    );
    const a3 = await api('POST', '/api/care-answer', { questionId: q3!.id, answer: careAnswerOf('transportMode') }, 202);
    expect(a3).toMatchObject({ remaining: 0, started: true });
    await plannerIdle();
    let s = app.ctx.store.get();
    const careContext = String((gw.replay.requests.at(-1)!.input[0] as AnyObj).content);
    expect(careContext).toContain('子女回答了这一批关怀追问');
    expect(careContext).toContain(careAnswerOf('mobility'));
    expect([...s.careAsked.answered].sort()).toEqual(['all:transportMode', 'dad:health', 'mom:mobility']);
    expect(s.profile.find((p) => p.elderId === 'mom' && p.dimension === 'mobility')).toMatchObject({ source: 'answer' });
    expect(s.chat.some((m) => m.role === 'assistant' && m.text.startsWith(REPLY_CARE))).toBe(true);

    // 想看升旗：AI 讲清顾虑，建议改看降旗，方案不变
    gw.replay.push(submit(null, REPLY_FLAG));
    expect(await api('POST', '/api/chat', { text: story.childLines[0] }, 202)).toMatchObject({ kind: 'chat' });
    await plannerIdle();
    s = app.ctx.store.get();
    expect(s.chat.at(-1)).toMatchObject({ role: 'assistant', text: REPLY_FLAG });
    expect(s.plan!.total).toBe(9031);

    // 同意改看降旗：故宫那天加上天安门广场
    gw.replay.push(submit(withFlagLowering(demoDraft()), REPLY_LOWERING));
    await api('POST', '/api/chat', { text: story.childLines[1] }, 202);
    await plannerIdle();
    s = app.ctx.store.get();
    const palaceDay = s.plan!.days.find((d) => d.date === '2026-10-29')!;
    expect(palaceDay.title).toBe('故宫·傍晚看降旗');
    expect(palaceDay.slots.map((x) => x.attractionId).filter(Boolean)).toEqual(['bj-palace-museum', 'bj-tiananmen']);
    expect(s.plan!.total).toBe(9031);

    // 酒店便宜一点
    gw.replay.push(submit(finalDraft(), REPLY_HOTEL));
    await api('POST', '/api/chat', { text: '酒店便宜一点' }, 202);
    await plannerIdle();
    s = app.ctx.store.get();
    const plan = s.plan!;
    const expected = assemblePlan(finalDraft(), s.request!, ds);
    if (!expected.ok) throw new Error(expected.errors.join('；'));
    expect(plan.hotel).toMatchObject({ hotelId: 'bj-hotel-tiantan-atour', roomTypeId: 'elder-twin', nights: 4 });
    expect(plan.hotel!.name).toContain('天坛东门');
    expect(plan.hotel!.name).toContain('亚朵');
    expect(plan.total).toBe(expected.plan.total);
    expect(plan.total).toBeLessThanOrEqual(8000);
    expect(plan.overBudget).toBeUndefined();
    expect(s.chat.at(-1)).toMatchObject({ role: 'assistant', text: `${REPLY_HOTEL}\n${budgetNote(plan, 8000)}` });
    expect(gw.replay.remaining).toBe(0);
    expect(new Set(gw.features)).toEqual(new Set(['planner']));
  });

  it('4. 模拟支付：订单和子订单与方案一致，行程卡编译并完成方言改写和语音预合成', async () => {
    const plan = app.ctx.store.get().plan!;
    const r = await api('POST', '/api/order/pay');
    const order = r.order as AnyObj;
    expect(order).toMatchObject({ status: 'paid', total: plan.total, packageType: 'gift' });
    const sum = order.subOrders.reduce((n: number, x: AnyObj) => n + x.amount, 0);
    expect(Math.round(sum * 100) / 100).toBe(plan.total);
    expect(new Set(order.subOrders.map((x: AnyObj) => x.category))).toEqual(
      new Set(['train', 'flight', 'hotel', 'ticket', 'aid', 'service', 'car', 'aiService']),
    );
    const hotelOrder = order.subOrders.find((x: AnyObj) => x.category === 'hotel');
    expect(hotelOrder).toMatchObject({ nights: 4 });
    expect(hotelOrder.refId).toContain('bj-hotel-tiantan-atour');

    // 重复支付 409
    await api('POST', '/api/order/pay', undefined, 409);

    await waitFor('行程卡编译和后台处理', () => {
      const c = app.ctx.store.get().tripCard?.compiled;
      return c?.dialectDone === true && c.audioDone === true;
    });
    const { state: s } = await snapshot();
    const card = s.tripCard!;
    expect(card).toMatchObject({ orderId: order.id, delivered: false, opened: false, tripEnded: false });
    expect(card.compiled.audioFailed).toBe(0);
    expect(card.compiled.dialectReady).toBe(card.compiled.dialectTotal);
    expect(card.overview.dialect).toBe(yue(card.overview.mandarin));
    expect(card.overview.audioUrl).toMatch(TTS_URL_RE);
    expect(card.legs.map((l) => [l.productId, l.steps.length, l.current])).toEqual([
      ['G66', 6, 0],
      ['CZ3106', 6, 0],
    ]);
    expect(card.reminders.every((x) => x.status === 'scheduled')).toBe(true);
    expect(card.reminders.find((x) => x.kind === 'eve')!.triggerAt).toBe('2026-10-27T19:00:00+08:00');
    expect(card.pickupMessage).toMatchObject({ to: '张师傅' });
    expect(card.pickupMessage!.text).toContain('G66');
    expect(card.days.find((d) => d.date === '2026-10-29')!.slots.some((x) => x.attractionId === 'bj-tiananmen')).toBe(true);
    expect(s.timeline.map((e) => e.text)).toContain(`已模拟支付 ${formatYuan(plan.total)} 元`);
    expect(gw.dialect.calls.length).toBeGreaterThan(0);
    expect(tts.length).toBeGreaterThan(0);
  });

  it('5. 送出行程卡：文字留言改写成粤语并合成，时间线记送达，接站消息发给张师傅', async () => {
    const r = await api('POST', '/api/tripcard/send', { text: MESSAGE });
    expect(r.message).toMatchObject({ kind: 'text', text: MESSAGE, dialectText: yue(MESSAGE) });
    expect(r.message.audioUrl).toMatch(TTS_URL_RE);
    expect(r.timeline).toMatchObject({ text: '行程卡已送达，等待妈妈打开', source: 'demo' });
    expect(r.pickupMessage).toMatchObject({ to: '张师傅' });

    const { state: s } = await snapshot();
    expect(s.tripCard).toMatchObject({ delivered: true, deliveredAt: r.deliveredAt });
    expect(s.pickupMessages).toEqual([r.pickupMessage]);
    expect(s.pickupMessages[0]!.text).toBe(s.tripCard!.pickupMessage!.text);

    await api('POST', '/api/tripcard/send', {}, 409);
  });

  it('6. 长辈打开行程卡，不共享位置', async () => {
    const open = await elder({ action: 'open' });
    expect(open).toMatchObject({ changed: true, entry: { source: 'elder', text: '妈妈已打开行程卡，还没有选择是否共享位置' } });
    const consent = await elder({ action: 'consent', agree: false });
    expect(consent).toMatchObject({ changed: true, entry: { text: '妈妈不共享位置，每到一步由妈妈点“我到了”确认' } });
    const again = await elder({ action: 'open' });
    expect(again.changed).toBe(false);
    expect(app.ctx.store.get().tripCard).toMatchObject({ opened: true, locationConsent: false });

    // 行程开始前：现在卡片是倒计时
    const { state: s, now } = await snapshot();
    expect(selectNowCard(s, now)).toMatchObject({ kind: 'countdown', title: '后天出发' });
  });

  it('7. 去程前一天 19:00：提醒到点展示并写时间线，长辈点“知道了”', async () => {
    await jumpPreset('eve');
    expect(app.ctx.store.get().tripCard!.reminders.find((x) => x.id === 'rem-eve')!.status).toBe('scheduled');
    const shown = await passSeconds(6);
    expect(shown.map((x) => x.id)).toEqual(['rem-eve']);
    const { state: s } = await snapshot();
    const eve = s.tripCard!.reminders.find((x) => x.id === 'rem-eve')!;
    expect(eve.status).toBe('shown');
    expect(eve.mandarin).toContain('G66');
    expect(eve.dialect).toBe(yue(eve.mandarin));
    expect(lastTimeline(s)).toMatchObject({ source: 'demo', text: `已提醒妈妈：${eve.mandarin}` });

    const ack = await elder({ action: 'ack', reminderId: 'rem-eve' });
    expect(ack).toMatchObject({ changed: true, entry: { source: 'elder', text: `妈妈已确认：${eve.mandarin}` } });
    expect(app.ctx.store.get().tripCard!.reminders.find((x) => x.id === 'rem-eve')!.status).toBe('acked');
  });

  it('8. 出发日陪行：出门提醒，“我到了”逐步推进；不共享位置时位置事件不推进', async () => {
    await jumpPreset('leave');
    const shown = await passSeconds(6);
    expect(shown.map((x) => x.kind)).toEqual(['leave']);
    await elder({ action: 'ack', reminderId: shown[0]!.id });

    let { state: s, now } = await snapshot();
    expect(selectNowCard(s, now)).toMatchObject({ kind: 'travel', stepIndex: 0, legIndex: 0, date: '2026-10-28' });

    const step1 = await elder({ action: 'arrived' });
    expect(step1).toMatchObject({ resolved: 'step', changed: true, step: 1, entry: { source: 'elder' } });
    expect(step1.entry.text).toBe('妈妈已到第 2/6 步「进站」');

    // 位置事件：没有同意共享位置，只记录不推进
    const loc = await api('POST', '/api/demo/event', { type: 'location', step: 2 });
    expect(loc).toMatchObject({ advanced: false, legIndex: 0, entry: { source: 'location' } });
    expect(loc.entry.text).toContain('未共享位置，未推进');
    expect(outbound(app.ctx.store.get()).current).toBe(1);

    await elder({ action: 'arrived' });
    const step3 = await elder({ action: 'arrived' });
    expect(step3).toMatchObject({ step: 3 });
    expect(step3.entry.text).toBe('妈妈已到第 4/6 步「上车」');
    ({ state: s, now } = await snapshot());
    expect(selectNowCard(s, now)).toMatchObject({ kind: 'travel', stepIndex: 3, title: '第 4 步：上车' });
  });

  it('9. 列车晚点 30 分钟：两端同时收到，一键推后接站，张师傅收到更新', async () => {
    await jumpAt('2026-10-28T15:00:00+08:00');
    meetAtBefore = app.ctx.store.get().plan!.pickup!.meetAt;
    const ev = await api('POST', '/api/demo/event', { type: 'delay', minutes: 30 });
    expect(ev.entry).toMatchObject({ text: 'G66 列车晚点 30 分钟', source: 'demo' });

    let s = app.ctx.store.get();
    const n = s.notifications.find((x) => x.kind === 'delay')!;
    expect(n).toMatchObject({ handled: false, actions: ['postponePickup'] });
    expect(n.text).toContain('预计 18:30 到北京西站');
    expect(s.tripCard!.delayNotice).toMatchObject({ kind: 'comfort', delayMin: 30, arriveAt: '2026-10-28T18:30:00+08:00' });
    expect(s.tripCard!.delayNotice!.mandarin).toContain('张师傅会等你们');
    await waitFor('晚点安抚合成', () => app.ctx.store.get().tripCard!.delayNotice?.ready === true);
    s = app.ctx.store.get();
    expect(s.tripCard!.delayNotice!.dialect).toBe(yue(s.tripCard!.delayNotice!.mandarin));
    const nowCard = selectNowCard(s, demoNow(s.clock, Date.now()));
    expect(nowCard.notice).toMatchObject({ kind: 'comfort', dialect: yue(s.tripCard!.delayNotice!.mandarin) });

    const r = await api('POST', '/api/care/delay-action', { notificationId: n.id, action: 'postponePickup' });
    expect(r).toMatchObject({
      changed: true,
      delayMin: 30,
      arriveAt: '2026-10-28T18:30:00+08:00',
      pickup: { name: '张师傅', meetAt: addMinutes(meetAtBefore, 30) },
      notification: { id: n.id, handled: true },
    });
    expect(r.pickupMessage.text).toMatch(/^更新：张师傅您好，G66 列车晚点约 30 分钟/);
    s = app.ctx.store.get();
    expect(s.plan!.pickup!.meetAt).toBe(addMinutes(meetAtBefore, 30));
    expect(s.pickupMessages).toHaveLength(2);
    expect(s.pickupMessages.at(-1)).toEqual(r.pickupMessage);
    expect(s.tripCard!.delayNotice!.kind).toBe('pickup');
    expect(s.tripCard!.delayNotice!.mandarin).toContain('张师傅会在 18:30');
    // 到站提醒随晚点后移
    expect(s.tripCard!.reminders.find((x) => x.id === `rem-arriving-${s.plan!.legs[0]!.id}`)!.triggerAt).toBe(
      '2026-10-28T18:15:00+08:00',
    );
  });

  it('10. 车上问答：常见问题直接用预生成答案；自由提问走模型 JSON', async () => {
    const modelCalls = gw.replay.requests.length;
    const faq = await api('POST', '/api/elder/ask', { faqId: 'faq-weather' });
    expect(faq).toMatchObject({ recognized: true, source: 'faq', faqId: 'faq-weather', unsure: false });
    expect(faq.answerDialect).toBe(yue(faq.answerMandarin));
    expect(faq.audioUrl).toMatch(TTS_URL_RE);
    // 常见问题不调用模型
    expect(gw.replay.requests).toHaveLength(modelCalls);
    // 推后接站之后，“边个嚟接我哋？”的预生成答案也是新的接站时间
    const pickupFaq = await api('POST', '/api/elder/ask', { faqId: 'faq-pickup' });
    expect(pickupFaq.answerMandarin).toContain('张师傅');
    expect(pickupFaq.answerMandarin).toContain('18:30');
    expect(pickupFaq.answerMandarin).not.toContain('18:00');
    expect(pickupFaq.answerDialect).toBe(yue(pickupFaq.answerMandarin));
    expect(gw.replay.requests).toHaveLength(modelCalls);

    gw.replay.push(
      fakeResult(
        [],
        JSON.stringify({ answerDialect: '北京今晚好冻，落车前着返件厚外套。', answerMandarin: '北京今晚很冷，下车前穿上厚外套。', unsure: false }),
      ),
    );
    const free = await api('POST', '/api/elder/ask', { text: '北京冻唔冻' });
    expect(free).toMatchObject({
      recognized: true,
      source: 'model',
      question: '北京冻唔冻',
      answerDialect: '北京今晚好冻，落车前着返件厚外套。',
      answerMandarin: '北京今晚很冷，下车前穿上厚外套。',
      unsure: false,
    });
    expect(free.audioUrl).toMatch(TTS_URL_RE);
    expect(gw.features.at(-1)).toBe('elderQa');
    const qaReq = gw.replay.requests.at(-1)!.request;
    expect(qaReq.developer).toContain('【出行资料】');
    expect(qaReq.input).toContain('北京冻唔冻');
    // 交给模型的出行资料：接站和“谁来接我们”的标准答案都是推后之后的接站时间
    expect(qaReq.developer).toMatch(/【接站】\n接站专车：张师傅[^\n]*18:30 在/);
    expect(qaReq.developer).toMatch(/谁来接我们？在哪里接？：[^\n]*18:30 到北京西站后/);
    expect(qaReq.developer).not.toMatch(/谁来接我们？在哪里接？：[^\n]*18:00/);
    expect(lastTimeline(app.ctx.store.get())).toMatchObject({ source: 'elder', text: expect.stringContaining('妈妈问：“北京冻唔冻”') });
  });

  it('11. 快到站提醒（随晚点后移）；出站后用求助卡找接站点，工作人员的普通话回答翻译成粤语', async () => {
    await jumpPreset('arriving');
    expect(app.ctx.store.get().clock.baseDemo).toBe('2026-10-28T18:14:55+08:00');
    const shown = await passSeconds(6);
    expect(shown.map((x) => x.kind)).toEqual(['arriving']);
    await elder({ action: 'ack', reminderId: shown[0]!.id });
    expect((await elder({ action: 'arrived' })).step).toBe(4);

    await jumpAt('2026-10-28T18:35:00+08:00');
    const exit = await elder({ action: 'arrived' });
    expect(exit).toMatchObject({ step: 5 });
    expect(exit.entry.text).toBe('妈妈已到第 6/6 步「出站」');

    const presets = await api('GET', '/api/help/presets');
    expect(presets).toMatchObject({ scene: 'rail', phase: 'arrive' });
    expect(presets.presets.map((p: AnyObj) => p.id)).toContain('rail-pickup');

    const card = await api('POST', '/api/help/card', { presetId: 'rail-pickup' });
    expect(card).toMatchObject({ recognized: true, card: { source: 'preset', presetId: 'rail-pickup', dialectName: '粤语' } });
    expect(card.card.text).toContain('张师傅');
    expect(card.elderAudioUrl).toMatch(TTS_URL_RE);
    let s = app.ctx.store.get();
    expect(s.notifications.at(-1)).toMatchObject({ kind: 'help', handled: false });

    gw.replay.push(
      fakeResult([], JSON.stringify({ dialect: '由北出口出去，转右。', mandarin: '从北出口出去右转。' })),
    );
    const reply = await api('POST', '/api/help/reply', { text: '从北出口出去右转' });
    expect(reply).toMatchObject({
      recognized: true,
      cardId: card.card.id,
      mandarin: '从北出口出去右转。',
      dialect: '由北出口出去，转右。',
      reply: { typed: true, translated: true },
    });
    expect(reply.audioUrl).toMatch(TTS_URL_RE);
    expect(gw.features.at(-1)).toBe('helpCard');
    s = app.ctx.store.get();
    expect(s.help!.replies).toHaveLength(1);
    expect(lastTimeline(s)).toMatchObject({ source: 'elder', text: '工作人员回答：从北出口出去右转。' });
  });

  it('12. 见到张师傅、入住酒店：子女收到报平安，去程结束，旅途还没结束', async () => {
    const met = await elder({ action: 'met' });
    expect(met).toMatchObject({ resolved: 'met', changed: true, tripEnded: false });
    expect(met.notification).toMatchObject({ kind: 'safe', text: '爸妈已和张师傅会合，正在去酒店' });
    // 会合后晚点提示不再显示
    let s = app.ctx.store.get();
    expect(selectNowCard(s, demoNow(s.clock, Date.now()))).toMatchObject({ kind: 'afterTravel', title: '去酒店' });
    expect(selectNowCard(s, demoNow(s.clock, Date.now())).notice).toBeUndefined();

    const hotel = await elder({ action: 'hotel' });
    expect(hotel).toMatchObject({ resolved: 'checkin', changed: true, legEnded: true, tripEnded: false });
    expect(hotel.notification.text).toBe(`爸妈已入住${s.plan!.hotel!.name}`);
    expect(hotel.notification.text).toContain('已入住');
    expect((await elder({ action: 'hotel' })).changed).toBe(false);

    await waitFor('本程结束的方言话', () => app.ctx.store.get().tripCard!.endNotice?.ready === true);
    s = app.ctx.store.get();
    expect(outbound(s)).toMatchObject({ current: 6, metAt: expect.any(String), checkinAt: expect.any(String), endedAt: expect.any(String) });
    expect(s.tripCard!.endNotice).toMatchObject({ mandarin: '已经通知了女儿，你们到酒店了，好好休息。' });
    expect(s.tripCard!.endNotice!.dialect).toBe(yue(s.tripCard!.endNotice!.mandarin));
    expect(s.notifications.filter((x) => x.kind === 'safe').map((x) => x.text)).toEqual([
      '爸妈已和张师傅会合，正在去酒店',
      `爸妈已入住${s.plan!.hotel!.name}`,
    ]);
  });

  it('13. 游玩日（10-29 早上）：现在卡片是今天去故宫，出门提醒；到达景点、回酒店报平安', async () => {
    await jumpPreset('tourDay');
    const shown = await passSeconds(6);
    expect(shown.map((x) => x.kind)).toEqual(['dayLeave']);
    expect(shown[0]!.mandarin).toContain('故宫');
    await elder({ action: 'ack', reminderId: shown[0]!.id });

    let { state: s, now } = await snapshot();
    expect(now.slice(0, 10)).toBe('2026-10-29');
    const nowCard = selectNowCard(s, now);
    expect(nowCard).toMatchObject({ kind: 'tour', title: '今天去故宫博物院', date: '2026-10-29' });
    expect(nowCard.keyInfo.map((k) => k.label)).toContain('入口');

    const arrived = await elder({ action: 'arrived' });
    expect(arrived).toMatchObject({ resolved: 'attraction', changed: true, entry: { source: 'elder', text: '爸妈已到达故宫博物院' } });
    const back = await elder({ action: 'hotel' });
    expect(back).toMatchObject({ resolved: 'hotel', changed: true, notification: { kind: 'safe', text: '爸妈已回到酒店休息' } });

    ({ state: s } = await snapshot());
    const progress = s.tripCard!.dayProgress!.find((p) => p.date === '2026-10-29')!;
    expect(progress.attractions.map((a) => a.attractionId)).toEqual(['bj-palace-museum']);
    expect(progress.backHotelAt).toBeDefined();
    expect(s.tripCard!.tripEnded).toBe(false);
    // 时间线三种来源都有
    expect(new Set(s.timeline.map((e) => e.source))).toEqual(new Set(['demo', 'elder', 'location']));
  });

  it('14. 一键重置：回到初始状态，演示时钟回到下单时', async () => {
    const r = await api('POST', '/api/demo/reset');
    expect(r.presets.map((p: AnyObj) => p.key)).toEqual(['order']);
    const { state: s } = await snapshot();
    expect(s.request).toBeUndefined();
    expect(s.plan).toBeUndefined();
    expect(s.order).toBeUndefined();
    expect(s.tripCard).toBeUndefined();
    expect(s.help).toBeUndefined();
    expect(s.planning).toBeUndefined();
    expect(s).toMatchObject({
      chat: [],
      profile: [],
      careAsked: { answered: [], skipped: [] },
      pendingQuestions: [],
      timeline: [],
      notifications: [],
      pickupMessages: [],
    });
    expect(s.clock.baseDemo).toBe(DEMO_START);

    // 重置后接口回到“还没有方案、还没有行程卡”
    await api('POST', '/api/order/pay', undefined, 409);
    await api('POST', '/api/elder/action', { action: 'open' }, 409);
    expect(gw.replay.remaining).toBe(0);
  });
});
