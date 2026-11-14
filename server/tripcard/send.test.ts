// sendTripCard 的单元测试：文字留言的方言朗读来不及时先送出、后台补上；模型或合成出错时照常送出；并发送出只成功一次。
// 接口层的用例（409、400、语音留言、接站消息）见 server/routes/tripcard.test.ts。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { HttpError } from '../http/router';
import { createOrder } from '../orders';
import { loadRealDataset } from '../orders/test-plan';
import { createInitialState, StateStore } from '../state/store';
import { compileTripCard } from './compile';
import { sendTripCard, type SendTripCardDeps } from './send';
import { DEMO_PAID_AT, demoTripCardInput } from './test-card';
import { deferred, FakeDialectGateway, fakeSpeech, yue } from './test-dialect-gateway';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const ds = loadRealDataset();
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 状态中有已支付的订单和未送出的行程卡；演示时钟暂停在下单时 */
function setup(gateway: FakeDialectGateway, engine?: Parameters<typeof fakeSpeech>[0]) {
  const input = demoTripCardInput(ds);
  const order = createOrder({ plan: input.plan, packageType: input.request.packageType, packageName: '孝心旅行', paidAt: DEMO_PAID_AT, serial: 1 });
  const state = createInitialState({ baseDemo: DEMO_PAID_AT });
  state.clock.speed = 0;
  state.request = input.request;
  state.plan = input.plan;
  state.order = order;
  state.tripCard = compileTripCard({ ...input, order });
  const tts = fakeSpeech(engine);
  const mediaDir = mkdtempSync(join(tmpdir(), 'xiaoxing-send-media-'));
  dirs.push(tts.dataDir, mediaDir);
  const store = new StateStore({ state, logger: quiet });
  // 不传 config：不使用改写缓存文件
  const deps: SendTripCardDeps = { store, gateway, speech: tts.speech, logger: quiet, mediaDir };
  return { store, deps, tts };
}

describe('sendTripCard', () => {
  it('朗读在时限内完成时和行程卡一起送出，没有后台任务', async () => {
    const { store, deps } = setup(new FakeDialectGateway());
    const r = await sendTripCard(deps, { text: '一路平安' });
    expect(r.pending).toBeUndefined();
    expect(r.tripCard).toBe(store.get().tripCard);
    expect(r.tripCard.message).toEqual({ kind: 'text', text: '一路平安', dialectText: yue('一路平安'), audioUrl: expect.stringMatching(/^\/media\/tts\//) });
    expect(r.timeline).toEqual(store.get().timeline.at(-1));
    expect(r.pickupMessage).toEqual(store.get().pickupMessages.at(-1));
  });

  it('朗读来不及时先送出原文，后台完成后补上方言文字和语音', async () => {
    const gateway = new FakeDialectGateway();
    const gate = deferred();
    gateway.gate = gate.promise;
    const { store, deps } = setup(gateway);

    const r = await sendTripCard(deps, { text: '爸妈记得带药' }, { speakBudgetMs: 20 });
    expect(r.tripCard.delivered).toBe(true);
    expect(r.tripCard.message).toEqual({ kind: 'text', text: '爸妈记得带药' });
    expect(store.get().timeline.map((t) => t.text)).toEqual(['行程卡已送达，等待妈妈打开']);
    expect(r.pending).toBeDefined();

    gate.resolve();
    await r.pending;
    expect(store.get().tripCard!.message).toEqual({
      kind: 'text',
      text: '爸妈记得带药',
      dialectText: yue('爸妈记得带药'),
      audioUrl: expect.stringMatching(/^\/media\/tts\//),
    });
    // 其余内容不受影响
    expect(store.get().tripCard!.deliveredAt).toBe(DEMO_PAID_AT);
    expect(store.get().timeline).toHaveLength(1);
  });

  it('后台朗读完成前一键重置时不再写入', async () => {
    const gateway = new FakeDialectGateway();
    const gate = deferred();
    gateway.gate = gate.promise;
    const { store, deps } = setup(gateway);
    const r = await sendTripCard(deps, { text: '到了打电话' }, { speakBudgetMs: 20 });
    store.reset();
    const version = store.version;
    gate.resolve();
    await r.pending;
    expect(store.get().tripCard).toBeUndefined();
    expect(store.version).toBe(version);
  });

  it('改写失败时朗读普通话原文，合成失败时没有语音，都照常送出', async () => {
    const failing = new FakeDialectGateway(() => {
      throw new Error('中转站超时');
    });
    const a = setup(failing);
    const ra = await sendTripCard(a.deps, { text: '玩得开心' });
    expect(failing.calls).toHaveLength(2);
    expect(ra.tripCard.message).toEqual({ kind: 'text', text: '玩得开心', dialectText: '玩得开心', audioUrl: expect.stringMatching(/^\/media\/tts\//) });

    const b = setup(new FakeDialectGateway(), async () => {
      throw new Error('微软语音不可用');
    });
    const rb = await sendTripCard(b.deps, { text: '注意保暖' });
    expect(rb.tripCard.delivered).toBe(true);
    expect(rb.tripCard.message).toEqual({ kind: 'text', text: '注意保暖', dialectText: yue('注意保暖') });
  });

  it('同时送出两次只有一次成功，另一次返回 409', async () => {
    const gateway = new FakeDialectGateway();
    const gate = deferred();
    gateway.gate = gate.promise;
    const { store, deps } = setup(gateway);
    const first = sendTripCard(deps, { text: '第一次' });
    const second = sendTripCard(deps, { text: '第二次' });
    gate.resolve();
    const results = await Promise.allSettled([first, second]);
    const ok = results.findIndex((x) => x.status === 'fulfilled');
    expect(results.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    const err = (results[1 - ok] as PromiseRejectedResult).reason as HttpError;
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(409);
    expect(err.message).toBe('行程卡已经送出了');
    expect(store.get().tripCard!.message?.text).toBe(ok === 0 ? '第一次' : '第二次');
    expect(store.get().timeline).toHaveLength(1);
    expect(store.get().pickupMessages).toHaveLength(1);
  });
});
