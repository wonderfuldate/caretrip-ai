// 套餐确认（需求 8.1）：行程概要、按品类的分项价格（预览将要生成的子订单）、合计和预算对比，“去支付”进入模拟支付页。
import { useMemo } from 'react';
import type { Plan, TripRequest } from '../../../../shared/types';
import { PACKAGE_NAMES } from '../view';
import { compareBudget, dateTimeText, legTimeText, MODE_NAMES, planPriceGroups, tripDatesText, yuan } from './logic';
import { PriceList } from './PriceList';

export function TripSummary({ plan, request }: { plan: Plan; request?: TripRequest }) {
  const elders = request?.elders ?? [];
  const pickup = plan.pickup;
  return (
    <section className="cx-card" aria-labelledby="cf-trip-title">
      <h2 className="cx-card-title" id="cf-trip-title">
        {request ? `${PACKAGE_NAMES[request.packageType]} · ` : ''}
        {request?.origin ? `${request.origin} → ` : ''}
        {plan.destination}
      </h2>
      <dl className="cf-dl">
        <div>
          <dt>日期</dt>
          <dd>{tripDatesText(plan, request)}</dd>
        </div>
        <div>
          <dt>出行人</dt>
          <dd>
            {elders.length > 0 ? `${elders.map((e) => e.title).join('、')} · ` : ''}
            {plan.travelers} 位长辈
          </dd>
        </div>
        {plan.legs.map((leg) => (
          <div key={leg.id}>
            <dt>{leg.direction === 'outbound' ? '去程' : '返程'}</dt>
            <dd>
              <p>
                {MODE_NAMES[leg.mode]} {leg.productId} · {leg.seatClassName}
                {leg.seatPref ? `（${leg.seatPref}）` : ''}
              </p>
              <p className="cf-dd-sub">
                {leg.fromName} → {leg.toName} · {legTimeText(leg)}
              </p>
            </dd>
          </div>
        ))}
        {plan.hotel ? (
          <div>
            <dt>酒店</dt>
            <dd>
              <p>
                {plan.hotel.name} · {plan.hotel.roomName}
              </p>
              <p className="cf-dd-sub">
                {plan.hotel.nights} 晚 × {plan.hotel.rooms} 间 · {plan.hotel.areaName}
              </p>
            </dd>
          </div>
        ) : null}
        <div>
          <dt>接站</dt>
          <dd>
            {pickup ? (
              <>
                <p>
                  {pickup.type === 'car' ? `接站专车 · ${pickup.name}` : `${pickup.name}接站`}
                  {pickup.car ? ` · ${pickup.car.vehicle}` : ''}
                </p>
                <p className="cf-dd-sub">
                  {dateTimeText(pickup.meetAt)} · {pickup.meetPoint}
                </p>
              </>
            ) : (
              '不需要接站'
            )}
          </dd>
        </div>
        {plan.services.length > 0 ? (
          <div>
            <dt>车站服务</dt>
            <dd>{plan.services.map((s) => s.name).join('、')}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}

export interface PlanConfirmProps {
  plan: Plan;
  request?: TripRequest;
  onPay: () => void;
}

export function PlanConfirm({ plan, request, onPay }: PlanConfirmProps) {
  const groups = useMemo(() => planPriceGroups(plan), [plan]);
  const budget = compareBudget(plan.total, request?.budget);
  return (
    <div className="cf-page">
      <TripSummary plan={plan} request={request} />

      <section className="cx-card" aria-labelledby="cf-price-title">
        <h2 className="cx-card-title" id="cf-price-title">
          费用明细
          <span className="cx-card-sub">共 {groups.orders} 项</span>
        </h2>
        <PriceList groups={groups} plan={plan} variant="preview" idPrefix="cf-pv" />
        <div className="cf-total">
          <span>合计</span>
          <span className="cx-price">
            <small>¥</small>
            {yuan(plan.total).slice(1)}
          </span>
        </div>
        {budget.kind === 'within' ? (
          <p className="cf-budget is-ok">
            预算 {yuan(budget.budget)}，还剩 {yuan(budget.left)}
          </p>
        ) : budget.kind === 'over' ? (
          <p className="cf-budget is-over">
            超出预算 {yuan(budget.over)}（预算 {yuan(budget.budget)}），可以回到对话里让 AI 调整
          </p>
        ) : null}
        <p className="cx-demo-note">价格为演示数据，支付为模拟支付，不会真实扣款</p>
      </section>

      <div className="cx-submitbar cf-paybar">
        <div className="cf-paybar-total">
          <span className="cf-paybar-label">合计</span>
          <span className="cx-price">
            <small>¥</small>
            {yuan(plan.total).slice(1)}
          </span>
        </div>
        <button type="button" className="cx-btn cf-paybar-btn" onClick={onPay}>
          去支付
        </button>
      </div>
    </div>
  );
}
