// 长辈端首页规则的单元测试：真实演示数据编译的行程卡（去程 G66、张师傅接站、新侨诺富特、10-29 起 4 个游玩日），
// 演示时钟停在指定时刻，长辈默认不共享位置。
import { beforeAll, describe, expect, it } from 'vitest';
import { demoQaState } from '../../../../server/elder/test-qa-fixture';
import { loadRealDataset } from '../../../../server/orders/test-plan';
import type { Dataset } from '../../../../server/dataset';
import { addMinutes } from '../../../../shared/time';
import type { DemoState, Slot } from '../../../../shared/types';
import {
  actionDoneText,
  ALREADY_TEXT,
  atHotel,
  BASE_SCREEN,
  fitCard,
  textEm,
  wrappedLines,
  cardSpeechKey,
  cardSpeechOf,
  confirmActionOf,
  dayCardSpeech,
  homeCardOf,
  initialDayIndex,
  keyInfoOf,
  noticeLineOf,
} from './logic';

let ds: Dataset;
beforeAll(() => {
  ds = loadRealDataset();
});

const TOUR_DAY = '2026-10-29';

function stateAt(at: string, patch?: (s: DemoState) => void): DemoState {
  const s = demoQaState(ds, at);
  s.tripCard!.locationConsent = false;
  patch?.(s);
  return s;
}

/** 去程（第一段）；修改它时要在 stateAt 的 patch 里改 */
const outbound = (s: DemoState) => s.tripCard!.legs.find((l) => l.direction === 'outbound')!;

/** 游玩日第一天的景点时间段 */
function tourAttraction(s: DemoState): Slot {
  return s.tripCard!.days.find((d) => d.date === TOUR_DAY)!.slots.find((x) => x.kind === 'attraction')!;
}

/** 演示时钟设在 at、修改后的状态 */
function at(iso: string, patch?: (s: DemoState) => void) {
  const s = stateAt(iso, patch);
  return { s, card: homeCardOf(s, iso) };
}

describe('乘车日', () => {
  it('不共享位置时显示“我到了”，共享位置时不显示', () => {
    const base = stateAt('2026-10-28T00:00:00+08:00');
    const time = addMinutes(outbound(base).leaveAt, 10);
    const { s, card } = at(time, (x) => (outbound(x).current = 1));
    expect(card.kind).toBe('travel');
    expect(confirmActionOf(s, card)).toEqual({ action: 'arrived', label: '我到了' });
    s.tripCard!.locationConsent = true;
    expect(confirmActionOf(s, card)).toBeUndefined();
  });

  it('关键信息最多 4 项：出门前突出出门时间，之后是车次、出发时间、座位、接站人；不显示“检票口：看大屏”', () => {
    const base = stateAt('2026-10-28T00:00:00+08:00');
    const leg = outbound(base);
    const before = at(addMinutes(leg.leaveAt, -30)).card;
    expect(keyInfoOf(before).map((i) => i.label)).toEqual(['出门时间', '车次', '出发时间', '座位']);
    const onTheWay = at(addMinutes(leg.leaveAt, 10), (x) => (outbound(x).current = 1)).card;
    const info = keyInfoOf(onTheWay);
    expect(info.map((i) => i.label)).toEqual(['车次', '出发时间', '座位', '接站人']);
    expect(info.find((i) => i.label === '车次')?.value).toBe(leg.productId);
    expect(info.map((i) => i.value)).not.toContain('看大屏');
  });

  it('有晚点提示时少显示一项，提示只显示一句', () => {
    const notice = {
      id: 'n1',
      kind: 'comfort' as const,
      text: '列车晚点约 20 分钟，预计 18:20 到北京西站。坐着休息，不用着急，张师傅会等你们。',
    };
    const keyInfo = ['出门时间', '预计到达', '车次', '出发时间', '座位'].map((label) => ({ label, value: 'x' }));
    expect(keyInfoOf({ kind: 'travel', keyInfo, lines: [], notice })).toHaveLength(3);
    expect(noticeLineOf({ notice })).toBe('列车晚点约 20 分钟，预计 18:20 到北京西站');
    const pickup = { ...notice, kind: 'pickup' as const, text: '已经跟张师傅说好了。张师傅会在 18:40，在北出站口等你们。不用着急。' };
    expect(noticeLineOf({ notice: pickup })).toBe('张师傅会在 18:40，在北出站口等你们');
    expect(noticeLineOf({})).toBeUndefined();
  });

  it('本段完成后：先“我见到张师傅了”，会合后“到酒店了”，入住后不再显示', () => {
    const base = stateAt('2026-10-28T00:00:00+08:00');
    const time = addMinutes(outbound(base).arriveAt, 30);
    const done = (x: DemoState) => (outbound(x).current = outbound(x).steps.length);
    const first = at(time, done);
    expect(first.card.kind).toBe('afterTravel');
    expect(confirmActionOf(first.s, first.card)).toEqual({ action: 'met', label: `我见到${first.s.plan!.pickup!.name}了` });
    expect(keyInfoOf(first.card)[0]).toEqual({ label: '接站人', value: first.s.plan!.pickup!.name });

    const met = at(time, (x) => {
      done(x);
      outbound(x).metAt = time;
    });
    expect(confirmActionOf(met.s, met.card)).toEqual({ action: 'hotel', label: '到酒店了' });

    const checkedIn = at(time, (x) => {
      done(x);
      Object.assign(outbound(x), { metAt: time, checkinAt: time, endedAt: time });
    });
    expect(confirmActionOf(checkedIn.s, checkedIn.card)).toBeUndefined();
  });
});

describe('一屏放下', () => {
  const info = ['车次', '出发时间', '座位', '接站人'].map((label, i) => ({ label, value: ['G66', '10:00', '2 车 6C、6D', '张师傅'][i]! }));
  const longStep = {
    title: '第 2 步：进站',
    lines: ['到了广州南站，从 3 楼进站口进去，刷身份证过闸机，包放上安检机', '有事就找穿红马甲的工作人员'],
    keyInfo: info,
  };

  it('简短任务与一项重点信息可完整显示', () => {
    const short = { title: '第 2 步：进站', lines: ['从 3 楼进站口进去', '刷身份证过闸机'], keyInfo: info.slice(0, 1) };
    expect(fitCard(short, BASE_SCREEN, true)).toEqual(short);
  });

  it('大号重点与长任务优先；矮屏省去辅助信息，高屏保留完整内容', () => {
    const fitted = fitCard(longStep, BASE_SCREEN, true);
    expect(fitted.lines).toEqual([longStep.lines[0]]);
    expect(fitted.keyInfo).toEqual(info.slice(0, 1));
    const lower = fitCard(longStep, { width: 375, height: 760 }, true);
    expect(lower.lines).toHaveLength(1);
    expect(lower.keyInfo.map((i) => i.label)).toEqual(['车次']);
    expect(fitCard(longStep, { width: 375, height: 1100 }, true)).toEqual(longStep);
  });

  it('再放不下也至少留第 1 行和 1 项关键信息', () => {
    const fitted = fitCard({ ...longStep, lines: ['很长'.repeat(60)] }, { width: 360, height: 600 }, true);
    expect(fitted.lines).toHaveLength(1);
    expect(fitted.keyInfo).toHaveLength(1);
  });

  it('文字宽度估算：汉字 1，数字字母约 0.6', () => {
    expect(textEm('故宫')).toBe(2);
    expect(textEm('G66')).toBeCloseTo(1.8);
    expect(wrappedLines('', 10)).toBe(0);
    expect(wrappedLines('一二三四五六七八九十一', 10)).toBe(2);
  });
});

describe('游玩日', () => {
  it('去景点的路上：不共享位置时“我到了”；到达后卡片改为入园说明，不再显示按钮，播报内容随之变化', () => {
    const time = `${TOUR_DAY}T08:50:00+08:00`;
    const before = at(time);
    expect(before.card.kind).toBe('tour');
    expect(confirmActionOf(before.s, before.card)).toEqual({ action: 'arrived', label: '我到了' });

    const shared = at(time, (x) => (x.tripCard!.locationConsent = true));
    expect(confirmActionOf(shared.s, shared.card)).toBeUndefined();

    const slot = tourAttraction(before.s);
    const arrived = at(time, (x) => {
      x.tripCard!.dayProgress = [
        { date: TOUR_DAY, leftAt: time, attractions: [{ attractionId: slot.attractionId!, name: slot.attractionName!, at: time }] },
      ];
    });
    expect(arrived.card.arrived).toBe(true);
    expect(arrived.card.title).toBe(`到${slot.attractionName}了`);
    expect(arrived.card.lines).toContain(slot.entryMethod);
    expect(arrived.card.speakMandarin).toContain(slot.entryMethod!);
    expect(confirmActionOf(arrived.s, arrived.card)).toBeUndefined();
    expect(cardSpeechKey(arrived.s, arrived.card)).not.toBe(cardSpeechKey(before.s, before.card));
  });

  it('景点的关键信息：时间、入园方式等，与大字重复的不再显示，地点已在标题里', () => {
    const { card } = at(`${TOUR_DAY}T08:50:00+08:00`);
    const info = keyInfoOf(card);
    expect(info.length).toBeGreaterThan(0);
    expect(info.length).toBeLessThanOrEqual(3);
    expect(info[0]!.label).toBe('时间');
    expect(info.map((i) => i.label)).not.toContain('地点');
    for (const i of info.filter((x) => x.label === '怎么去')) expect(card.lines).not.toContain(i.value);
    expect(info[0]!.value).toMatch(/^\d{2}:\d{2}–\d{2}:\d{2}$/);
    // 首项时间与当前行动优先，辅助入口说明仅在新主视觉布局有空间时显示。
    const fitted = fitCard({ title: card.title, lines: card.lines, keyInfo: info }, BASE_SCREEN, true);
    expect(fitted.lines[0]).toBe(card.lines[0]);
    expect(fitted.keyInfo[0]).toEqual(info[0]);
    expect(fitted.keyInfo.every((item) => info.includes(item))).toBe(true);
  });

  it('午休时“回到酒店了”；回过酒店后不再显示，之后又去了景点再显示', () => {
    const time = `${TOUR_DAY}T13:40:00+08:00`;
    const rest = at(time);
    expect(rest.card.title).toBe('午休');
    expect(confirmActionOf(rest.s, rest.card)).toEqual({ action: 'hotel', label: '回到酒店了' });

    const back = at(time, (x) => {
      x.tripCard!.dayProgress = [{ date: TOUR_DAY, leftAt: `${TOUR_DAY}T08:50:00+08:00`, attractions: [], backHotelAt: `${TOUR_DAY}T13:35:00+08:00` }];
    });
    expect(confirmActionOf(back.s, back.card)).toBeUndefined();

    const p = { date: TOUR_DAY, attractions: [{ name: '景山', at: `${TOUR_DAY}T13:38:00+08:00` }], backHotelAt: `${TOUR_DAY}T13:35:00+08:00` };
    expect(atHotel(p)).toBe(false);
    expect(atHotel({ ...p, backHotelAt: `${TOUR_DAY}T13:39:00+08:00` })).toBe(true);
    expect(atHotel(undefined)).toBe(false);
  });

  it('当天安排都结束、还没报回酒店时显示“回到酒店了”', () => {
    const { s, card } = at(`${TOUR_DAY}T21:00:00+08:00`);
    expect(card.title).toBe('今天的安排都完成了');
    expect(confirmActionOf(s, card)).toEqual({ action: 'hotel', label: '回到酒店了' });
  });
});

describe('播报', () => {
  it('同一步的标识不随时间变化；换了一步才变；方言改写完成不算变化', () => {
    const base = stateAt('2026-10-28T00:00:00+08:00');
    const t1 = addMinutes(outbound(base).leaveAt, 5);
    const t2 = addMinutes(outbound(base).leaveAt, 25);
    const step1 = (x: DemoState) => (outbound(x).current = 1);
    const a = at(t1, step1);
    const b = at(t2, step1);
    expect(cardSpeechKey(b.s, b.card)).toBe(cardSpeechKey(a.s, a.card));

    const c = at(t2, (x) => (outbound(x).current = 2));
    expect(cardSpeechKey(c.s, c.card)).not.toBe(cardSpeechKey(a.s, a.card));

    const dialect = at(t1, (x) => {
      step1(x);
      outbound(x).steps[1]!.dialect = '粤：入闸';
    });
    expect(cardSpeechKey(dialect.s, dialect.card)).toBe(cardSpeechKey(a.s, a.card));
    expect(cardSpeechOf(dialect.s, dialect.card, 'yue').text).toBe('粤：入闸');
  });

  it('陪行步骤有预合成语音时播它，没有时浏览器朗读', () => {
    const base = stateAt('2026-10-28T00:00:00+08:00');
    const time = addMinutes(outbound(base).leaveAt, 10);
    const plain = at(time, (x) => (outbound(x).current = 1));
    expect(cardSpeechOf(plain.s, plain.card, 'yue').url).toBeUndefined();
    const withAudio = at(time, (x) => {
      outbound(x).current = 1;
      outbound(x).steps[1]!.audioUrl = '/media/tts/step1.mp3';
    });
    const speech = cardSpeechOf(withAudio.s, withAudio.card, 'yue');
    expect(speech).toMatchObject({ url: '/media/tts/step1.mp3', lang: 'yue' });
    expect(speech.key.startsWith('elder-home:')).toBe(true);
  });
});

describe('全部行程', () => {
  const days = [{ date: '2026-10-28' }, { date: '2026-10-29' }, { date: '2026-10-30' }];

  it('先显示今天；行程开始前显示第一天，结束后显示最后一天', () => {
    expect(initialDayIndex(days, '2026-10-29')).toBe(1);
    expect(initialDayIndex(days, '2026-10-26')).toBe(0);
    expect(initialDayIndex(days, '2026-11-05')).toBe(2);
    expect(initialDayIndex([], '2026-10-29')).toBe(0);
  });

  it('“听这一天”播预合成语音和方言文字', () => {
    const day = { date: '2026-10-29', title: '10月29日 周四 故宫', mandarin: '今天去故宫。', dialect: '今日去故宫。', audioUrl: '/media/tts/d.mp3' };
    expect(dayCardSpeech(day, 'yue')).toEqual({ url: '/media/tts/d.mp3', text: '今日去故宫。', lang: 'yue', key: 'elder-home-day:2026-10-29' });
  });
});

describe('确认后的提示', () => {
  it('会合、到酒店后告诉长辈已通知子女；没有变化时“已经记下了”；我到了不用提示', () => {
    expect(actionDoneText('met', true, '女儿')).toBe('好的，已经告诉女儿了');
    expect(actionDoneText('hotel', true, '女儿')).toBe('好的，已经告诉女儿了');
    expect(actionDoneText('arrived', true, '女儿')).toBeUndefined();
    expect(actionDoneText('arrived', false, '女儿')).toBe(ALREADY_TEXT);
  });
});
