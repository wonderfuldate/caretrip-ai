// 行程卡后处理的单元测试：演示行程卡（真实数据）、内存中的状态存储、假方言网关、真实 SpeechService 加假合成引擎。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DemoState, Order, TripCard } from '../../shared/types';
import { loadRealDataset } from '../orders/test-plan';
import { createInitialState, StateStore } from '../state/store';
import { compileTripCard } from './compile';
import { processTripCard, spokenEntries, type TripCardPipelineDeps } from './pipeline';
import { DEMO_PAID_AT, demoTripCardInput } from './test-card';
import { deferred, FakeDialectGateway, fakeSpeech, yue, type FakeSpeech } from './test-dialect-gateway';

const ds = loadRealDataset();

function recorder() {
  const warns: string[] = [];
  return { warns, logger: { log: () => {}, warn: (m: string) => warns.push(m), error: () => {} } };
}

function paidState(orderId = 'TC202610260001', edit?: (s: DemoState) => void): DemoState {
  const input = demoTripCardInput(ds);
  input.order = { id: orderId };
  const state = createInitialState({ baseDemo: DEMO_PAID_AT });
  state.clock.speed = 0;
  state.request = input.request;
  state.plan = input.plan;
  state.profile = [...input.profile];
  const order: Order = {
    id: orderId,
    status: 'paid',
    paidAt: DEMO_PAID_AT,
    total: input.plan.total,
    packageType: 'gift',
    packageName: '孝心旅行',
    subOrders: [],
  };
  state.order = order;
  edit?.(state);
  state.tripCard = compileTripCard({ ...input, request: state.request });
  return state;
}

interface Harness {
  store: StateStore;
  gateway: FakeDialectGateway;
  tts: FakeSpeech;
  deps: TripCardPipelineDeps;
  warns: string[];
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xiaoxing-pipeline-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function harness(options: { state?: DemoState; gateway?: FakeDialectGateway; tts?: FakeSpeech; config?: boolean } = {}): Harness {
  const store = new StateStore({ state: options.state ?? paidState(), logger: recorder().logger });
  const gateway = options.gateway ?? new FakeDialectGateway();
  const tts = options.tts ?? fakeSpeech(undefined, join(dir, 'speech'));
  const { warns, logger } = recorder();
  const deps: TripCardPipelineDeps = {
    store,
    gateway,
    speech: tts.speech,
    logger,
    ...(options.config ? { config: { dataDir: dir } } : {}),
  };
  return { store, gateway, tts, deps, warns };
}

const card = (h: Harness): TripCard => h.store.get().tripCard!;
const uniq = (xs: string[]) => [...new Set(xs)];

/** 等到条件成立（最多约 2 秒） */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
}

describe('processTripCard', () => {
  it('改写方言写回各 dialect 字段，再按长辈先听到的顺序用粤语声音预合成，写回 audioUrl；接站消息保持普通话', async () => {
    const h = harness();
    const before = card(h);
    const mandarin = uniq(spokenEntries(before).map((e) => e.mandarin));
    const v0 = h.store.version;

    const r = await processTripCard(h.deps, before.orderId, { cache: null });
    expect(r.status).toBe('done');
    const after = card(h);

    // 方言：每条内容（陪行步骤、提醒、概要、每日卡片、常见问题）都改写了
    for (const leg of after.legs) for (const s of leg.steps) expect(s.dialect).toBe(yue(s.mandarin));
    for (const x of [...after.reminders, ...after.dayCards, after.overview]) expect(x.dialect).toBe(yue(x.mandarin));
    for (const f of after.faq) expect(f.answerDialect).toBe(yue(f.answerMandarin));
    expect(after.pickupMessage).toEqual(before.pickupMessage);
    // 每批不超过 20 条，去重后每条只改写一次
    expect(h.gateway.calls.every((c) => c.feature === 'dialect' && c.items.length <= 20)).toBe(true);
    expect(h.gateway.calls.flatMap((c) => c.items).sort()).toEqual([...mandarin].sort());

    // 语音：每条都有地址，相同文字只合成一次，都用粤语声音
    for (const e of spokenEntries(after)) expect(e.audioUrl).toMatch(/^\/media\/tts\/[0-9a-f]{40}\.mp3$/);
    const dialectTexts = uniq(spokenEntries(after).map((e) => e.dialect));
    expect(h.tts.calls.map((c) => c.text).sort()).toEqual([...dialectTexts].sort());
    expect(new Set(h.tts.calls.map((c) => c.voice))).toEqual(new Set(['zh-HK-HiuGaaiNeural']));
    // 顺序：先概要，再第一段大交通的 6 个步骤，再最早的未跳过提醒
    const firstReminder = [...after.reminders].filter((x) => x.status !== 'skipped').sort((a, b) => a.triggerAt.localeCompare(b.triggerAt))[0]!;
    expect(h.tts.calls.slice(0, 8).map((c) => c.text)).toEqual([
      after.overview.dialect,
      ...after.legs[0]!.steps.map((s) => s.dialect),
      firstReminder.dialect,
    ]);

    expect(after.compiled).toEqual({
      dialectDone: true,
      audioDone: true,
      dialectTotal: mandarin.length,
      dialectReady: mandarin.length,
      audioTotal: dialectTexts.length,
      audioReady: dialectTexts.length,
      audioFailed: 0,
    });
    expect(r.dialect).toMatchObject({ skipped: false, total: mandarin.length, rewritten: mandarin.length, failedBatches: 0 });
    expect(r.audio).toMatchObject({ skipped: false, total: dialectTexts.length, ready: dialectTexts.length, failed: 0 });
    // 写入合并：改写一次，合成每 10 条一次，最后一次标记完成
    expect(h.store.version - v0).toBe(1 + Math.floor(dialectTexts.length / 10) + 1);
  });

  it('一键重置后停止：进行中的改写请求被取消，结果不写回，也不合成', async () => {
    const h = harness();
    const gate = deferred();
    h.gateway.gate = gate.promise;
    const p = processTripCard(h.deps, card(h).orderId, { cache: null });
    await until(() => h.gateway.calls.length > 0);
    h.store.reset();
    const v = h.store.version;
    gate.resolve();
    const r = await p;
    expect(r.status).toBe('cancelled');
    expect(h.store.get().tripCard).toBeUndefined();
    expect(h.store.version).toBe(v);
    expect(h.tts.calls).toHaveLength(0);
  });

  it('预合成过程中订单变化后停止：不再合成，新订单的行程卡不被写入', async () => {
    const engineGate = deferred();
    const tts = fakeSpeech(async () => {
      await engineGate.promise;
      return new Uint8Array([0xff, 0xf3, 1, 2]);
    }, join(dir, 'speech'));
    const h = harness({ tts });
    const p = processTripCard(h.deps, card(h).orderId, { cache: null });
    await until(() => h.tts.calls.length === 3);
    expect(card(h).compiled.dialectDone).toBe(true);

    // 重置后重新下单（另一个订单号）
    h.store.reset(paidState('TC202610269999'));
    engineGate.resolve();
    const r = await p;
    expect(r.status).toBe('cancelled');
    expect(h.tts.calls).toHaveLength(3);
    const fresh = card(h);
    expect(fresh.orderId).toBe('TC202610269999');
    expect(fresh.compiled).toEqual({ dialectDone: false, audioDone: false });
    expect(spokenEntries(fresh).every((e) => e.audioUrl === undefined && e.dialect === e.mandarin)).toBe(true);
  });

  it('同一订单只跑一次：处理中再次调用返回同一次；处理完再调用不再请求模型和合成；没有这一单时跳过', async () => {
    const h = harness();
    const id = card(h).orderId;
    const p1 = processTripCard(h.deps, id, { cache: null });
    const p2 = processTripCard(h.deps, id, { cache: null });
    expect(p2).toBe(p1);
    await p1;
    const calls = h.gateway.calls.length;
    const synth = h.tts.calls.length;
    const v = h.store.version;

    const again = await processTripCard(h.deps, id, { cache: null });
    expect(again).toMatchObject({ status: 'done', dialect: { skipped: true }, audio: { skipped: true } });
    expect(h.gateway.calls).toHaveLength(calls);
    expect(h.tts.calls).toHaveLength(synth);
    expect(h.store.version).toBe(v);

    expect((await processTripCard(h.deps, 'TC-OTHER')).status).toBe('skipped');
  });

  it('改写失败的批次保留普通话原文；单条合成失败只记日志，其余照常写入并标记完成', async () => {
    const state = paidState();
    const overview = state.tripCard!.overview.mandarin;
    const gateway = new FakeDialectGateway((items) => {
      if (items.includes(overview)) throw new Error('中转站返回 HTTP 502');
      return { items: items.map(yue) };
    });
    const tts = fakeSpeech(async (text) => {
      if (text === state.tripCard!.legs[0]!.steps[0]!.mandarin) throw new Error('微软语音连不上');
      return new Uint8Array([0xff, 0xf3, 1, 2]);
    }, join(dir, 'speech'));
    const h = harness({ state, gateway, tts });
    const r = await processTripCard(h.deps, card(h).orderId, { cache: null });
    const after = card(h);

    // 第一批（含概要和第一段的步骤）保留原文，其他批正常改写
    expect(after.overview.dialect).toBe(after.overview.mandarin);
    expect(after.legs[0]!.steps[0]!.dialect).toBe(after.legs[0]!.steps[0]!.mandarin);
    expect(after.legs[1]!.steps.at(-1)!.dialect).toBe(yue(after.legs[1]!.steps.at(-1)!.mandarin));
    expect(after.compiled.dialectDone).toBe(true);
    expect(after.compiled.dialectReady).toBe(after.compiled.dialectTotal! - 20);
    expect(r.dialect.failedBatches).toBe(1);

    expect(after.legs[0]!.steps[0]!.audioUrl).toBeUndefined();
    expect(after.overview.audioUrl).toBeDefined();
    expect(after.compiled).toMatchObject({ audioDone: true, audioFailed: 1, audioReady: after.compiled.audioTotal! - 1 });
    expect(h.warns.some((w) => w.includes('微软语音连不上'))).toBe(true);
  });

  it('长辈讲普通话时不改写，用普通话声音合成', async () => {
    const state = paidState('TC202610260002', (s) => {
      s.request = { ...s.request!, elders: s.request!.elders.map((e) => ({ ...e, dialect: 'cmn' })) };
    });
    const h = harness({ state });
    await processTripCard(h.deps, card(h).orderId, { cache: null });
    const after = card(h);
    expect(h.gateway.calls).toHaveLength(0);
    expect(spokenEntries(after).every((e) => e.dialect === e.mandarin && e.audioUrl)).toBe(true);
    expect(new Set(h.tts.calls.map((c) => c.voice))).toEqual(new Set(['zh-CN-XiaoxiaoNeural']));
    expect(after.compiled).toMatchObject({ dialectDone: true, audioDone: true, dialectTotal: 0, dialectReady: 0 });
  });

  it('改写结果缓存到 {dataDir}/dialect-cache.json：重置后重新下单，改写和语音都直接命中缓存', async () => {
    const h = harness({ config: true });
    await processTripCard(h.deps, card(h).orderId);
    const calls = h.gateway.calls.length;
    const synth = h.tts.calls.length;
    expect(calls).toBeGreaterThan(0);

    h.store.reset(paidState('TC202610260003'));
    const r = await processTripCard(h.deps, 'TC202610260003');
    expect(h.gateway.calls).toHaveLength(calls);
    expect(h.tts.calls).toHaveLength(synth);
    expect(r.dialect.cached).toBe(r.dialect.total);
    expect(r.audio.cached).toBe(r.audio.total);
    expect(spokenEntries(card(h)).every((e) => e.dialect === yue(e.mandarin) && e.audioUrl)).toBe(true);
  });
});
