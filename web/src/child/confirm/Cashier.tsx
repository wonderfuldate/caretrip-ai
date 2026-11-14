// 模拟支付页（需求 8.2）：仿收银台，金额大字、支付方式、“确认支付”。明确标注“模拟支付，不会真实扣款”。
// 确认后 POST /api/order/pay；成功后由父组件显示支付成功动画，服务端写入订单后阶段变为 ordered，自动进入送出页。
import { useId, useState } from 'react';
import type { Order, Plan, TripRequest } from '../../../../shared/types';
import { api, ApiError, errorMessage, getStateSync } from '../../common';
import { PACKAGE_NAMES } from '../view';
import { payErrorText, yuan } from './logic';

const METHODS = [
  { id: 'tongcheng', name: '同程支付（模拟）', note: '演示用，不会扣款' },
  { id: 'wechat', name: '微信支付（模拟）', note: '演示用，不会跳转微信' },
] as const;

type MethodId = (typeof METHODS)[number]['id'];

export interface CashierProps {
  plan: Plan;
  request?: TripRequest;
  onBack: () => void;
  /** 支付成功（含重复支付：服务端已有订单） */
  onPaid: (amount: number, order?: Order) => void;
}

export function Cashier({ plan, request, onBack, onPaid }: CashierProps) {
  const [method, setMethod] = useState<MethodId>('tongcheng');
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const groupName = useId();

  const pay = async () => {
    if (paying) return;
    setPaying(true);
    setError(undefined);
    try {
      const r = await api.post<{ ok: true; order: Order }>('/api/order/pay', {});
      void getStateSync().refresh();
      onPaid(r.order.total, r.order);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      const { text, alreadyPaid } = payErrorText(status, errorMessage(err));
      setError(text);
      if (alreadyPaid) {
        // 服务端已有订单：刷新快照后自动进入送出页
        void getStateSync().refresh();
        onPaid(plan.total);
      }
    } finally {
      setPaying(false);
    }
  };

  return (
    <div className="cf-page cf-cashier">
      <section className="cx-card cf-cashier-head" aria-labelledby="cf-cashier-title">
        <h2 className="cf-cashier-title" id="cf-cashier-title">
          同程收银台
          <span className="cf-mock-chip">模拟支付</span>
        </h2>
        <p className="cf-cashier-amount" aria-label={`应付 ${yuan(plan.total)} 元`}>
          <small>¥</small>
          {yuan(plan.total).slice(1)}
        </p>
        <p className="cf-cashier-desc">
          {request ? `${PACKAGE_NAMES[request.packageType]} · ` : ''}
          {plan.destination} · {plan.travelers} 位长辈
        </p>
      </section>

      <p className="cf-mock-banner" role="note">
        模拟支付，不会真实扣款
      </p>

      <div className="cx-card cf-methods" role="radiogroup" aria-labelledby={`${groupName}-title`}>
        <p className="cf-methods-title" id={`${groupName}-title`}>
          选择支付方式
        </p>
        {METHODS.map((m) => (
          <label key={m.id} className={`cf-method${method === m.id ? ' is-on' : ''}`}>
            <span className={`cf-method-icon is-${m.id}`} aria-hidden="true">
              {m.id === 'tongcheng' ? '同' : '微'}
            </span>
            <span className="cf-method-text">
              <span className="cf-method-name">{m.name}</span>
              <span className="cf-method-note">{m.note}</span>
            </span>
            <input
              type="radio"
              name={groupName}
              value={m.id}
              checked={method === m.id}
              onChange={() => setMethod(m.id)}
            />
            <span className="cf-radio" aria-hidden="true" />
          </label>
        ))}
      </div>

      {error ? (
        <p className="cx-error-text cf-msg" role="alert">
          {error}
        </p>
      ) : null}

      <button type="button" className="cx-btn cf-pay-btn" onClick={pay} disabled={paying} aria-busy={paying}>
        {paying ? (
          <>
            <span className="cx-spinner" aria-hidden="true" />
            正在支付…
          </>
        ) : (
          `确认支付 ${yuan(plan.total)}`
        )}
      </button>
      <button type="button" className="cx-link cf-back-link" onClick={onBack} disabled={paying}>
        返回修改套餐
      </button>
      <p className="cx-demo-note cf-center-note">演示环境，不会发起任何真实支付或扣款</p>
    </div>
  );
}

/** 支付成功的动画（盖在页面上约 1.6 秒，随后显示送出页） */
export function PaySuccess({ amount }: { amount: number }) {
  return (
    <div className="cf-success" role="status" aria-live="polite">
      <div className="cf-success-box">
        <svg className="cf-success-icon" viewBox="0 0 52 52" aria-hidden="true" focusable="false">
          <circle className="cf-success-circle" cx="26" cy="26" r="24" fill="none" />
          <path className="cf-success-check" fill="none" d="M15 27l7 7 15-16" />
        </svg>
        <p className="cf-success-title">支付成功</p>
        <p className="cf-success-amount">{yuan(amount)}</p>
        <p className="cf-success-note">模拟支付，未产生真实扣款</p>
        <p className="cf-success-next">正在生成行程卡…</p>
      </div>
    </div>
  );
}
