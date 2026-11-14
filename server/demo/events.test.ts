import { describe, expect, it } from 'vitest';
import { HttpError } from '../http/router';
import { StateStore } from '../state/store';
import { applyEvent, currentLegIndex, DemoEventSchema, registerEventHandler } from './events';
import { legGuide, makeState } from './test-fixture';

/** 真实时间 0 对应演示时间 DEMO_START（1 倍速） */
const opts = { realNowMs: 0 };

describe('applyEvent：位置事件', () => {
  it('同意共享位置时推进当前段的步骤，只增不减，不超过步骤数；时间线来源为 location', () => {
    const draft = makeState({ locationConsent: true });
    const r1 = applyEvent(draft, { type: 'location', step: 2 }, 'demo', opts);
    expect(r1).toMatchObject({ advanced: true, legIndex: 0 });
    expect(draft.tripCard!.legs[0]!.current).toBe(2);
    expect(r1.entry).toMatchObject({ source: 'location', at: '2026-10-26T20:00:00+08:00', text: '妈妈已到第 3/6 步「检票」' });

    const back = applyEvent(draft, { type: 'location', step: 1 }, 'demo', opts);
    expect(back.advanced).toBe(false);
    expect(draft.tripCard!.legs[0]!.current).toBe(2);

    const over = applyEvent(draft, { type: 'location', step: 99 }, 'demo', opts);
    expect(over.advanced).toBe(true);
    expect(draft.tripCard!.legs[0]!.current).toBe(6);
    expect(over.entry.text).toBe('妈妈本段行程已完成');

    // 第一段走完后，默认作用于下一段
    const next = applyEvent(draft, { type: 'location', step: 1 }, 'demo', opts);
    expect(next.legIndex).toBe(1);
    expect(draft.tripCard!.legs[1]!.current).toBe(1);
    expect(draft.timeline).toHaveLength(4);
  });

  it('未同意共享位置时只记录，不推进', () => {
    for (const consent of [undefined, false]) {
      const draft = makeState(consent === undefined ? {} : { locationConsent: consent });
      const r = applyEvent(draft, { type: 'location', legIndex: 0, step: 3 }, 'demo', opts);
      expect(r.advanced).toBe(false);
      expect(draft.tripCard!.legs[0]!.current).toBe(0);
      expect(r.entry.text).toBe('收到位置（第 4/6 步「上车」），但妈妈未共享位置，未推进');
      expect(r.entry.source).toBe('location');
    }
  });

  it('没有行程卡时只记录；legIndex 超出范围时报 400，状态不变', () => {
    const empty = makeState(null);
    expect(applyEvent(empty, { type: 'location', step: 1 }, 'demo', opts).entry.text).toContain('还没有行程卡');

    const store = new StateStore({ state: makeState({ locationConsent: true }) });
    expect(() => store.update((d) => applyEvent(d, { type: 'location', legIndex: 5, step: 1 }, 'demo', opts))).toThrow(HttpError);
    expect(store.version).toBe(0);
    expect(store.get().timeline).toEqual([]);
  });

  it('currentLegIndex：第一段没走完的，都走完取最后一段', () => {
    expect(currentLegIndex({ legs: [] })).toBe(-1);
    expect(currentLegIndex({ legs: [legGuide('a', 6), legGuide('b', 2)] })).toBe(1);
    expect(currentLegIndex({ legs: [legGuide('a', 6), legGuide('b', 6)] })).toBe(1);
  });
});

describe('applyEvent：其他事件', () => {
  it('写入时间线并标明来源', () => {
    const draft = makeState();
    draft.plan = {
      legs: [
        {
          id: 'leg-out',
          direction: 'outbound',
          mode: 'train',
          productId: 'G80',
          fromId: 'gz-south',
          toId: 'bj-west',
          departAt: '2026-10-28T10:00:00+08:00',
          arriveAt: '2026-10-28T17:38:00+08:00',
          seatClass: 'first',
          fromName: '广州南站',
          toName: '北京西站',
          carrier: '复兴号 CR400AF',
          durationMin: 458,
          seatClassName: '一等座',
          price: 1380,
        },
      ],
      destination: '北京',
      travelers: 2,
      serviceIds: [],
      services: [],
      pickup: { type: 'car', name: '张师傅', meetPoint: '北出站口', meetAt: '2026-10-28T17:50:00+08:00' },
      days: [],
      leaveAt: '2026-10-28T08:10:00+08:00',
      leaveAtDefaulted: false,
      lineItems: [],
      total: 0,
    };
    const texts = [
      applyEvent(draft, { type: 'delay', minutes: 20 }, 'demo', opts),
      applyEvent(draft, { type: 'arriving' }, 'demo', opts),
      applyEvent(draft, { type: 'met' }, 'elder', opts),
      applyEvent(draft, { type: 'checkin' }, 'demo', opts),
      applyEvent(draft, { type: 'attraction', attractionId: 'bj-palace-museum' }, 'demo', opts),
      applyEvent(draft, { type: 'hotel' }, 'demo', opts),
    ].map((r) => r.entry.text);
    expect(texts).toEqual([
      'G80 列车晚点 20 分钟',
      'G80 即将到站，妈妈准备下车',
      '妈妈已和张师傅会合',
      '妈妈已入住酒店',
      '妈妈已到达故宫博物院',
      '妈妈已返回酒店',
    ]);
    expect(draft.timeline.map((t) => t.source)).toEqual(['demo', 'demo', 'elder', 'demo', 'demo', 'demo']);
    expect(new Set(draft.timeline.map((t) => t.id)).size).toBe(6);
  });

  it('写完时间线后调用已注册的处理函数，取消注册后不再调用', () => {
    const calls: string[] = [];
    const off = registerEventHandler('delay', (d, c) => {
      calls.push(`${c.event.minutes}:${c.source}`);
      d.tripCard!.legs[0]!.delayMin = c.event.minutes;
      c.entry.text += '（已通知）';
    });
    const draft = makeState();
    const r = applyEvent(draft, { type: 'delay', minutes: 30 }, 'demo', opts);
    expect(calls).toEqual(['30:demo']);
    expect(draft.tripCard!.legs[0]!.delayMin).toBe(30);
    expect(r.entry.text).toBe('列车晚点 30 分钟（已通知）');
    off();
    applyEvent(draft, { type: 'delay', minutes: 10 }, 'demo', opts);
    expect(calls).toHaveLength(1);
  });
});

describe('DemoEventSchema', () => {
  it('校验事件参数', () => {
    expect(DemoEventSchema.parse({ type: 'delay', minutes: 20 })).toEqual({ type: 'delay', minutes: 20 });
    expect(DemoEventSchema.safeParse({ type: 'delay' }).success).toBe(false);
    expect(DemoEventSchema.safeParse({ type: 'location', step: -1 }).success).toBe(false);
    expect(DemoEventSchema.safeParse({ type: 'teleport' }).success).toBe(false);
    expect(DemoEventSchema.safeParse({ type: 'met', extra: 1 }).success).toBe(false);
  });
});
