// 确认、模拟支付和送出页（任务 9.3；需求 8.1～8.4、9.1、9.2、9.4）。同一个页面按阶段（stageOf，见 view.ts）显示不同内容：
//   planning：套餐确认（行程概要、按品类的分项价格、合计和预算）→ 模拟支付页 → POST /api/order/pay；
//             成功后显示支付成功动画，服务端写入订单后阶段变为 ordered，本页随之显示送出页；
//   ordered：送出页（文字或语音留言、送给{合称}）→ 送出后 tripCard.delivered 为 true，自动切到看护面板；
//   delivered：订单详情（底部 Tab“行程”）：子订单、已发给接站人的消息（模拟发送）、留言。
import '../confirm/confirm.css';
import { useEffect, useState } from 'react';
import { getStateSync } from '../../common';
import { Cashier, PaySuccess } from '../confirm/Cashier';
import { OrderDetailPage } from '../confirm/OrderDetail';
import { PlanConfirm } from '../confirm/PlanConfirm';
import { SendCard } from '../confirm/SendCard';
import { stageOf, type ChildPageProps } from '../view';

/** 支付成功动画的时长 */
const SUCCESS_MS = 1600;

export function ConfirmPage({ state }: ChildPageProps) {
  const stage = stageOf(state);
  const [step, setStep] = useState<'confirm' | 'pay'>('confirm');
  const [success, setSuccess] = useState<{ amount: number } | undefined>(undefined);

  // 支付成功动画结束后收起；那时快照还没到就再拉一次
  useEffect(() => {
    if (!success) return;
    const t = setTimeout(() => {
      setSuccess(undefined);
      if (stageOf(getStateSync().getView().state) === 'planning') void getStateSync().refresh();
    }, SUCCESS_MS);
    return () => clearTimeout(t);
  }, [success]);

  // 换页时回到页面顶部（滚动容器是 PhoneFrame 的 .pf-screen）
  useEffect(() => {
    const screen = document.querySelector('.cx-app')?.closest('.pf-screen');
    if (screen) screen.scrollTop = 0;
  }, [step, stage]);

  let body = null;
  if (stage === 'planning' && state.plan) {
    body =
      step === 'pay' ? (
        <Cashier
          plan={state.plan}
          request={state.request}
          onBack={() => setStep('confirm')}
          onPaid={(amount) => {
            setSuccess({ amount });
            setStep('confirm');
          }}
        />
      ) : (
        <PlanConfirm plan={state.plan} request={state.request} onPay={() => setStep('pay')} />
      );
  } else if (stage === 'ordered') {
    body = <SendCard state={state} />;
  } else if (stage === 'delivered') {
    body = <OrderDetailPage state={state} />;
  }

  return (
    <div className="cx-confirm-page" data-stage={stage}>
      {body}
      {success ? <PaySuccess amount={success.amount} /> : null}
    </div>
  );
}
