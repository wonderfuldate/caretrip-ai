import { describe, expect, it } from 'vitest';
import type { DayPlan, StepGuide } from '../../../shared/types';
import {
  attractionOptions,
  callRows,
  defaultLegIndex,
  eventsBlockedReason,
  formatDemoClock,
  formatMs,
  formatPresetTime,
  isPresetPast,
  isToggleShortcut,
  isTypingElement,
  legLabel,
  legProgressText,
  modelOptions,
  nextStepOf,
  parseDelayMinutes,
  photoBlockedReason,
  photoResultToast,
  presetsKey,
  resolveLegIndex,
  speedLabel,
  stepButtons,
  summarizeError,
  type CallEntry,
  type FeatureModel,
  type KeyLike,
} from './logic';

const STEP_TITLES = ['出门', '进站', '候车', '上车', '下车', '出站'];
const steps: StepGuide[] = STEP_TITLES.map((title, i) => ({ key: `s${i}`, title, mandarin: title, dialect: title }));
const leg = (current: number) => ({ current, steps });

describe('时钟格式', () => {
  it('完整写法带星期和秒，其他偏移统一成北京时间', () => {
    expect(formatDemoClock('2026-10-26T20:00:15+08:00')).toBe('2026-10-26 周一 20:00:15');
    expect(formatDemoClock('2026-10-26T12:00:00Z')).toBe('2026-10-26 周一 20:00:00');
  });

  it('预设时间点为 月-日 星期 时:分', () => {
    expect(formatPresetTime('2026-10-27T19:00:00+08:00')).toBe('10-27 周二 19:00');
  });

  it('不合法的时间原样返回', () => {
    expect(formatDemoClock('bad')).toBe('bad');
    expect(formatPresetTime('')).toBe('');
  });

  it('早于当前 1 分钟以上的预设时间点算已过', () => {
    const now = '2026-10-27T19:00:00+08:00';
    expect(isPresetPast('2026-10-27T18:58:00+08:00', now)).toBe(true);
    expect(isPresetPast('2026-10-27T18:59:30+08:00', now)).toBe(false);
    expect(isPresetPast('2026-10-28T07:00:00+08:00', now)).toBe(false);
  });

  it('倍速写法', () => {
    expect(speedLabel(0)).toBe('已暂停');
    expect(speedLabel(1)).toBe('1×');
    expect(speedLabel(600)).toBe('600×');
    expect(speedLabel(1.5)).toBe('1.5×');
    expect(speedLabel(undefined)).toBe('—');
  });

  it('没有行程卡时预设时间点的依赖键固定，生成行程卡后变化', () => {
    expect(presetsKey(undefined)).toBe('none');
    expect(presetsKey({})).toBe('none');
    const withCard = presetsKey({ tripCard: { orderId: 'TC1', reminders: [] } as never });
    expect(withCard).not.toBe('none');
    expect(presetsKey({ tripCard: { orderId: 'TC2', reminders: [] } as never })).not.toBe(withCard);
  });
});

describe('事件按钮', () => {
  it('没有快照或行程卡时给出原因', () => {
    expect(eventsBlockedReason(undefined)).toBeTruthy();
    expect(eventsBlockedReason({})).toContain('支付后可用');
    expect(eventsBlockedReason({ tripCard: { legs: [leg(0)] } as never })).toBeUndefined();
  });

  it('默认段为第一段还没走完的，都走完取最后一段', () => {
    expect(defaultLegIndex([])).toBe(-1);
    expect(defaultLegIndex([leg(6), leg(2)])).toBe(1);
    expect(defaultLegIndex([leg(6), leg(6)])).toBe(1);
    expect(resolveLegIndex([leg(0), leg(0)], 1)).toBe(1);
    expect(resolveLegIndex([leg(6), leg(0)], 5)).toBe(1);
    expect(resolveLegIndex([leg(6), leg(0)], null)).toBe(1);
  });

  it('步骤按钮：已走过、当前、未到，最后是本段完成', () => {
    const buttons = stepButtons(leg(2));
    expect(buttons).toHaveLength(7);
    expect(buttons.map((b) => b.status)).toEqual(['done', 'done', 'current', 'todo', 'todo', 'todo', 'todo']);
    expect(buttons[0]).toEqual({ step: 0, label: '1 出门', status: 'done' });
    expect(buttons[6]).toEqual({ step: 6, label: '本段完成', status: 'todo' });
    expect(stepButtons(leg(6))[6]!.status).toBe('current');
  });

  it('下一步为当前步骤 + 1，本段完成后没有下一步', () => {
    expect(nextStepOf(leg(0))).toBe(1);
    expect(nextStepOf(leg(5))).toBe(6);
    expect(nextStepOf(leg(6))).toBeUndefined();
  });

  it('行程段名称和进度', () => {
    const l = { direction: 'outbound' as const, productId: 'G66', fromName: '广州南站', toName: '北京西站' };
    expect(legLabel(l)).toBe('去程 G66 广州南站→北京西站');
    expect(legLabel({ ...l, direction: 'return' })).toBe('返程 G66 广州南站→北京西站');
    expect(legProgressText(leg(1))).toBe('第 2/6 步「进站」');
    expect(legProgressText(leg(6))).toBe('本段已完成');
  });

  it('景点下拉按日期列出，同一景点只列一次', () => {
    const days: DayPlan[] = [
      {
        date: '2026-10-28',
        title: '故宫',
        slots: [
          { start: '09:00', kind: 'attraction', attractionId: 'gugong', attractionName: '故宫博物院', text: '游览故宫' },
          { start: '12:00', kind: 'meal', text: '午饭' },
        ],
      },
      {
        date: '2026-10-29',
        title: '长城',
        slots: [
          { start: '09:00', kind: 'attraction', attractionId: 'badaling', text: '八达岭长城' },
          { start: '15:00', kind: 'attraction', attractionId: 'gugong', text: '故宫再访' },
        ],
      },
    ];
    expect(attractionOptions({ days })).toEqual([
      { id: 'gugong', label: '10-28 故宫博物院' },
      { id: 'badaling', label: '10-29 八达岭长城' },
    ]);
    expect(attractionOptions(undefined)).toEqual([]);
  });

  it('晚点分钟数为 1～1440 的整数', () => {
    expect(parseDelayMinutes('20')).toEqual({ ok: true, minutes: 20 });
    expect(parseDelayMinutes(' 90 ')).toEqual({ ok: true, minutes: 90 });
    expect(parseDelayMinutes('1440')).toEqual({ ok: true, minutes: 1440 });
    for (const bad of ['', '0', '-5', '2.5', 'abc', '1441']) {
      expect(parseDelayMinutes(bad).ok).toBe(false);
    }
  });
});

describe('模型选项', () => {
  const text = (model: string, extra: Partial<FeatureModel> = {}): FeatureModel => ({
    feature: 'planner',
    kind: 'text',
    model,
    source: 'config',
    ...extra,
  });

  it('文本功能列出可用模型，当前模型不在列表中时放在最前并标明', () => {
    expect(modelOptions(text('a'), ['a', 'b']).map((o) => o.value)).toEqual(['a', 'b']);
    const opts = modelOptions(text('x', { available: false }), ['a', 'b']);
    expect(opts.map((o) => o.value)).toEqual(['x', 'a', 'b']);
    expect(opts[0]!.unavailable).toBe(true);
    expect(opts[0]!.label).toContain('不在可用列表');
  });

  it('模型列表获取失败时只有当前模型', () => {
    expect(modelOptions(text('a'), null)).toEqual([{ value: 'a', label: 'a' }]);
  });

  it('语音识别和合成列出提供方', () => {
    const asr = modelOptions({ feature: 'asr', kind: 'asr', provider: 'sensevoice', source: 'config' }, ['a']);
    expect(asr.map((o) => o.value)).toEqual(['sensevoice', 'browser', 'custom-http']);
    const tts = modelOptions({ feature: 'tts', kind: 'tts', provider: 'edge', source: 'default' }, null);
    expect(tts.map((o) => o.value)).toEqual(['edge', 'browser', 'custom-http']);
  });
});

describe('调用记录', () => {
  it('耗时写法', () => {
    expect(formatMs(850)).toBe('850ms');
    expect(formatMs(5230)).toBe('5.2s');
    expect(formatMs(-1)).toBe('—');
  });

  it('错误摘要压成一行并截断', () => {
    expect(summarizeError(undefined)).toBeUndefined();
    expect(summarizeError('  a\n  b ')).toBe('a b');
    const long = summarizeError('x'.repeat(100), 10)!;
    expect(long).toHaveLength(10);
    expect(long.endsWith('…')).toBe(true);
  });

  it('模型和语音记录转成展示行，最多 limit 条', () => {
    const calls: CallEntry[] = [
      { id: 'speech-1', kind: 'speech', at: '2026-10-26T12:00:05.000Z', feature: 'tts', provider: 'edge', model: 'zh-HK-HiuGaaiNeural', ms: 320, ok: true },
      { id: 'm-1', kind: 'model', at: '2026-10-26T12:00:00.000Z', feature: 'planner', model: 'gpt-6.1-sol', api: 'responses', ms: 5200, ok: false, error: '请求超时\n（60 秒）', fallback: true },
      { id: 'm-0', kind: 'model', at: '2026-10-26T11:59:00.000Z', feature: 'dialect', model: 'gpt-6.1-sol', ms: 100, ok: true },
    ];
    const rows = callRows(calls, 2);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      id: 'speech-1',
      kindLabel: '语音',
      time: '20:00:05',
      featureLabel: '语音合成',
      model: 'edge · zh-HK-HiuGaaiNeural',
      ms: '320ms',
      ok: true,
    });
    expect(rows[1]).toMatchObject({
      kindLabel: '模型',
      featureLabel: '行程规划',
      model: 'gpt-6.1-sol（改非流式）',
      ms: '5.2s',
      ok: false,
      error: '请求超时 （60 秒）',
      errorFull: '请求超时\n（60 秒）',
    });
  });
});

describe('快捷键', () => {
  const key = (k: Partial<KeyLike>): KeyLike => ({ key: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...k });

  it('` 在不输入文字时切换，Ctrl+Shift+D 任何时候都切换', () => {
    expect(isToggleShortcut(key({ key: '`', code: 'Backquote' }), false)).toBe(true);
    expect(isToggleShortcut(key({ key: '`', code: 'Backquote' }), true)).toBe(false);
    expect(isToggleShortcut(key({ key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true }), true)).toBe(true);
    expect(isToggleShortcut(key({ key: 'd', code: 'KeyD', ctrlKey: true }), false)).toBe(false);
    expect(isToggleShortcut(key({ key: '~', code: 'Backquote', shiftKey: true }), false)).toBe(false);
    expect(isToggleShortcut(key({ key: '`', isComposing: true }), false)).toBe(false);
  });

  it('输入框、下拉框和可编辑区域算正在输入', () => {
    expect(isTypingElement({ tagName: 'INPUT' })).toBe(true);
    expect(isTypingElement({ tagName: 'textarea' })).toBe(true);
    expect(isTypingElement({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTypingElement({ tagName: 'BUTTON' })).toBe(false);
    expect(isTypingElement(null)).toBe(false);
  });
});

describe('拍照问路（预置照片）', () => {
  it('没有快照或行程卡时不可用', () => {
    expect(photoBlockedReason(undefined)).toBeTruthy();
    expect(photoBlockedReason({})).toContain('支付后可用');
    expect(photoBlockedReason({ tripCard: {} as never })).toBeUndefined();
  });

  it('提示条：认出的牌子、方向和耗时；看不清楚时用提示色', () => {
    expect(photoResultToast({ matched: true, signText: '北2出站口', mandarin: '往前走。', ms: 5300 })).toEqual({
      text: '拍照问路：认出“北2出站口”，往前走。（5.3 秒）',
      kind: 'ok',
    });
    expect(photoResultToast({ matched: false, mandarin: '看不清楚', ms: 1200 })).toEqual({
      text: '拍照问路：看不清楚，已引导长辈用求助卡（1.2 秒）',
      kind: 'info',
    });
  });
});
