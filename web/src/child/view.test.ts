import { describe, expect, it } from 'vitest';
import type { DemoState, Plan, TripCard, TripRequest } from '../../../shared/types';
import {
  activeTabOf,
  backOf,
  canShow,
  childViewOf,
  navigate,
  parseLocal,
  stageOf,
  tabsOf,
  titleOf,
  type ChildLocal,
  type ChildStage,
} from './view';

const REQUEST: TripRequest = {
  childTitle: '女儿',
  packageType: 'gift',
  elders: [{ id: 'mom', title: '妈妈', name: '陈秀英', phone: '13800000101', dialect: 'yue', isPrimary: true }],
  origin: '广州',
  destination: '北京',
  aiRecommend: false,
  departDate: '2026-10-28',
  returnDate: '2026-11-01',
  pickup: { type: 'car' },
  emergencyContact: { name: '林晓', phone: '13800000103' },
};

function baseState(): DemoState {
  return {
    version: 1,
    clock: { baseDemo: '2026-10-26T20:00:00+08:00', baseReal: 0, speed: 1 },
    chat: [],
    profile: [],
    careAsked: { answered: [], skipped: [] },
    pendingQuestions: [],
    timeline: [],
    notifications: [],
    pickupMessages: [],
    modelOverrides: {},
  };
}

/** 各阶段的状态：empty 没有出行信息；planning 有出行信息（withPlan 时有方案）；ordered 已支付；delivered 已送出 */
function stateAt(stage: ChildStage, opts: { withPlan?: boolean; busy?: boolean } = {}): DemoState {
  const s = baseState();
  if (stage === 'empty') return s;
  s.request = REQUEST;
  if (opts.withPlan || stage !== 'planning') s.plan = { total: 7999 } as unknown as Plan;
  if (opts.busy) s.planning = { busy: true, kind: 'chat', turnId: 't1', progress: [], startedAt: '2026-10-26T20:00:00+08:00' };
  if (stage === 'planning') return s;
  s.order = { id: 'TC202610260001', status: 'paid', paidAt: '2026-10-26T20:10:00+08:00', total: 7999, packageType: 'gift', packageName: '孝心旅行', subOrders: [] };
  if (stage === 'ordered') return s;
  s.tripCard = { delivered: true, opened: false } as unknown as TripCard;
  return s;
}

describe('stageOf', () => {
  it('按出行信息、订单和行程卡是否送出判断阶段', () => {
    expect(stageOf(undefined)).toBeUndefined();
    expect(stageOf(stateAt('empty'))).toBe('empty');
    expect(stageOf(stateAt('planning'))).toBe('planning');
    expect(stageOf(stateAt('ordered'))).toBe('ordered');
    expect(stageOf(stateAt('delivered'))).toBe('delivered');
    // 有订单、行程卡还没送出
    const s = stateAt('ordered');
    s.tripCard = { delivered: false } as unknown as TripCard;
    expect(stageOf(s)).toBe('ordered');
  });
});

describe('childViewOf', () => {
  it('还没拿到快照时为 loading', () => {
    expect(childViewOf(undefined, { want: 'form', basis: 'empty', packageType: 'gift' })).toBe('loading');
  });

  it('没有本地视图时显示各阶段的默认页面', () => {
    expect(childViewOf(stateAt('empty'))).toBe('package');
    expect(childViewOf(stateAt('planning'))).toBe('plan');
    expect(childViewOf(stateAt('ordered'))).toBe('confirm');
    expect(childViewOf(stateAt('delivered'))).toBe('care');
  });

  it('没有出行信息时：选了套餐才能进填写页，不能去规划页', () => {
    const s = stateAt('empty');
    expect(childViewOf(s, { want: 'form', basis: 'empty', packageType: 'visit' })).toBe('form');
    expect(childViewOf(s, { want: 'form', basis: 'empty' })).toBe('package');
    expect(childViewOf(s, { want: 'plan', basis: 'empty' })).toBe('package');
    expect(childViewOf(s, { want: 'care', basis: 'empty' })).toBe('care');
    expect(childViewOf(s, { want: 'trip', basis: 'empty' })).toBe('trip');
  });

  it('提交成功后（阶段从 empty 变为 planning）自动进入对话规划页', () => {
    const local: ChildLocal = { want: 'form', basis: 'empty', packageType: 'gift' };
    expect(childViewOf(stateAt('empty'), local)).toBe('form');
    expect(childViewOf(stateAt('planning'), local)).toBe('plan');
  });

  it('规划阶段：确认页需要已有方案且不在规划中；可以回填写页修改信息', () => {
    const want: ChildLocal = { want: 'confirm', basis: 'planning' };
    expect(childViewOf(stateAt('planning'), want)).toBe('plan');
    expect(childViewOf(stateAt('planning', { withPlan: true }), want)).toBe('confirm');
    expect(childViewOf(stateAt('planning', { withPlan: true, busy: true }), want)).toBe('plan');
    // 修改出行信息：没选新套餐时用出行信息里的
    expect(childViewOf(stateAt('planning'), { want: 'form', basis: 'planning' })).toBe('form');
    expect(childViewOf(stateAt('planning'), { want: 'package', basis: 'planning' })).toBe('package');
    expect(childViewOf(stateAt('planning'), { want: 'care', basis: 'planning' })).toBe('care');
  });

  it('支付后进入送出页，送出后自动切到看护面板；Tab 可以在两者之间切换', () => {
    const confirming: ChildLocal = { want: 'confirm', basis: 'planning' };
    expect(childViewOf(stateAt('ordered'), confirming)).toBe('confirm');
    expect(childViewOf(stateAt('ordered'), { want: 'care', basis: 'ordered' })).toBe('care');
    // 在送出页点了送给爸妈：阶段变为 delivered，切到看护面板
    expect(childViewOf(stateAt('delivered'), { want: 'confirm', basis: 'ordered' })).toBe('care');
    // 送出后点“行程”Tab
    expect(childViewOf(stateAt('delivered'), { want: 'confirm', basis: 'delivered' })).toBe('confirm');
    // 下单后不能再回填写页
    expect(childViewOf(stateAt('delivered'), { want: 'form', basis: 'delivered', packageType: 'gift' })).toBe('care');
  });

  it('一键重置（回到 empty）后回到套餐页', () => {
    expect(childViewOf(stateAt('empty'), { want: 'care', basis: 'delivered', packageType: 'gift' })).toBe('package');
    expect(childViewOf(stateAt('empty'), { want: 'form', basis: 'planning', packageType: 'gift' })).toBe('package');
  });

  it.each(['ordered', 'delivered'] as const)('已有订单的 %s 阶段可逛套餐和查看行程，但不能重新填写或规划', (stage) => {
    const state = stateAt(stage);
    const snapshot = structuredClone(state);
    const shop = navigate(state, {}, 'package');
    expect(childViewOf(state, shop)).toBe('package');
    expect(childViewOf(state, navigate(state, shop, 'trip'))).toBe('trip');
    expect(canShow('form', state, { packageType: 'visit' })).toBe(false);
    expect(canShow('plan', state)).toBe(false);
    expect(state).toEqual(snapshot);
  });
});

describe('navigate', () => {
  it('记下当前阶段，套餐选择不给时保留原来的', () => {
    const l1 = navigate(stateAt('empty'), {}, 'form', { packageType: 'visit' });
    expect(l1).toEqual({ want: 'form', basis: 'empty', packageType: 'visit' });
    const l2 = navigate(stateAt('empty'), l1, 'package');
    expect(l2).toEqual({ want: 'package', basis: 'empty', packageType: 'visit' });
    expect(navigate(undefined, {}, 'plan')).toEqual({ want: 'plan' });
  });

  it('导航结果交给 childViewOf 时显示目标页面', () => {
    const s = stateAt('planning', { withPlan: true });
    expect(childViewOf(s, navigate(s, {}, 'confirm'))).toBe('confirm');
  });
});

describe('导航栏和 Tab', () => {
  it('返回按钮：填写页回套餐页，规划页回填写页，规划阶段的确认页回规划页，下单后没有返回', () => {
    expect(backOf('package', stateAt('empty'))).toBeUndefined();
    expect(backOf('form', stateAt('empty'), { packageType: 'gift' })).toBe('package');
    expect(backOf('plan', stateAt('planning'))).toBe('form');
    expect(backOf('confirm', stateAt('planning', { withPlan: true }))).toBe('plan');
    expect(backOf('confirm', stateAt('ordered'))).toBeUndefined();
    expect(backOf('care', stateAt('delivered'))).toBeUndefined();
  });

  it('所有阶段都有套餐、行程、看护三个可访问的固定入口', () => {
    expect(tabsOf(undefined)).toEqual([]);
    for (const stage of ['empty', 'planning', 'ordered', 'delivered'] as const) {
      const state = stateAt(stage);
      const tabs = tabsOf(state);
      expect(tabs.map((t) => t.view)).toEqual(['package', 'trip', 'care']);
      expect(tabs.map((t) => t.label)).toEqual(['套餐', '行程', '看护']);
      for (const tab of tabs) {
        expect(childViewOf(state, navigate(state, {}, tab.view))).toBe(tab.view);
      }
    }
  });

  it('填写页归属套餐；规划和确认归属行程，保证底栏选中状态一致', () => {
    expect(activeTabOf('loading')).toBeUndefined();
    expect(activeTabOf('package')).toBe('package');
    expect(activeTabOf('form')).toBe('package');
    for (const view of ['trip', 'plan', 'confirm'] as const) expect(activeTabOf(view)).toBe('trip');
    expect(activeTabOf('care')).toBe('care');
  });

  it('没有方案时不能绕过行程入口直接进入空白确认页', () => {
    expect(canShow('confirm', stateAt('empty'))).toBe(false);
    expect(canShow('confirm', stateAt('planning'))).toBe(false);
    expect(canShow('trip', stateAt('empty'))).toBe(true);
  });

  it('标题随页面和阶段变化', () => {
    expect(titleOf('package', stateAt('empty'))).toBe('孝行套餐');
    expect(titleOf('trip', stateAt('empty'))).toBe('我的行程');
    expect(titleOf('trip', stateAt('planning'))).toBe('AI 规划行程');
    expect(titleOf('trip', stateAt('delivered'))).toBe('订单详情');
    expect(titleOf('form', stateAt('empty'), { packageType: 'visit' })).toBe('探亲出行 · 填写信息');
    expect(titleOf('confirm', stateAt('planning', { withPlan: true }))).toBe('确认套餐');
    expect(titleOf('confirm', stateAt('ordered'))).toBe('送出行程卡');
    expect(titleOf('confirm', stateAt('delivered'))).toBe('订单详情');
  });

  it('canShow 与默认页面一致', () => {
    for (const stage of ['empty', 'planning', 'ordered', 'delivered'] as const) {
      const s = stateAt(stage);
      expect(canShow(childViewOf(s), s)).toBe(true);
    }
  });
});

describe('parseLocal', () => {
  it('解析保存的本地视图，不认识的内容丢弃', () => {
    const local: ChildLocal = { want: 'form', basis: 'empty', packageType: 'gift' };
    expect(parseLocal(JSON.stringify(local))).toEqual(local);
    expect(parseLocal(JSON.stringify({ want: 'nope', basis: 'x', packageType: 'tour' }))).toEqual({});
    expect(parseLocal('{bad json')).toEqual({});
    expect(parseLocal(null)).toEqual({});
    expect(parseLocal('42')).toEqual({});
    expect(parseLocal(JSON.stringify({ want: 'trip', basis: 'empty' }))).toEqual({ want: 'trip', basis: 'empty' });
  });
});
