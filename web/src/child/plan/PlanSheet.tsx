// “当前方案”抽屉（需求 3.7）：顶部是行程总览和合计，下面按天展开每日行程，最后是按品类的费用明细；
// 底部固定“确认方案，去下单”（规划进行中不能确认，见 view.ts 的 canShow）。
import type { Plan, TripRequest } from '../../../../shared/types';
import type { PlanChange } from './logic';
import { PlanOverview, PlanTotal } from './PlanCard';
import { PlanDays } from './PlanDays';
import { PlanDetails } from './PlanDetails';
import { Sheet } from './Sheet';

export interface PlanSheetProps {
  plan: Plan;
  request: TripRequest;
  change: PlanChange | undefined;
  busy: boolean;
  canConfirm: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function PlanSheet({ plan, request, change, busy, canConfirm, onConfirm, onClose }: PlanSheetProps) {
  return (
    <Sheet
      id="pl-plan-sheet"
      title="当前方案"
      onClose={onClose}
      footer={
        <>
          {busy ? (
            <p className="pl-foot-hint" role="status">
              AI 正在调整方案，完成后才能下单
            </p>
          ) : null}
          <button type="button" className="cx-btn" disabled={!canConfirm} onClick={onConfirm}>
            确认方案，去下单
          </button>
        </>
      }
    >
      <PlanOverview plan={plan} request={request} change={change} />
      <PlanTotal plan={plan} budget={request.budget} change={change} />
      <PlanDays days={plan.days} changedDays={change?.days ?? []} />
      <PlanDetails lineItems={plan.lineItems} total={plan.total} />
    </Sheet>
  );
}
