import { describe, expect, it } from 'vitest';
import type { Reminder } from '../../shared/types';
import { StateStore } from '../state/store';
import { advanceReminders, applyReminderAdvance, presetTimes, Scheduler } from './scheduler';
import { DEMO_START, makeReminders, makeState, reminder } from './test-fixture';

const statusOf = (list: Reminder[]) => Object.fromEntries(list.map((r) => [r.id, r.status]));

describe('advanceReminders：tick', () => {
  it('到点且仍为 scheduled 的提醒按触发时间先后标为 shown', () => {
    const list = makeReminders().reverse();
    const r = advanceReminders(list, DEMO_START, '2026-10-28T07:10:00+08:00', 'tick');
    expect(r.changed).toBe(true);
    expect(r.shown.map((x) => x.id)).toEqual(['eve', 'leave']);
    expect(statusOf(r.reminders)).toMatchObject({ eve: 'shown', leave: 'shown', arr: 'scheduled' });
    // 不修改输入，顺序与输入相同
    expect(list.every((x) => x.status === 'scheduled')).toBe(true);
    expect(r.reminders.map((x) => x.id)).toEqual(list.map((x) => x.id));
  });

  it('没有到点的提醒时没有变化', () => {
    const r = advanceReminders(makeReminders(), DEMO_START, '2026-10-27T18:59:59+08:00', 'tick');
    expect(r.changed).toBe(false);
    expect(r.shown).toEqual([]);
  });

  it('每条提醒最多 shown 一次', () => {
    const first = advanceReminders(makeReminders(), 0, '2026-10-27T19:00:00+08:00', 'tick');
    expect(first.shown.map((x) => x.id)).toEqual(['eve']);
    const second = advanceReminders(first.reminders, 0, '2026-10-27T19:30:00+08:00', 'tick');
    expect(second.changed).toBe(false);
  });
});

describe('advanceReminders：jump', () => {
  it('向后跳转越过的提醒标为 skipped，跳转目标之后的保持 scheduled，由之后的 tick 触发', () => {
    const target = '2026-10-28T07:09:55+08:00';
    const jumped = advanceReminders(makeReminders(), DEMO_START, target, 'jump');
    expect(jumped.skipped.map((x) => x.id)).toEqual(['eve']);
    expect(statusOf(jumped.reminders)).toMatchObject({ eve: 'skipped', leave: 'scheduled' });
    const ticked = advanceReminders(jumped.reminders, target, '2026-10-28T07:10:00+08:00', 'tick');
    expect(ticked.shown.map((x) => x.id)).toEqual(['leave']);
    expect(statusOf(ticked.reminders).eve).toBe('skipped');
  });

  it('shown 的提醒在 ack 之前一直保持 shown，acked 的不变', () => {
    const list = [
      reminder('a', 'eve', '2026-10-27T19:00:00+08:00', 'shown'),
      reminder('b', 'leave', '2026-10-28T07:10:00+08:00', 'acked'),
    ];
    const forward = advanceReminders(list, DEMO_START, '2026-11-02T00:00:00+08:00', 'jump');
    expect(forward.changed).toBe(false);
    const back = advanceReminders(list, '2026-11-02T00:00:00+08:00', DEMO_START, 'jump');
    expect(statusOf(back.reminders)).toEqual({ a: 'shown', b: 'acked' });
    expect(advanceReminders(list, 0, '2026-11-02T00:00:00+08:00', 'tick').changed).toBe(false);
  });

  it('往回跳转不改变任何提醒；skipped 的之后也不再展示', () => {
    const jumped = advanceReminders(makeReminders(), DEMO_START, '2026-10-28T08:00:00+08:00', 'jump');
    expect(statusOf(jumped.reminders)).toMatchObject({ eve: 'skipped', leave: 'skipped', arr: 'scheduled' });
    const back = advanceReminders(jumped.reminders, '2026-10-28T08:00:00+08:00', DEMO_START, 'jump');
    expect(back.changed).toBe(false);
    const ticked = advanceReminders(jumped.reminders, DEMO_START, '2026-10-28T17:23:00+08:00', 'tick');
    expect(ticked.shown.map((x) => x.id)).toEqual(['arr']);
  });
});

describe('applyReminderAdvance', () => {
  it('为新展示的提醒写时间线：已提醒{主联系人称呼}', () => {
    const draft = makeState();
    const r = applyReminderAdvance(draft, 0, '2026-10-27T19:00:02+08:00', 'tick');
    expect(r.shown.map((x) => x.id)).toEqual(['eve']);
    expect(draft.tripCard!.reminders[0]!.status).toBe('shown');
    expect(draft.timeline).toEqual([
      { id: expect.any(String), at: '2026-10-27T19:00:02+08:00', text: '已提醒妈妈：eve 提醒', source: 'demo' },
    ]);
  });

  it('取不到主联系人时称呼为长辈；跳过的提醒不写时间线；没有行程卡时什么都不做', () => {
    const draft = makeState();
    delete draft.request;
    applyReminderAdvance(draft, DEMO_START, '2026-10-28T07:09:55+08:00', 'jump');
    expect(draft.timeline).toEqual([]);
    applyReminderAdvance(draft, 0, '2026-10-28T07:10:00+08:00', 'tick');
    expect(draft.timeline.map((t) => t.text)).toEqual(['已提醒长辈：leave 提醒']);
    const empty = makeState(null);
    expect(applyReminderAdvance(empty, 0, '2026-11-02T00:00:00+08:00', 'tick').changed).toBe(false);
  });
});

describe('Scheduler', () => {
  it('有提醒到点才更新状态，没有变化时版本号不变', () => {
    let real = 0;
    const store = new StateStore({ state: makeState() });
    const scheduler = new Scheduler({ store, realNow: () => real });
    expect(scheduler.tick()).toEqual([]);
    expect(store.version).toBe(0);

    // 1 倍速：从 10-26 20:00 走到 10-27 19:00
    real = 23 * 60 * 60 * 1000;
    expect(scheduler.tick().map((r) => r.id)).toEqual(['eve']);
    expect(store.version).toBe(1);
    expect(store.get().timeline).toHaveLength(1);
    expect(scheduler.tick()).toEqual([]);
    expect(store.version).toBe(1);
  });

  it('start 和 stop', () => {
    const scheduler = new Scheduler({ store: new StateStore({ state: makeState(null) }) });
    scheduler.start();
    expect(scheduler.running).toBe(true);
    scheduler.stop();
    expect(scheduler.running).toBe(false);
  });
});

describe('presetTimes', () => {
  it('没有行程卡时只有下单时', () => {
    expect(presetTimes(makeState(null), DEMO_START)).toEqual([{ key: 'order', label: '下单时', at: DEMO_START }]);
  });

  it('关键提醒前 5 秒，返程日 07:00，按时间先后', () => {
    const presets = presetTimes(makeState(), DEMO_START);
    expect(presets.map((p) => [p.key, p.at])).toEqual([
      ['order', DEMO_START],
      ['eve', '2026-10-27T18:59:55+08:00'],
      ['leave', '2026-10-28T07:09:55+08:00'],
      ['arriving', '2026-10-28T17:22:55+08:00'],
      ['tourDay', '2026-10-29T08:29:55+08:00'],
      ['returnDay', '2026-11-01T07:00:00+08:00'],
    ]);
    expect(presets.every((p) => p.label.length > 0)).toBe(true);
  });

  it('提醒里没有对应种类时按出行信息和方案推算', () => {
    const state = makeState({ reminders: [] });
    state.plan = {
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
      days: [],
      leaveAt: '2026-10-28T08:10:00+08:00',
      leaveAtDefaulted: false,
      lineItems: [],
      total: 0,
    };
    expect(presetTimes(state, DEMO_START).map((p) => [p.key, p.at])).toEqual([
      ['order', DEMO_START],
      ['eve', '2026-10-27T18:59:55+08:00'],
      ['leave', '2026-10-28T07:09:55+08:00'],
      ['arriving', '2026-10-28T17:22:55+08:00'],
      ['returnDay', '2026-11-01T07:00:00+08:00'],
    ]);
  });
});
