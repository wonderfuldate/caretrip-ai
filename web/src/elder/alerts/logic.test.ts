import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { addMinutes } from '../../../../shared/time';
import type { DelayNotice, Elder, EndNotice, LegGuide, Reminder, TripCard } from '../../../../shared/types';
import { ApiError } from '../../common/api';
import { cardKeyOf, type ElderSource } from '../view';
import {
  ackSettled,
  alertsOf,
  alertSpeechKey,
  keyParts,
  loadReadKeys,
  pendingEndKey,
  pickAlert,
  READ_MAX,
  READ_STORAGE_KEY,
  saveReadKey,
  type ReadStorage,
} from './logic';

const T = (hhmm: string, day = 27) => `2026-10-${day}T${hhmm}:00+08:00`;

const legOf = (patch: Partial<LegGuide> = {}): LegGuide => ({
  legId: 'leg-out',
  mode: 'train',
  direction: 'outbound',
  productId: 'G81',
  fromName: '广州南站',
  toName: '北京西站',
  departAt: T('09:00'),
  arriveAt: T('17:00'),
  leaveAt: T('07:30'),
  seatText: '2 车 6C、6D',
  steps: [],
  current: 4,
  delayMin: 0,
  ...patch,
});

const rem = (id: string, kind: string, triggerAt: string, status: Reminder['status'] = 'shown', patch: Partial<Reminder> = {}): Reminder => ({
  id,
  kind,
  triggerAt,
  mandarin: `${id}的普通话。`,
  dialect: `${id}嘅粤语。`,
  status,
  ...patch,
});

const delayOf = (patch: Partial<DelayNotice> = {}): DelayNotice => ({
  id: 'delay-comfort-leg-out-20-12',
  kind: 'comfort',
  legId: 'leg-out',
  at: T('15:00'),
  delayMin: 20,
  arriveAt: T('17:20'),
  mandarin: '列车晚点约 20 分钟，预计 17:20 到北京西站。坐着休息，不用着急。',
  dialect: '火车晚咗大约 20 分钟，预计 17:20 到北京西站。坐住唞下，唔使急。',
  audioUrl: '/media/tts/delay.mp3',
  ready: true,
  ...patch,
});

const endOf = (patch: Partial<EndNotice> = {}): EndNotice => ({
  id: 'end-leg-out-30',
  legId: 'leg-out',
  at: T('18:30'),
  mandarin: '已经通知了女儿，你们到酒店了，好好休息。',
  dialect: '已经话咗俾女儿知，你哋到酒店喇，好好休息。',
  audioUrl: '/media/tts/end.mp3',
  ready: true,
  ...patch,
});

function cardOf(patch: Partial<TripCard> = {}): TripCard {
  return {
    orderId: 'TC202610260001',
    primaryElderId: 'e1',
    legs: [legOf()],
    days: [],
    reminders: [],
    faq: [],
    overview: { mandarin: '概要', dialect: '概要' },
    dayCards: [],
    compiled: { dialectDone: true, audioDone: true },
    delivered: true,
    deliveredAt: '2026-10-26T20:00:00+08:00',
    opened: true,
    locationConsent: true,
    tripEnded: false,
    ...patch,
  };
}

const elder: Elder = { id: 'e1', title: '妈妈', name: '陈秀英', phone: '13800000000', dialect: 'yue', isPrimary: true };

const stateOf = (card: TripCard | undefined): ElderSource => ({
  ...(card ? { tripCard: card } : {}),
  request: { childTitle: '女儿', packageType: 'gift', elders: [elder], destination: '北京' },
  plan: { destination: '北京' },
});

const ids = (s: ElderSource, local = {}) => alertsOf(s, local).map((a) => `${a.source}:${a.id}`);

describe('alertsOf / pickAlert：此刻显示哪一条整屏提示', () => {
  it('没有行程卡、还没送出或还没打开时不显示', () => {
    const reminders = [rem('rem-eve', 'eve', T('19:00', 26))];
    expect(pickAlert(undefined)).toBeUndefined();
    expect(pickAlert(stateOf(undefined))).toBeUndefined();
    expect(pickAlert(stateOf(cardOf({ reminders, delivered: false })))).toBeUndefined();
    expect(pickAlert(stateOf(cardOf({ reminders, opened: false })))).toBeUndefined();
    expect(pickAlert(stateOf(cardOf({ reminders })))?.id).toBe('rem-eve');
  });

  it('已展示未确认的提醒按 triggerAt 先后，一次一条；scheduled、acked、skipped 的不显示', () => {
    const card = cardOf({
      reminders: [
        rem('rem-medicine', 'medicine', T('12:00')),
        rem('rem-leave', 'leave', T('06:30')),
        rem('rem-eve', 'eve', T('19:00', 26), 'acked'),
        rem('rem-stretch', 'stretch', T('11:00'), 'skipped'),
        rem('rem-meal', 'meal', T('13:00'), 'scheduled'),
      ],
    });
    expect(ids(stateOf(card))).toEqual(['reminder:rem-leave', 'reminder:rem-medicine']);
    const first = pickAlert(stateOf(card))!;
    expect(first).toMatchObject({ source: 'reminder', icon: 'bell', title: '准备出门', lines: ['rem-leave嘅粤语。'] });
    expect(first.speech).toEqual({ text: 'rem-leave嘅粤语。', lang: 'yue', key: alertSpeechKey(first.key) });
  });

  it('优先级：晚点安抚 > 快到站 > 其他提醒 > 本程结束', () => {
    const card = cardOf({
      legs: [legOf({ delayMin: 20 })],
      reminders: [
        rem('rem-medicine', 'medicine', T('12:00')),
        rem('rem-arriving-leg-out', 'arriving', T('17:05'), 'shown', { audioUrl: '/media/tts/arr.mp3' }),
      ],
      delayNotice: delayOf(),
      endNotice: endOf(),
    });
    expect(ids(stateOf(card))).toEqual([
      'delay:delay-comfort-leg-out-20-12',
      'reminder:rem-arriving-leg-out',
      'reminder:rem-medicine',
      'end:end-leg-out-30',
    ]);
    const arriving = alertsOf(stateOf(card))[1]!;
    expect(arriving.title).toBe('快到站了');
    expect(arriving.speech.url).toBe('/media/tts/arr.mp3');
    // 飞机：快落地了
    const flight = cardOf({ legs: [legOf({ mode: 'flight' })], reminders: [rem('rem-arriving-leg-out', 'arriving', T('17:05'))] });
    expect(pickAlert(stateOf(flight))?.title).toBe('快落地了');
  });

  it('本机已处理的跳过，显示下一条；一键重置后重新送出的卡不受影响', () => {
    const card = cardOf({ reminders: [rem('rem-leave', 'leave', T('06:30')), rem('rem-medicine', 'medicine', T('12:00'))] });
    const first = pickAlert(stateOf(card))!;
    expect(pickAlert(stateOf(card), { done: new Set([first.key]) })?.id).toBe('rem-medicine');
    // 重新送出（deliveredAt 不同）：编号相同的提醒照常显示
    const again = cardOf({ ...card, deliveredAt: '2026-10-26T21:00:00+08:00' });
    expect(cardKeyOf(again)).not.toBe(cardKeyOf(card));
    expect(pickAlert(stateOf(again), { done: new Set([first.key]) })?.id).toBe('rem-leave');
  });

  it('晚点提示：方言还没改写好时显示并朗读普通话原文，改好后换成方言和语音，键不变', () => {
    const legs = [legOf({ delayMin: 20 })];
    const before = pickAlert(stateOf(cardOf({ legs, delayNotice: delayOf({ ready: false, dialect: delayOf().mandarin, audioUrl: undefined }) })))!;
    expect(before).toMatchObject({ source: 'delay', icon: 'clock', title: '列车晚点了' });
    expect(before.lines).toEqual(['列车晚点约 20 分钟，预计 17:20 到北京西站。', '坐着休息，不用着急。']);
    expect(before.speech).toEqual({ text: delayOf().mandarin, lang: 'cmn', key: alertSpeechKey(before.key) });

    const after = pickAlert(stateOf(cardOf({ legs, delayNotice: delayOf() })))!;
    expect(after.key).toBe(before.key);
    expect(after.lines[0]).toBe('火车晚咗大约 20 分钟，预计 17:20 到北京西站。');
    expect(after.speech).toEqual({ url: '/media/tts/delay.mp3', text: delayOf().dialect, lang: 'yue', key: before.speech.key });
  });

  it('晚点提示：与接站人会合或本程结束后不再显示；航班为“航班延误了”，推后接站为“接站时间改了”', () => {
    const notice = delayOf();
    expect(pickAlert(stateOf(cardOf({ legs: [legOf({ delayMin: 20, metAt: T('17:40') })], delayNotice: notice })))).toBeUndefined();
    expect(pickAlert(stateOf(cardOf({ legs: [legOf({ delayMin: 20, endedAt: T('18:30') })], delayNotice: notice })))).toBeUndefined();
    expect(pickAlert(stateOf(cardOf({ legs: [legOf({ delayMin: 20, mode: 'flight' })], delayNotice: notice })))?.title).toBe('航班延误了');
    const pickup = delayOf({ id: 'delay-pickup-leg-out-20-15', kind: 'pickup', meetAt: T('17:50') });
    expect(pickAlert(stateOf(cardOf({ legs: [legOf({ delayMin: 20 })], delayNotice: pickup })))?.title).toBe('接站时间改了');
  });

  it('本程结束：等方言改写好再显示，等太久先显示普通话原文；标题带子女称呼', () => {
    const waiting = stateOf(cardOf({ endNotice: endOf({ ready: false, dialect: endOf().mandarin, audioUrl: undefined }) }));
    expect(pickAlert(waiting)).toBeUndefined();
    const key = pendingEndKey(waiting)!;
    expect(key).toBeDefined();
    const shown = pickAlert(waiting, { endWaitOver: new Set([key]) })!;
    expect(shown).toMatchObject({ source: 'end', icon: 'check', title: '已经告诉女儿了', key });
    expect(shown.speech.lang).toBe('cmn');
    expect(pendingEndKey(waiting, { endWaitOver: new Set([key]) })).toBeUndefined();

    const ready = stateOf(cardOf({ endNotice: endOf() }));
    expect(pendingEndKey(ready)).toBeUndefined();
    expect(pickAlert(ready)?.speech).toMatchObject({ url: '/media/tts/end.mp3', text: endOf().dialect, lang: 'yue' });
    expect(pickAlert(ready, { done: new Set([key]) })).toBeUndefined();
  });
});

describe('keyParts：大字里的时间、车次和分钟数加大加粗', () => {
  it('拆出关键信息，其余原样保留', () => {
    expect(keyParts('明天07:30出门，坐G81去北京，大约 20 分钟')).toEqual([
      { text: '明天', key: false },
      { text: '07:30', key: true },
      { text: '出门，坐', key: false },
      { text: 'G81', key: true },
      { text: '去北京，大约 ', key: false },
      { text: '20 分钟', key: true },
    ]);
    expect(keyParts('好好休息。')).toEqual([{ text: '好好休息。', key: false }]);
  });
});

describe('ackSettled：确认失败时是否也关掉', () => {
  const err = (status: number, kind: 'http' | 'network' | 'timeout' = 'http') =>
    new ApiError('x', { status, kind, method: 'POST', path: '/api/elder/action' });
  it('409、404 当作已处理；网络错误、超时和服务端出错保留卡片', () => {
    expect(ackSettled(err(409))).toBe(true);
    expect(ackSettled(err(404))).toBe(true);
    expect(ackSettled(err(500))).toBe(false);
    expect(ackSettled(err(0, 'network'))).toBe(false);
    expect(ackSettled(err(0, 'timeout'))).toBe(false);
    expect(ackSettled(new Error('x'))).toBe(false);
  });
});

describe('已读记录（localStorage）', () => {
  const memory = (): ReadStorage & { map: Map<string, string> } => {
    const map = new Map<string, string>();
    return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
  };
  it('写入后能读出，重复的只留一条，最多保留最近的 READ_MAX 条；内容损坏时当作没有', () => {
    const s = memory();
    expect(loadReadKeys(s)).toEqual([]);
    saveReadKey(s, 'a');
    saveReadKey(s, 'b');
    expect(saveReadKey(s, 'a')).toEqual(['b', 'a']);
    expect(loadReadKeys(s)).toEqual(['b', 'a']);
    for (let i = 0; i < READ_MAX + 5; i += 1) saveReadKey(s, `k${i}`);
    const list = loadReadKeys(s);
    expect(list).toHaveLength(READ_MAX);
    expect(list.at(-1)).toBe(`k${READ_MAX + 4}`);
    s.map.set(READ_STORAGE_KEY, '{oops');
    expect(loadReadKeys(s)).toEqual([]);
    expect(loadReadKeys(undefined)).toEqual([]);
  });
});

// Feature: xiaoxing-elder-travel, Property 9: 提醒在确认前一直显示（长辈端提醒层）
// **Validates: Requirements 13.3, 14.6, 17.3, 26.11**
describe('Property 9：已展示的提醒在确认前一直在提醒层里', () => {
  const STATUSES = ['scheduled', 'shown', 'acked', 'skipped'] as const;
  const KINDS = ['eve', 'leave', 'medicine', 'stretch', 'arriving', 'dayLeave', 'meal', 'nap', 'backHotel'] as const;
  const reminderArb = fc.record({
    kind: fc.constantFrom(...KINDS),
    status: fc.constantFrom(...STATUSES),
    minute: fc.integer({ min: 0, max: 3 * 24 * 60 }),
    doneLocally: fc.boolean(),
  });

  it('每条已展示、本机还没点“知道了”的提醒都在队列里且只出现一次；第一条不会是更低优先级的', () => {
    fc.assert(
      fc.property(fc.array(reminderArb, { maxLength: 12 }), fc.boolean(), fc.boolean(), (drafts, withDelay, withEnd) => {
        const reminders = drafts.map((d, i) => rem(`rem-${d.kind}-${i}`, d.kind, addMinutes(T('00:00', 26), d.minute), d.status));
        const doneIds = new Set(reminders.filter((_, i) => drafts[i]!.doneLocally).map((r) => r.id));
        const card = cardOf({
          legs: [legOf({ delayMin: withDelay ? 20 : 0 })],
          reminders,
          ...(withDelay ? { delayNotice: delayOf() } : {}),
          ...(withEnd ? { endNotice: endOf() } : {}),
        });
        const s = stateOf(card);
        const all = alertsOf(s);
        // 本机点过“知道了”、服务端状态还没更新的提醒
        const done = new Set(all.filter((a) => a.source === 'reminder' && doneIds.has(a.id)).map((a) => a.key));
        const list = alertsOf(s, { done });

        const expected = reminders.filter((r) => r.status === 'shown' && !doneIds.has(r.id)).map((r) => r.id);
        const got = list.filter((a) => a.source === 'reminder').map((a) => a.id);
        expect([...got].sort()).toEqual([...expected].sort());
        expect(new Set(got).size).toBe(got.length);

        const first = list[0];
        if (withDelay) expect(first?.source).toBe('delay');
        else if (expected.length > 0) expect(first?.source).toBe('reminder');
        else expect(first?.source).toBe(withEnd ? 'end' : undefined);
        // 到站提醒排在其他提醒前面
        const kinds = list.filter((a) => a.source === 'reminder').map((a) => card.reminders.find((r) => r.id === a.id)!.kind);
        const lastArriving = kinds.lastIndexOf('arriving');
        const firstOther = kinds.findIndex((k) => k !== 'arriving');
        if (lastArriving >= 0 && firstOther >= 0) expect(lastArriving).toBeLessThan(firstOther);
      }),
      { numRuns: 100 },
    );
  });
});
