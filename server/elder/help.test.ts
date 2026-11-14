// 求助卡核心的单元测试：按场景挑常用求助按钮、模板填充和四个要素、模型输出的解析和兜底、交给模型的当前情况。
import { describe, expect, it } from 'vitest';
import type { DemoState, LegGuide } from '../../shared/types';
import { loadRealDataset } from '../orders/test-plan';
import {
  buildHelpCardDeveloper,
  buildHelpReplyDeveloper,
  composeHelpCardText,
  ensureHelpCardElements,
  fallbackHelpCardText,
  fillHelpTemplate,
  helpButtonsOf,
  helpCardHasElements,
  helpLabelOf,
  helpNeedOf,
  helpSceneOf,
  helpVarsOf,
  interpretHelpCardOutput,
  interpretHelpReplyOutput,
  parseHelpCardJson,
  pickHelpPresets,
  presetHelpText,
} from './help';
import { demoQaState } from './test-qa-fixture';

const ds = loadRealDataset();

const DEPART_AT = '2026-10-28T09:00:00+08:00';
const ARRIVE_AT = '2026-10-28T18:10:00+08:00';
const TOUR_OUT_AT = '2026-10-29T10:00:00+08:00';
const TOUR_HOTEL_AT = '2026-10-29T07:30:00+08:00';
const RETURN_DEPART_AT = '2026-11-01T11:00:00+08:00';
const RETURN_ARRIVE_AT = '2026-11-01T16:30:00+08:00';

const legOf = (s: DemoState, direction: LegGuide['direction']) => s.tripCard!.legs.find((l) => l.direction === direction)!;

/** 演示状态：时钟停在 at，可以改去程或返程的陪行步骤 */
function stateAt(at: string, edit: (s: DemoState) => void = () => {}): DemoState {
  const s = demoQaState(ds, at);
  edit(s);
  return s;
}

const departState = () => stateAt(DEPART_AT, (s) => (legOf(s, 'outbound').current = 2));
const arriveState = () => stateAt(ARRIVE_AT, (s) => (legOf(s, 'outbound').current = 5));

function presetsAt(s: DemoState, at: string) {
  const info = helpSceneOf(s, at);
  return { info, ids: pickHelpPresets(s, ds, info).map((p) => p.id) };
}

describe('按场景挑 4 个常用求助按钮', () => {
  it('乘车日：出发时找检票口，到站后找出口和接站的人', () => {
    const depart = presetsAt(departState(), DEPART_AT);
    expect(depart.info).toMatchObject({ scene: 'rail', phase: 'depart' });
    expect(depart.ids).toEqual(['rail-gate', 'any-toilet', 'any-lost', 'any-call']);

    const arrive = presetsAt(arriveState(), ARRIVE_AT);
    expect(arrive.info).toMatchObject({ scene: 'rail', phase: 'arrive' });
    expect(arrive.ids).toEqual(['rail-exit', 'rail-pickup', 'any-toilet', 'any-lost']);

    // 和接站人会合后（本段走完）改为酒店场景
    const met = stateAt(ARRIVE_AT, (s) => {
      const leg = legOf(s, 'outbound');
      leg.current = leg.steps.length;
      leg.metAt = ARRIVE_AT;
    });
    expect(presetsAt(met, ARRIVE_AT).ids).toEqual(['hotel-room', 'hotel-breakfast', 'hotel-taxi', 'any-toilet']);
  });

  it('游玩日：出门后在景点，出门前和午休后在酒店', () => {
    const out = presetsAt(stateAt(TOUR_OUT_AT), TOUR_OUT_AT);
    expect(out.info.scene).toBe('attraction');
    expect(out.info.attraction?.attractionId).toBe('bj-palace-museum');
    expect(out.ids).toEqual(['attraction-rest', 'attraction-cart', 'attraction-exit', 'any-toilet']);

    const home = presetsAt(stateAt(TOUR_HOTEL_AT), TOUR_HOTEL_AT);
    expect(home.info.scene).toBe('hotel');
    expect(home.ids).toEqual(['hotel-room', 'hotel-breakfast', 'hotel-taxi', 'any-toilet']);

    const nap = '2026-10-29T14:00:00+08:00';
    expect(presetsAt(stateAt(nap), nap).info.scene).toBe('hotel');
  });

  it('返程飞机：出发时找登机口；到达广州没有接站人，不显示找接机的人', () => {
    const depart = presetsAt(stateAt(RETURN_DEPART_AT, (s) => (legOf(s, 'return').current = 2)), RETURN_DEPART_AT);
    expect(depart.info).toMatchObject({ scene: 'airport', phase: 'depart' });
    expect(depart.ids).toEqual(['airport-gate', 'any-toilet', 'any-lost', 'any-call']);

    const arrive = presetsAt(stateAt(RETURN_ARRIVE_AT, (s) => (legOf(s, 'return').current = 4)), RETURN_ARRIVE_AT);
    expect(arrive.info).toMatchObject({ scene: 'airport', phase: 'arrive' });
    expect(arrive.ids).toEqual(['airport-baggage', 'any-toilet', 'any-lost', 'any-call']);
  });

  it('按钮文字转成粤语，并带普通话原文；其他方言用普通话', () => {
    const presets = pickHelpPresets(arriveState(), ds, { scene: 'rail', phase: 'arrive' });
    expect(helpButtonsOf(presets, 'yue')).toEqual([
      { id: 'rail-exit', label: '揾出口', labelMandarin: '找出口' },
      { id: 'rail-pickup', label: '揾接站嘅人', labelMandarin: '找接站的人' },
      { id: 'any-toilet', label: '揾洗手间', labelMandarin: '找卫生间' },
      { id: 'any-lost', label: '我荡失路', labelMandarin: '我迷路了' },
    ]);
    expect(helpLabelOf('帮我们叫车', 'yue')).toBe('帮我哋叫车');
    expect(helpLabelOf('房卡打不开', 'yue')).toBe('房卡打唔开');
    expect(helpLabelOf('找检票口', 'cmn')).toBe('找检票口');
  });
});

describe('常用求助的求助卡（套用模板，不调用模型）', () => {
  const textOf = (s: DemoState, at: string, id: string) => {
    const preset = ds.getHelpPreset(id)!;
    return presetHelpText(preset, helpVarsOf(s, at, helpSceneOf(s, at), preset));
  };

  it('用订单和行程卡填占位符：车次和开车时间、接站人和接站点、景点和酒店', () => {
    expect(textOf(departState(), DEPART_AT, 'rail-gate')).toBe(
      '您好，我们只会讲粤语，听不太懂普通话。我们坐 G66 次列车，10:00 开车，请问在哪个检票口检票？谢谢！',
    );
    const pickup = textOf(arriveState(), ARRIVE_AT, 'rail-pickup');
    expect(pickup).toBe('您好，我们只会讲粤语，听不太懂普通话。接我们的张师傅在北广场地下停车场 B2 层网约车上车区等我们，请问怎么走过去？谢谢！');
    expect(helpNeedOf(pickup)).toBe('接我们的张师傅在北广场地下停车场 B2 层网约车上车区等我们，请问怎么走过去？');

    const exit = textOf(stateAt(TOUR_OUT_AT), TOUR_OUT_AT, 'attraction-exit');
    expect(exit).toMatch(/^您好，我们只会讲粤语，听不太懂普通话。我们要从故宫[^，]*回北京新侨诺富特饭店，请问最近的出口和打车的地方在哪里？谢谢！$/);
    // 另一种交通方式的预设用该方式的那段：返程航班
    expect(textOf(departState(), DEPART_AT, 'airport-gate')).toContain('我们坐 CZ3106 航班，13:30 起飞');
  });

  it('每个预设在各种方言、有无数据时都有礼貌开场、方言说明、需求和谢谢，没有留下占位符', () => {
    const full = helpVarsOf(arriveState(), ARRIVE_AT, helpSceneOf(arriveState(), ARRIVE_AT));
    for (const preset of ds.listHelpPresets()) {
      for (const name of ['粤语', '普通话', '潮汕话']) {
        for (const vars of [{ ...full, dialectName: name }, { dialectName: name }]) {
          const text = presetHelpText(preset, vars);
          expect(helpCardHasElements(text, name), `${preset.id} ${name}：${text}`).toBe(true);
          expect(text, preset.id).not.toMatch(/[{}]/);
          if (name === '普通话') expect(text).not.toContain('听不太懂普通话');
        }
      }
    }
  });

  it('没有数据的占位符：有通用说法的用通用说法，没有的去掉所在分句', () => {
    const t = '您好，我们只会讲{dialectName}。我们坐 {trainNo} 次列车，{departTime} 开车，请问在哪个检票口检票？谢谢！';
    expect(fillHelpTemplate(t, { dialectName: '粤语' })).toBe('您好，我们只会讲粤语。请问在哪个检票口检票？谢谢！');
    expect(fillHelpTemplate('我们住在{hotelName}，请问早餐在几楼吃？', {})).toBe('我们住在酒店，请问早餐在几楼吃？');
  });
});

describe('求助卡的四个要素', () => {
  it('缺少的要素补上；已有的不重复', () => {
    expect(ensureHelpCardElements('请问卫生间在哪里？', '粤语')).toBe('您好，我们只会讲粤语。请问卫生间在哪里？谢谢！');
    expect(ensureHelpCardElements('您好！谢谢！', '粤语')).toBe('您好，我们只会讲粤语。请您帮帮我们。谢谢！');
    const ok = '您好，我们只会讲粤语，听不太懂普通话。请问出口在哪里？谢谢！';
    expect(ensureHelpCardElements(ok, '粤语')).toBe(ok);
    expect(composeHelpCardText('普通话', '请问出口在哪里？')).toBe('您好，我们只会讲普通话。请问出口在哪里？谢谢！');
  });

  it('需求部分去掉开场、方言说明、听不懂普通话和谢谢', () => {
    expect(helpNeedOf('您好，我们只会讲粤语，是外地来的老人，现在找不到路了。请您帮帮我们。谢谢！')).toBe(
      '是外地来的老人，现在找不到路了。请您帮帮我们。',
    );
    expect(helpNeedOf('您好，我们只会讲粤语。谢谢！')).toBe('');
  });
});

describe('模型输出的解析和兜底', () => {
  const card = {
    cardMandarin: '您好，我们只会讲粤语，听不太懂普通话。请问接站专车在哪里上车？司机姓张。谢谢！',
    needMandarin: '请问接站专车在哪里上车？司机姓张。',
    needDialect: '你想问接站专车喺边度上车。',
  };

  it('求助卡 JSON：取出三个字段；卡片为空时用需求拼一张；纯文字当作卡片全文；坏掉的返回 undefined', () => {
    expect(parseHelpCardJson(`\`\`\`json\n${JSON.stringify(card)}\n\`\`\``)).toEqual(card);
    expect(interpretHelpCardOutput(JSON.stringify(card), '粤语')).toEqual({
      text: card.cardMandarin,
      need: card.needMandarin,
      needDialect: card.needDialect,
      parsed: true,
    });
    expect(interpretHelpCardOutput(JSON.stringify({ ...card, cardMandarin: '' }), '粤语')?.text).toBe(card.cardMandarin);
    expect(interpretHelpCardOutput('请问出租车在哪里坐？', '粤语')).toEqual({
      text: '您好，我们只会讲粤语。请问出租车在哪里坐？谢谢！',
      need: '请问出租车在哪里坐？',
      needDialect: '',
      parsed: false,
    });
    for (const bad of ['', '{"cardMandarin":"您好', '{"cardMandarin":"","needMandarin":""}']) {
      expect(interpretHelpCardOutput(bad, '粤语'), bad).toBeUndefined();
    }
  });

  it('通用模板把长辈的原话写进去', () => {
    const text = fallbackHelpCardText('粤语', '专车喺边度上车啊？');
    expect(text).toBe('您好，我们只会讲粤语，听不太懂普通话。我们想问：专车喺边度上车啊。请您帮帮我们。谢谢！');
    expect(helpCardHasElements(text, '粤语')).toBe(true);
  });

  it('翻译 JSON：mandarin 为空时用原话；纯文字当作方言；空的和坏掉的返回 undefined', () => {
    expect(interpretHelpReplyOutput('{"dialect":"转右就到。","mandarin":"右转就到。"}', '右转就到')).toEqual({
      dialect: '转右就到。',
      mandarin: '右转就到。',
    });
    expect(interpretHelpReplyOutput('{"dialect":"转右就到。","mandarin":""}', '右转就到')).toEqual({ dialect: '转右就到。', mandarin: '右转就到' });
    expect(interpretHelpReplyOutput('转右就到。', '右转就到')).toEqual({ dialect: '转右就到。', mandarin: '右转就到' });
    for (const bad of ['', '{"dialect":""}', '{"dialect":"转']) expect(interpretHelpReplyOutput(bad, '右转就到'), bad).toBeUndefined();
  });
});

describe('交给模型的当前情况', () => {
  it('到站时：场景、车次、接站人和接站点、酒店；翻译时附上求助卡', () => {
    const s = arriveState();
    const info = helpSceneOf(s, ARRIVE_AT);
    const dev = buildHelpCardDeveloper(s, ARRIVE_AT, info);
    expect(dev).toContain('只输出 JSON');
    expect(dev).toContain('【当前情况】');
    expect(dev).toContain('所在场景：坐 G66 次列车刚到北京西站');
    expect(dev).toContain('张师傅');
    expect(dev).toContain('京A·F3K29');
    expect(dev).toContain('北京新侨诺富特饭店');

    const reply = buildHelpReplyDeveloper(s, ARRIVE_AT, info, { text: '您好，我们只会讲粤语。请问出口在哪里？谢谢！' });
    expect(reply).toContain('求助卡上写的是：您好，我们只会讲粤语。请问出口在哪里？谢谢！');
    expect(reply).toContain('广州话');
  });
});
