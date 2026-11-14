// 方案卡片的上半部分（需求 3.2、3.7、6.7）：行程总览（建议出门时间、去程和返程、接站、酒店、车站和机场服务）
// 与合计、预算。大交通、酒店和服务可以点开看明细（原生 details，键盘和读屏都可用）。
// 方案更新后，有变化的部分标“已更新”，合计旁写明比上一版多或少多少（需求 5.11、6.2）。
import type { Leg, Plan, TripRequest } from '../../../../shared/types';
import { formatYuan } from '../../../../shared/order';
import { dateLabel } from '../../../../shared/text';
import { dateOf, timeOf } from '../../../../shared/time';
import {
  budgetStatus,
  DIRECTION_NAMES,
  leaveAtText,
  legSchedule,
  MODE_NAMES,
  totalDeltaText,
  tripLengthText,
  type PlanChange,
  type PlanSection,
} from './logic';

export function UpdatedChip({ show }: { show: boolean }) {
  return show ? <span className="pl-updated">已更新</span> : null;
}

function LegRow({ leg, travelers, changed }: { leg: Leg; travelers: number; changed: boolean }) {
  const s = legSchedule(leg);
  return (
    <details className={`pl-item${changed ? ' is-changed' : ''}`}>
      <summary className="pl-item-sum">
        <span className={`pl-tag is-${leg.direction}`}>{DIRECTION_NAMES[leg.direction]}</span>
        <span className="pl-item-main">
          <span className="pl-item-title">
            {MODE_NAMES[leg.mode]} {leg.productId} · {leg.seatClassName}
            {leg.seatPref ? ` · ${leg.seatPref}` : ''}
            <UpdatedChip show={changed} />
          </span>
          <span className="pl-item-sub">
            {s.date} {s.depart} {s.from} → {s.arrive}
            {s.dayOffset > 0 ? `（+${s.dayOffset} 天）` : ''} {s.to}
          </span>
        </span>
      </summary>
      <dl className="pl-dl">
        <div>
          <dt>{leg.mode === 'train' ? '车型' : '航司'}</dt>
          <dd>{leg.carrier}</dd>
        </div>
        <div>
          <dt>历时</dt>
          <dd>{s.duration}</dd>
        </div>
        <div>
          <dt>{leg.mode === 'train' ? '席别' : '舱位'}</dt>
          <dd>
            {leg.seatClassName}
            {leg.seatPref ? `（${leg.seatPref}）` : ''}
          </dd>
        </div>
        <div>
          <dt>票价</dt>
          <dd>
            ¥{formatYuan(leg.price)}/人 × {travelers} 人
          </dd>
        </div>
      </dl>
    </details>
  );
}

function PickupRow({ pickup, changed }: { pickup: NonNullable<Plan['pickup']>; changed: boolean }) {
  const when = `${dateLabel(dateOf(pickup.meetAt))} ${timeOf(pickup.meetAt)}`;
  return (
    <details className={`pl-item${changed ? ' is-changed' : ''}`}>
      <summary className="pl-item-sum">
        <span className="pl-tag">接站</span>
        <span className="pl-item-main">
          <span className="pl-item-title">
            {pickup.type === 'car' ? `接站专车 · ${pickup.car?.vehicle ?? pickup.name}` : `家人接站 · ${pickup.name}`}
            <UpdatedChip show={changed} />
          </span>
          <span className="pl-item-sub">
            {when} 在 {pickup.meetPoint} 等候
          </span>
        </span>
      </summary>
      <dl className="pl-dl">
        <div>
          <dt>接站人</dt>
          <dd>
            {pickup.name}
            {pickup.phone ? ` ${pickup.phone}` : ''}
          </dd>
        </div>
        {pickup.car ? (
          <div>
            <dt>车牌</dt>
            <dd>{pickup.car.plate}</dd>
          </div>
        ) : null}
        <div>
          <dt>会合点</dt>
          <dd>{pickup.meetPoint}</dd>
        </div>
      </dl>
    </details>
  );
}

function HotelRow({ hotel, changed }: { hotel: NonNullable<Plan['hotel']>; changed: boolean }) {
  return (
    <details className={`pl-item${changed ? ' is-changed' : ''}`}>
      <summary className="pl-item-sum">
        <span className="pl-tag">酒店</span>
        <span className="pl-item-main">
          <span className="pl-item-title">
            {hotel.name}
            <UpdatedChip show={changed} />
          </span>
          <span className="pl-item-sub">
            {hotel.roomName} · {hotel.nights} 晚 × {hotel.rooms} 间
          </span>
        </span>
      </summary>
      {hotel.elderTagNames.length > 0 ? (
        <ul className="pl-chips" aria-label="适老设施">
          {hotel.elderTagNames.map((t) => (
            <li key={t} className="cx-chip">
              {t}
            </li>
          ))}
        </ul>
      ) : null}
      <dl className="pl-dl">
        <div>
          <dt>入住</dt>
          <dd>
            {dateLabel(hotel.checkIn)} 至 {dateLabel(hotel.checkOut)}
          </dd>
        </div>
        <div>
          <dt>位置</dt>
          <dd>
            {hotel.areaName} · {hotel.address}
          </dd>
        </div>
        <div>
          <dt>地铁</dt>
          <dd>{hotel.metro}</dd>
        </div>
        <div>
          <dt>房价</dt>
          <dd>¥{formatYuan(hotel.pricePerNight)}/晚</dd>
        </div>
      </dl>
    </details>
  );
}

function ServicesRow({ services, changed }: { services: Plan['services']; changed: boolean }) {
  return (
    <details className={`pl-item${changed ? ' is-changed' : ''}`}>
      <summary className="pl-item-sum">
        <span className="pl-tag">服务</span>
        <span className="pl-item-main">
          <span className="pl-item-title">
            车站和机场服务 · {services.length} 项
            <UpdatedChip show={changed} />
          </span>
          <span className="pl-item-sub">{services.map((s) => s.name).join('、')}</span>
        </span>
      </summary>
      <ul className="pl-svc">
        {services.map((s) => (
          <li key={s.id}>
            <span className="pl-svc-name">{s.name}</span>
            <span className="pl-svc-meta">
              {s.meetPoint} · ¥{formatYuan(s.price)}/次
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export interface PlanOverviewProps {
  plan: Plan;
  request: TripRequest;
  change: PlanChange | undefined;
}

/** 行程总览 */
export function PlanOverview({ plan, request, change }: PlanOverviewProps) {
  const changed = (s: PlanSection) => change?.sections.includes(s) ?? false;
  const length = tripLengthText(plan);
  const outbound = plan.legs.find((l) => l.direction === 'outbound');
  const ret = plan.legs.find((l) => l.direction === 'return');
  return (
    <section className="pl-sec" aria-labelledby="pl-ov-title">
      <h3 className="pl-sec-title" id="pl-ov-title">
        行程总览
      </h3>
      <p className="pl-ov-route">
        {request.origin} → {plan.destination}
        {length ? ` · ${length}` : ''} · {plan.travelers} 位长辈
      </p>
      <p className="pl-ov-leave">
        建议 <strong>{leaveAtText(plan)}</strong> 出门
        {plan.leaveAtDefaulted ? <span className="cx-muted">（从家到车站未填写，按默认 60 分钟估算）</span> : null}
      </p>
      <div className="pl-items">
        {outbound ? <LegRow leg={outbound} travelers={plan.travelers} changed={changed('outbound')} /> : null}
        {ret ? <LegRow leg={ret} travelers={plan.travelers} changed={changed('return')} /> : null}
        {plan.pickup ? <PickupRow pickup={plan.pickup} changed={changed('pickup')} /> : null}
        {plan.hotel ? <HotelRow hotel={plan.hotel} changed={changed('hotel')} /> : null}
        {plan.services.length > 0 ? <ServicesRow services={plan.services} changed={changed('services')} /> : null}
      </div>
    </section>
  );
}

export interface PlanTotalProps {
  plan: Plan;
  budget: number | undefined;
  change: PlanChange | undefined;
}

/** 合计与预算：超出预算时醒目提示超出的金额（需求 6.7） */
export function PlanTotal({ plan, budget, change }: PlanTotalProps) {
  const b = budgetStatus(plan, budget);
  return (
    <section className={`pl-sec pl-total${b.kind === 'over' ? ' is-over' : ''}`} aria-labelledby="pl-total-title">
      <div className="pl-total-row">
        <h3 className="pl-sec-title" id="pl-total-title">
          合计
        </h3>
        <p className="cx-price">
          <small>¥</small>
          {formatYuan(plan.total)}
        </p>
      </div>
      {change && change.totalDelta !== 0 ? (
        <p className={`pl-delta ${change.totalDelta < 0 ? 'is-down' : 'is-up'}`}>{totalDeltaText(change.totalDelta)}</p>
      ) : null}
      {b.kind === 'over' ? (
        <p className="pl-budget is-over" role="note">
          比预算 {formatYuan(b.budget)} 元多 <strong>{formatYuan(b.over)}</strong> 元，可以跟 AI 说“酒店便宜一点”等来省钱
        </p>
      ) : b.kind === 'within' ? (
        <p className="pl-budget is-within">
          在 {formatYuan(b.budget)} 元预算内，还剩 {formatYuan(b.left)} 元
        </p>
      ) : (
        <p className="pl-budget">没有填写预算</p>
      )}
      <p className="cx-demo-note">价格为演示数据</p>
    </section>
  );
}
