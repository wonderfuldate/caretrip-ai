import { describe, expect, it } from 'vitest';
import { assembleDemoPlan, loadRealDataset } from '../../../../server/orders/test-plan';
import { SUB_ORDER_CATEGORIES } from '../../../../shared/order';
import type { Elder, Plan, ProfileItem } from '../../../../shared/types';
import {
  budgetStatus,
  careSubjectOf,
  diffPlans,
  elapsedSec,
  groupLineItems,
  groupProfile,
  highlightSegments,
  lastErrorIndex,
  legSchedule,
  localTransportText,
  profileStatusOf,
  progressSteps,
  questionLabel,
  quickPhrases,
  slotTimeText,
  stableKey,
  totalDeltaText,
  tripLengthText,
  turnRealStartMs,
} from './logic';

const ELDERS: Elder[] = [
  { id: 'mom', title: '妈妈', name: '陈秀英', phone: '13800000101', dialect: 'yue', isPrimary: true },
  { id: 'dad', title: '爸爸', name: '林国强', phone: '13800000102', dialect: 'yue', isPrimary: false },
];

/** 演示主线的方案：G66 一等座去程、CZ3106 返程、新侨诺富特 4 晚、4 个景点，合计 9031 元 */
const demoPlan = (): Plan => assembleDemoPlan(loadRealDataset());

describe('progressSteps', () => {
  it('去重后最后一条是正在做的，之前的都已做完', () => {
    expect(progressSteps(['正在查高铁', '正在查航班', '正在查高铁', ' ', '正在挑选适老酒店'])).toEqual([
      { text: '正在查高铁', state: 'done' },
      { text: '正在查航班', state: 'done' },
      { text: '正在挑选适老酒店', state: 'active' },
    ]);
    expect(progressSteps([])).toEqual([]);
  });
});

describe('turnRealStartMs、elapsedSec', () => {
  const started = '2026-10-26T20:00:00+08:00';
  const startedMs = Date.parse(started);

  it('按演示时间差 ÷ 倍速换算本轮开始的真实时间', () => {
    expect(turnRealStartMs(started, startedMs + 12_000, 1, 1_000_000)).toBe(1_000_000 - 12_000);
    // 60 倍速：演示时间过了 10 分钟，真实时间只过了 10 秒
    expect(turnRealStartMs(started, startedMs + 600_000, 60, 1_000_000)).toBe(1_000_000 - 10_000);
  });

  it('时钟被跳转过（差值为负或太大）、格式不对时从现在开始计时', () => {
    expect(turnRealStartMs(started, startedMs - 5_000, 1, 1_000_000)).toBe(1_000_000);
    expect(turnRealStartMs(started, startedMs + 3 * 3600_000, 1, 1_000_000)).toBe(1_000_000);
    expect(turnRealStartMs('不是时间', startedMs, 1, 1_000_000)).toBe(1_000_000);
    expect(turnRealStartMs(started, startedMs, 0, 1_000_000)).toBe(1_000_000);
  });

  it('已等待的整秒数不小于 0', () => {
    expect(elapsedSec(1000, 13_999)).toBe(12);
    expect(elapsedSec(5000, 1000)).toBe(0);
  });
});

describe('highlightSegments', () => {
  it('标出合计、超出预算和预算内的句子，拼起来等于原文', () => {
    const text = '酒店换成了离地铁近的。\n现在合计 9031 元，比预算 8000 元多 1031 元。';
    const segs = highlightSegments(text);
    expect(segs.map((s) => s.text).join('')).toBe(text);
    expect(segs.filter((s) => s.mark)).toEqual([
      { text: '现在合计 9031 元', mark: 'total' },
      { text: '比预算 8000 元多 1031 元', mark: 'over' },
    ]);
  });

  it('预算内和“超出 … 元”也会标出；没有金额句子时原样一段', () => {
    expect(highlightSegments('现在合计 7650.5 元，在 8000 元预算内。').filter((s) => s.mark)).toEqual([
      { text: '现在合计 7650.5 元', mark: 'total' },
      { text: '在 8000 元预算内', mark: 'within' },
    ]);
    expect(highlightSegments('这样会超出预算 300 元').at(-1)).toEqual({ text: '超出预算 300 元', mark: 'over' });
    expect(highlightSegments('好的，第三天改成休息。')).toEqual([{ text: '好的，第三天改成休息。' }]);
    expect(highlightSegments('')).toEqual([]);
  });
});

describe('quickPhrases', () => {
  it('按顺序去重，去掉子女已经说过的，最多 3 条', () => {
    const chat = [
      { role: 'child' as const, text: '爸爸一直想看天安门升国旗' },
      { role: 'assistant' as const, text: '酒店便宜一点' },
    ];
    const lines = ['爸爸一直想看天安门升国旗', '好，那就改看傍晚的降旗', '酒店便宜一点', '酒店便宜一点', '可以，就按这个方案订'];
    expect(quickPhrases(lines, chat)).toEqual(['好，那就改看傍晚的降旗', '酒店便宜一点', '可以，就按这个方案订']);
    expect(quickPhrases(lines, chat, 1)).toEqual(['好，那就改看傍晚的降旗']);
    expect(quickPhrases(['酒店便宜一点'], [{ role: 'child', text: ' 酒店便宜一点 ' }])).toEqual([]);
  });
});

describe('lastErrorIndex', () => {
  it('返回最后一条出错提示的位置，没有时为 -1', () => {
    expect(lastErrorIndex([{ error: true }, {}, { error: true }, {}])).toBe(2);
    expect(lastErrorIndex([{}, {}])).toBe(-1);
  });
});

describe('追问的抬头', () => {
  it('指明长辈时用其称呼，否则用合称', () => {
    expect(questionLabel({ elderId: 'mom', dimension: 'mobility' }, ELDERS)).toBe('妈妈 · 行动能力');
    expect(questionLabel({ dimension: 'routine' }, ELDERS)).toBe('爸妈 · 作息');
    expect(careSubjectOf('nobody', ELDERS.slice(0, 1))).toBe('妈妈');
  });
});

describe('groupProfile', () => {
  const item = (id: string, elderId: string, dimension: ProfileItem['dimension'], source: ProfileItem['source'] = 'answer'): ProfileItem => ({
    id,
    elderId,
    dimension,
    text: id,
    source,
  });

  it('按出行长辈分组（没有条目的也列出），再按关怀维度的顺序分组，其他长辈的条目放最后', () => {
    const profile = [
      item('p1', 'mom', 'language', 'form'),
      item('p2', 'dad', 'health'),
      item('p3', 'mom', 'mobility'),
      item('p4', 'mom', 'language', 'inferred'),
      item('p5', 'ghost', 'diet'),
    ];
    const groups = groupProfile(profile, ELDERS);
    expect(groups.map((g) => [g.title, g.count])).toEqual([
      ['妈妈', 3],
      ['爸爸', 1],
      ['其他', 1],
    ]);
    expect(groups[0]!.groups.map((g) => [g.name, g.items.map((i) => i.id)])).toEqual([
      ['行动能力', ['p3']],
      ['语言与读写', ['p1', 'p4']],
    ]);
    expect(groupProfile([], ELDERS).map((g) => [g.title, g.groups.length])).toEqual([
      ['妈妈', 0],
      ['爸爸', 0],
    ]);
  });
});

describe('profileStatusOf', () => {
  const notice = { text: '已保存，AI 正在根据修改重新评估方案…', turnId: 't2' };
  const busy = (turnId: string) => ({ busy: true, turnId });

  it('这一轮进行中或快照还没到时显示提交时的提示', () => {
    expect(profileStatusOf(notice, false, { busy: false, turnId: 't1', error: '旧的错误' })).toMatchObject({ tone: 'info', text: notice.text });
    expect(profileStatusOf(notice, true, busy('t2'))).toMatchObject({ tone: 'info', text: notice.text });
  });

  it('这一轮出错时请子女回到对话重试；结束后说明已重新评估', () => {
    expect(profileStatusOf(notice, true, { busy: false, turnId: 't2', error: '无法连接中转站' })?.tone).toBe('error');
    expect(profileStatusOf(notice, true, undefined)?.tone).toBe('ok');
    // 结束后又接着开始了别的一轮
    expect(profileStatusOf(notice, true, busy('t3'))).toEqual({ tone: 'info', text: 'AI 正在规划，这一轮结束后才能修改。' });
  });

  it('没有提交过修改时只在规划中提示', () => {
    expect(profileStatusOf(undefined, false, busy('t1'))?.tone).toBe('info');
    expect(profileStatusOf(undefined, false, { busy: false, turnId: 't1', error: 'x' })).toBeUndefined();
    expect(profileStatusOf(undefined, false, undefined)).toBeUndefined();
  });
});

describe('budgetStatus', () => {
  it('超出预算时金额以方案的 overBudget 为准；预算内给出剩余；没填预算为 none', () => {
    expect(budgetStatus({ total: 9031, overBudget: 1031 }, 8000)).toEqual({ kind: 'over', budget: 8000, over: 1031 });
    expect(budgetStatus({ total: 7650.5 }, 8000)).toEqual({ kind: 'within', budget: 8000, left: 349.5 });
    expect(budgetStatus({ total: 8000 }, 8000)).toEqual({ kind: 'within', budget: 8000, left: 0 });
    expect(budgetStatus({ total: 8100 }, 8000)).toEqual({ kind: 'over', budget: 8000, over: 100 });
    expect(budgetStatus({ total: 9031 })).toEqual({ kind: 'none' });
  });
});

describe('演示方案的展示', () => {
  it('分项按品类分组，顺序同套餐确认页，各组小计之和等于合计', () => {
    const plan = demoPlan();
    const groups = groupLineItems(plan.lineItems);
    const order = groups.map((g) => SUB_ORDER_CATEGORIES.indexOf(g.category));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(groups.map((g) => g.name)).toEqual(['高铁票', '机票', '酒店', '景点门票', '代步设施', '车站和机场服务', '接站专车', 'AI 陪行服务']);
    expect(groups.reduce((n, g) => n + g.items.length, 0)).toBe(plan.lineItems.length);
    expect(Math.round(groups.reduce((s, g) => s + g.subtotal, 0) * 100) / 100).toBe(plan.total);
    expect(budgetStatus(plan, 8000)).toEqual({ kind: 'over', budget: 8000, over: 1031 });
  });

  it('大交通的时间、历时和天数', () => {
    const plan = demoPlan();
    const out = plan.legs.find((l) => l.direction === 'outbound')!;
    expect(legSchedule(out)).toMatchObject({
      date: '10月28日 周三',
      depart: '10:00',
      arrive: '18:00',
      dayOffset: 0,
      duration: '8小时',
      from: '广州南站',
      to: '北京西站',
    });
    expect(tripLengthText(plan)).toBe('5 天 4 晚');
  });

  it('时间段和当地交通的文字', () => {
    expect(slotTimeText({ start: '09:00', end: '11:30' })).toBe('09:00–11:30');
    expect(slotTimeText({ start: '12:00' })).toBe('12:00');
    expect(localTransportText({ mode: '打车', minutes: 20, cost: 35 })).toBe('打车 · 约 20 分钟 · 约 35 元');
    expect(localTransportText({ mode: '步行', minutes: 8, cost: 0 })).toBe('步行 · 约 8 分钟 · 免费');
  });
});

describe('diffPlans', () => {
  it('标出有变化的部分、日期和合计的变化', () => {
    const prev = demoPlan();
    const next = structuredClone(prev);
    next.hotel = { ...next.hotel!, name: '北京某快捷酒店', pricePerNight: next.hotel!.pricePerNight - 200 };
    next.days[1] = { ...next.days[1]!, title: '休息日', slots: [] };
    next.total = prev.total - 800;
    const change = diffPlans(prev, next)!;
    expect(change.sections).toEqual(['hotel', 'days']);
    expect(change.days).toEqual([next.days[1]!.date]);
    expect(change.totalDelta).toBe(-800);
    expect(totalDeltaText(change.totalDelta)).toBe('比上一版少 800 元');
  });

  it('内容相同（键顺序不同）或任一版没有时为 undefined', () => {
    const prev = demoPlan();
    const same = Object.fromEntries(Object.entries(structuredClone(prev)).reverse()) as unknown as Plan;
    expect(JSON.stringify(same)).not.toBe(JSON.stringify(prev));
    expect(stableKey(same)).toBe(stableKey(prev));
    expect(diffPlans(prev, same)).toBeUndefined();
    expect(diffPlans(undefined, prev)).toBeUndefined();
    expect(diffPlans(prev, undefined)).toBeUndefined();
  });

  it('去掉一天或换了返程也算变化', () => {
    const prev = demoPlan();
    const next = structuredClone(prev);
    next.days = next.days.slice(0, -1);
    next.legs = next.legs.map((l) => (l.direction === 'return' ? { ...l, seatClassName: '公务舱' } : l));
    const change = diffPlans(prev, next)!;
    expect(change.sections).toEqual(['return', 'days']);
    expect(change.days).toEqual([]);
    expect(totalDeltaText(0)).toBe('合计不变');
    // 金额文字同 formatYuan：有小数时保留两位
    expect(totalDeltaText(120.5)).toBe('比上一版多 120.50 元');
  });
});
