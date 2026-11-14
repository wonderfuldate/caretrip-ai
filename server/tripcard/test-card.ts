// 测试和开发脚本用的演示行程卡输入：server/data 的真实数据、演示故事的出行信息和画像、
// orders/test-plan.ts 的演示方案，再加上爸爸每天早晚 8 点吃降压药的时间段（去程那天和每个游玩日）。
import { profileFromTripRequest } from '../../shared/trip-request';
import type { Plan, ProfileItem, TripRequest } from '../../shared/types';
import type { Dataset } from '../dataset';
import { assembleDemoPlan, demoDraft, demoRequestOf } from '../orders/test-plan';
import type { PlanDraft, SlotDraft } from '../planner/submit-plan';
import type { CompileTripCardInput } from './compile';

/** 演示时钟的起点（下单时） */
export const DEMO_PAID_AT = '2026-10-26T20:00:00+08:00';

/** 演示故事的画像：表单生成的语言条目，加上 careAnswers（不分长辈的回答给每位长辈各一条） */
export function demoProfileOf(ds: Dataset, request: TripRequest = demoRequestOf(ds)): ProfileItem[] {
  const story = ds.getDemoStory();
  return [
    ...profileFromTripRequest(request),
    ...story.careAnswers.flatMap((a, i) =>
      (a.elderId ? [a.elderId] : request.elders.map((e) => e.id)).map(
        (elderId): ProfileItem => ({ id: `answer-${i}-${elderId}`, elderId, dimension: a.dimension, text: a.text, source: 'answer' }),
      ),
    ),
  ];
}

const medicine = (start: string): SlotDraft => ({
  start,
  end: null,
  kind: 'medicine',
  attractionId: null,
  text: '爸爸吃降压药',
  walkLevel: null,
  aids: [],
});

/** 演示方案加上吃药时间段：去程那天（10-28）和每个游玩日的 08:00、20:00 */
export function demoDraftWithMedicine(): PlanDraft {
  const draft = demoDraft();
  draft.days = [
    { date: '2026-10-28', title: '去北京', slots: [medicine('08:00'), medicine('20:00')] },
    ...draft.days.map((d) => ({ ...d, slots: [medicine('08:00'), ...d.slots, medicine('20:00')] })),
  ];
  return draft;
}

export type DemoTripCardInput = CompileTripCardInput & { plan: Plan; request: TripRequest };

/** 编译演示行程卡的输入（订单号 TC202610260001，编译时间默认为下单时） */
export function demoTripCardInput(ds: Dataset, now: string = DEMO_PAID_AT): DemoTripCardInput {
  const request = demoRequestOf(ds);
  const plan = assembleDemoPlan(ds, request, demoDraftWithMedicine());
  return { order: { id: 'TC202610260001' }, plan, request, profile: demoProfileOf(ds, request), dataset: ds, now };
}
