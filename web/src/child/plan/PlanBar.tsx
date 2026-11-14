// 对话规划页顶部吸顶的方案条：当前合计和预算状态，“画像”和“查看方案”两个入口。
// 方案更新后“查看方案”上有小红点，合计旁写明比上一版多或少多少，直到打开方案。
import { formatYuan } from '../../../../shared/order';
import type { Plan } from '../../../../shared/types';
import { budgetStatus, type PlanChange } from './logic';

export interface PlanBarProps {
  plan: Plan | undefined;
  budget: number | undefined;
  busy: boolean;
  /** 方案有更新、还没打开看过 */
  unseen: boolean;
  change: PlanChange | undefined;
  /** 画像入口的文字，如 爸妈画像 */
  profileLabel: string;
  profileCount: number;
  onOpenPlan: () => void;
  onOpenProfile: () => void;
}

export function PlanBar({ plan, budget, busy, unseen, change, profileLabel, profileCount, onOpenPlan, onOpenProfile }: PlanBarProps) {
  const b = plan ? budgetStatus(plan, budget) : undefined;
  return (
    <div className="pl-bar">
      <div className="pl-bar-info" aria-live="polite">
        {plan ? (
          <>
            <p className="pl-bar-total">
              <span className="pl-bar-label">合计</span>
              <span className="cx-price">
                <small>¥</small>
                {formatYuan(plan.total)}
              </span>
              {unseen && change && change.totalDelta !== 0 ? (
                <span className={`pl-delta ${change.totalDelta < 0 ? 'is-down' : 'is-up'}`}>
                  {change.totalDelta < 0 ? '↓' : '↑'} {formatYuan(Math.abs(change.totalDelta))}
                  <span className="sr-only">元，{change.totalDelta < 0 ? '比上一版少' : '比上一版多'}</span>
                </span>
              ) : null}
            </p>
            {b?.kind === 'over' ? (
              <p className="pl-bar-budget is-over">超预算 {formatYuan(b.over)} 元</p>
            ) : b?.kind === 'within' ? (
              <p className="pl-bar-budget is-within">在预算内</p>
            ) : (
              <p className="pl-bar-budget">价格为演示数据</p>
            )}
          </>
        ) : (
          <p className="pl-bar-empty">{busy ? '方案生成中…' : '还没有方案'}</p>
        )}
      </div>
      <button type="button" className="pl-bar-btn" onClick={onOpenProfile}>
        {profileLabel}
        {profileCount > 0 ? <span className="pl-count">{profileCount}</span> : null}
        {profileCount > 0 ? <span className="sr-only">条</span> : null}
      </button>
      <button type="button" className="pl-bar-btn is-primary" disabled={!plan} onClick={onOpenPlan}>
        查看方案
        {unseen && plan ? (
          <>
            <span className="pl-dot" aria-hidden="true" />
            <span className="sr-only">（有更新）</span>
          </>
        ) : null}
      </button>
    </div>
  );
}
