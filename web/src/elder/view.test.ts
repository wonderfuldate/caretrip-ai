import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Elder, TripCard } from '../../../shared/types';
import {
  stageAdvance,
  advanceDelayMs,
  ADVANCE_PAUSE_MS,
  cardKeyOf,
  elderViewOf,
  firstOpeningStage,
  hasMessage,
  nextOpeningStage,
  openingSegment,
  openingSpeechKey,
  READ_MAX_MS,
  READ_MIN_MS,
  receivedTitle,
  speechLangOf,
  type ElderLocal,
  type ElderSource,
} from './view';

function cardOf(patch: Partial<TripCard> = {}): TripCard {
  return {
    orderId: 'TC202610260001',
    primaryElderId: 'e1',
    legs: [],
    days: [],
    reminders: [],
    faq: [],
    overview: { mandarin: '女儿给妈妈安排了5天的北京之旅。10月27日周二坐高铁去。', dialect: '女儿帮妈妈安排咗5日嘅北京之旅。10月27号礼拜二坐高铁去。' },
    dayCards: [],
    compiled: { dialectDone: true, audioDone: true },
    delivered: true,
    deliveredAt: '2026-10-26T20:00:00+08:00',
    opened: false,
    tripEnded: false,
    ...patch,
  };
}

const elder = (patch: Partial<Elder> = {}): Elder => ({
  id: 'e1',
  title: '妈妈',
  name: '陈秀英',
  phone: '13800000000',
  dialect: 'yue',
  isPrimary: true,
  ...patch,
});

function stateOf(card: TripCard | undefined, extra: Partial<ElderSource> = {}): ElderSource {
  return {
    ...(card ? { tripCard: card } : {}),
    request: { childTitle: '女儿', packageType: 'gift', elders: [elder()], destination: '北京' },
    plan: { destination: '北京' },
    ...extra,
  };
}

const local = (card: TripCard, stage: NonNullable<ElderLocal['opening']>['stage']): ElderLocal => ({
  opening: { cardKey: cardKeyOf(card), stage },
});

describe('elderViewOf：长辈端显示哪一页', () => {
  it('还没拿到快照时为 loading；没有行程卡或还没送出时为等待页', () => {
    expect(elderViewOf(undefined)).toEqual({ kind: 'loading' });
    expect(elderViewOf(stateOf(undefined))).toEqual({ kind: 'waiting' });
    expect(elderViewOf(stateOf(cardOf({ delivered: false })))).toEqual({ kind: 'waiting' });
    // 本机的打开流程不影响还没送出的卡
    const undelivered = cardOf({ delivered: false });
    expect(elderViewOf(stateOf(undelivered), local(undelivered, 'overview'))).toEqual({ kind: 'waiting' });
  });

  it('送达未打开时为收到提示', () => {
    expect(elderViewOf(stateOf(cardOf()))).toEqual({ kind: 'received' });
  });

  it('点了打开后按本机步骤显示：留言 → 概要 → 共享位置', () => {
    const card = cardOf({ message: { kind: 'text', text: '妈，好好玩' } });
    const s = stateOf(card);
    expect(elderViewOf(s, local(card, 'message'))).toEqual({ kind: 'opening', stage: 'message' });
    expect(elderViewOf(s, local(card, 'overview'))).toEqual({ kind: 'opening', stage: 'overview' });
    // 打开的请求还没生效（opened 仍为 false）也停在问共享位置
    expect(elderViewOf(s, local(card, 'consent'))).toEqual({ kind: 'opening', stage: 'consent' });
    // 服务端已记为打开，本机还在播留言、概要时不跳过
    const opened = { ...card, opened: true };
    expect(elderViewOf(stateOf(opened), local(opened, 'message'))).toEqual({ kind: 'opening', stage: 'message' });
    expect(elderViewOf(stateOf(opened), local(opened, 'overview'))).toEqual({ kind: 'opening', stage: 'overview' });
  });

  it('没有留言时本机的“留言”一步按概要处理', () => {
    const card = cardOf();
    expect(elderViewOf(stateOf(card), local(card, 'message'))).toEqual({ kind: 'opening', stage: 'overview' });
  });

  it('刷新页面（没有本机步骤）：已打开没选共享位置 → 问共享位置；选过 → 首页', () => {
    expect(elderViewOf(stateOf(cardOf({ opened: true })))).toEqual({ kind: 'opening', stage: 'consent' });
    expect(elderViewOf(stateOf(cardOf({ opened: true, locationConsent: true })))).toEqual({ kind: 'home' });
    expect(elderViewOf(stateOf(cardOf({ opened: true, locationConsent: false })))).toEqual({ kind: 'home' });
  });

  it('选择共享位置后进入首页（即使本机还停在问共享位置）', () => {
    const card = cardOf({ opened: true, locationConsent: false });
    expect(elderViewOf(stateOf(card), local(card, 'consent'))).toEqual({ kind: 'home' });
  });

  it('本机的打开流程只对同一张行程卡有效（一键重置后重新送出的卡从收到提示开始）', () => {
    const old = cardOf({ opened: true, locationConsent: true });
    const fresh = cardOf({ deliveredAt: '2026-10-26T21:00:00+08:00' });
    expect(cardKeyOf(old)).not.toBe(cardKeyOf(fresh));
    expect(elderViewOf(stateOf(fresh), local(old, 'consent'))).toEqual({ kind: 'received' });
    expect(elderViewOf(stateOf(fresh), local(old, 'overview'))).toEqual({ kind: 'received' });
  });
});

describe('打开流程的步骤', () => {
  it('有留言先播留言，没有直接播概要；之后依次为概要、共享位置', () => {
    expect(firstOpeningStage(cardOf({ message: { kind: 'text', text: '妈，好好玩' } }))).toBe('message');
    expect(firstOpeningStage(cardOf({ message: { kind: 'voice', audioUrl: '/media/a.wav' } }))).toBe('message');
    expect(firstOpeningStage(cardOf())).toBe('overview');
    expect(nextOpeningStage('message')).toBe('overview');
    expect(nextOpeningStage('overview')).toBe('consent');
    expect(nextOpeningStage('consent')).toBeUndefined();
  });

  it('空白文字留言、没有录音的语音留言都算没有留言', () => {
    expect(hasMessage(cardOf({ message: { kind: 'text', text: '  ' } }))).toBe(false);
    expect(hasMessage(cardOf({ message: { kind: 'voice' } }))).toBe(false);
  });
});

describe('receivedTitle：收到提示的大字', () => {
  it('称呼和城市来自状态', () => {
    expect(receivedTitle(stateOf(cardOf()))).toBe('女儿给您送来一趟北京之旅');
    expect(receivedTitle(stateOf(cardOf(), { request: { childTitle: '儿子', packageType: 'gift' }, plan: { destination: '杭州' } }))).toBe(
      '儿子给您送来一趟杭州之旅',
    );
  });

  it('没有方案目的地时用出行信息；探亲出行换一种说法；都没有时不提城市', () => {
    expect(receivedTitle({ request: { childTitle: '女儿', destination: '北京' } })).toBe('女儿给您送来一趟北京之旅');
    expect(receivedTitle({ request: { childTitle: '女儿', packageType: 'visit' }, plan: { destination: '北京' } })).toBe(
      '女儿给您安排好了去北京的行程',
    );
    expect(receivedTitle({})).toBe('孩子给您送来一份行程');
  });
});

describe('openingSegment：每一步的大字和语音', () => {
  it('文字留言：播服务端合成的方言朗读，显示方言文字', () => {
    const card = cardOf({
      message: { kind: 'text', text: '妈，好好玩，注意身体', dialectText: '妈，好好玩，保重身体', audioUrl: '/media/tts/m.mp3' },
    });
    expect(openingSegment(stateOf(card), 'message')).toEqual({
      stage: 'message',
      heading: '女儿对您说',
      lines: ['妈，好好玩，保重身体'],
      speech: { url: '/media/tts/m.mp3', text: '妈，好好玩，保重身体', lang: 'yue', key: openingSpeechKey('message') },
    });
  });

  it('文字留言还没有方言朗读时，浏览器用粤语朗读原文', () => {
    const card = cardOf({ message: { kind: 'text', text: '妈，好好玩' } });
    const seg = openingSegment(stateOf(card), 'message')!;
    expect(seg.lines).toEqual(['妈，好好玩']);
    expect(seg.speech).toEqual({ text: '妈，好好玩', lang: 'yue', key: openingSpeechKey('message') });
  });

  it('语音留言：播上传的录音', () => {
    const card = cardOf({ message: { kind: 'voice', audioUrl: '/media/voice.wav' } });
    const seg = openingSegment(stateOf(card), 'message')!;
    expect(seg.heading).toBe('女儿的语音留言');
    expect(seg.speech).toEqual({ url: '/media/voice.wav', key: openingSpeechKey('message') });
  });

  it('没有留言时没有留言这一段', () => {
    expect(openingSegment(stateOf(cardOf()), 'message')).toBeUndefined();
    expect(openingSegment(stateOf(undefined), 'overview')).toBeUndefined();
  });

  it('行程概要：方言文字按句显示，有预合成语音时播语音', () => {
    const card = cardOf({ overview: { mandarin: '普通话。', dialect: '第一句。第二句。', audioUrl: '/media/tts/o.mp3' } });
    const seg = openingSegment(stateOf(card), 'overview')!;
    expect(seg.lines).toEqual(['第一句。', '第二句。']);
    expect(seg.speech).toEqual({ url: '/media/tts/o.mp3', text: '第一句。第二句。', lang: 'yue', key: openingSpeechKey('overview') });
  });

  it('问共享位置：大字带子女称呼，浏览器用粤语朗读；讲普通话的长辈用普通话', () => {
    const seg = openingSegment(stateOf(cardOf({ opened: true })), 'consent')!;
    expect(seg.lines[0]).toBe('要不要和女儿共享位置？');
    expect(seg.speech.url).toBeUndefined();
    expect(seg.speech.lang).toBe('yue');
    expect(seg.speech.text).toContain('要唔要同女儿共享位置');

    const cmn = stateOf(cardOf(), { request: { childTitle: '儿子', elders: [elder({ dialect: 'cmn' })] } });
    expect(speechLangOf(cmn)).toBe('cmn');
    const s2 = openingSegment(cmn, 'consent')!;
    expect(s2.speech.lang).toBe('cmn');
    expect(s2.speech.text).toContain('要不要和儿子共享位置');
  });

  it('播报语言取接收行程卡的长辈', () => {
    const s = stateOf(cardOf({ primaryElderId: 'e2' }), {
      request: { childTitle: '女儿', elders: [elder({ id: 'e1', dialect: 'cmn', isPrimary: false }), elder({ id: 'e2', dialect: 'yue' })] },
    });
    expect(speechLangOf(s)).toBe('yue');
  });
});

describe('advanceDelayMs：一段播完后多久进入下一步', () => {
  it('播完稍停；被打断不自动前进；播不出来时按字数留出阅读时间', () => {
    expect(advanceDelayMs('done', '很长很长的文字')).toBe(ADVANCE_PAUSE_MS);
    expect(advanceDelayMs('stopped', '文字')).toBeUndefined();
    expect(advanceDelayMs('failed', '')).toBe(READ_MIN_MS);
    expect(advanceDelayMs('failed', '一'.repeat(20))).toBe(5000);
    expect(advanceDelayMs('failed', '一'.repeat(500))).toBe(READ_MAX_MS);
  });
});

describe('stageAdvance：自动前进和“跳过”', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('正在说时点跳过：立即进入下一步，之后停掉的那次播放（stopped）和计时都不会再前进', () => {
    const onAdvance = vi.fn();
    const a = stageAdvance(onAdvance);
    a.skip();
    expect(onAdvance).toHaveBeenCalledTimes(1);
    // stopAudio() 让那次播放以 stopped 结束
    a.played('stopped', '妈，好好玩');
    // 即使和“播完”同时到达也不会连跳两步
    a.played('done', '妈，好好玩');
    a.skip();
    vi.advanceTimersByTime(READ_MAX_MS * 2);
    expect(onAdvance).toHaveBeenCalledTimes(1);
  });

  it('播完稍停后前进一次；停顿中点跳过只前进一次，计时被取消', () => {
    const onAdvance = vi.fn();
    const a = stageAdvance(onAdvance);
    a.played('done', '');
    vi.advanceTimersByTime(ADVANCE_PAUSE_MS - 1);
    expect(onAdvance).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onAdvance).toHaveBeenCalledTimes(1);

    const b = vi.fn();
    const s = stageAdvance(b);
    s.played('failed', '一'.repeat(20));
    s.skip();
    vi.advanceTimersByTime(READ_MAX_MS);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('再听一遍取消已安排的前进；被打断（stopped）不前进；离开这一步后什么都不做', () => {
    const onAdvance = vi.fn();
    const a = stageAdvance(onAdvance);
    a.played('done', '');
    a.restart();
    a.played('stopped', '');
    vi.advanceTimersByTime(READ_MAX_MS);
    expect(onAdvance).not.toHaveBeenCalled();
    a.played('done', '');
    a.dispose();
    a.skip();
    vi.advanceTimersByTime(READ_MAX_MS);
    expect(onAdvance).not.toHaveBeenCalled();
  });
});
