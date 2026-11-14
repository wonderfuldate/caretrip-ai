// 订单详情（需求 8.4、9.4）：订单号、支付时间、合计、按品类分组的子订单；已发给接站人的消息（标明“模拟发送”）；
// 给长辈的留言。行程卡送出后从底部 Tab“行程”进入；送出前在送出页折叠显示订单信息。
import { useMemo, useState } from 'react';
import type { DemoState, Order, PickupMessage, Plan, TripCard } from '../../../../shared/types';
import { dialectName } from '../../../../shared/trip-request';
import { playAudio, stopAudio } from '../../common';
import { dateTimeText, eldersTitleOf, groupSubOrders, sortedPickupMessages, yuan } from './logic';
import { TripSummary } from './PlanConfirm';
import { PriceList } from './PriceList';

/** 订单号、支付时间、合计和子订单列表 */
export function OrderInfo({ order, plan, idPrefix }: { order: Order; plan?: Plan; idPrefix: string }) {
  const groups = useMemo(() => groupSubOrders(order.subOrders), [order.subOrders]);
  return (
    <>
      <dl className="cf-dl">
        <div>
          <dt>订单号</dt>
          <dd className="cf-mono">{order.id}</dd>
        </div>
        <div>
          <dt>套餐</dt>
          <dd>{order.packageName}</dd>
        </div>
        <div>
          <dt>支付时间</dt>
          <dd>{dateTimeText(order.paidAt)}</dd>
        </div>
        <div>
          <dt>状态</dt>
          <dd>
            <span className="cf-paid">已支付</span>
            <span className="cx-muted">（模拟支付）</span>
          </dd>
        </div>
      </dl>
      <h3 className="cf-sub-title">
        子订单
        <span className="cx-card-sub">共 {groups.orders} 个</span>
      </h3>
      <PriceList groups={groups} plan={plan} variant="detail" idPrefix={idPrefix} />
      <div className="cf-total">
        <span>合计</span>
        <span className="cx-price">
          <small>¥</small>
          {yuan(order.total).slice(1)}
        </span>
      </div>
    </>
  );
}

/** 已发给接站人的消息（需求 9.4），最新的在前；晚点推后接站的更新消息也在这里 */
export function PickupMessagesCard({
  messages,
  plan,
  delivered,
}: {
  messages: readonly PickupMessage[];
  plan?: Pick<Plan, 'pickup'>;
  delivered: boolean;
}) {
  const list = sortedPickupMessages(messages);
  return (
    <section className="cx-card" aria-labelledby="cf-pickup-title">
      <h2 className="cx-card-title" id="cf-pickup-title">
        已发给接站人的消息
        <span className="cf-mock-chip">模拟发送</span>
      </h2>
      {list.length === 0 ? (
        <p className="cx-muted">
          {!plan?.pickup
            ? '这趟行程没有安排接站，不需要发消息。'
            : delivered
              ? '还没有发给接站人的消息。'
              : `送出行程卡时，会把接站安排发给${plan.pickup.name}。`}
        </p>
      ) : (
        <ol className="cf-pickups">
          {list.map((m, i) => (
            <li key={`${m.at}-${i}`} className="cf-pickup">
              <p className="cf-pickup-head">
                <span className="cf-pickup-to">发给 {m.to}</span>
                {i === 0 && list.length > 1 ? <span className="cx-chip">最新</span> : null}
                <span className="cf-pickup-at">{dateTimeText(m.at)} 发送</span>
              </p>
              <p className="cf-pickup-text">{m.text}</p>
            </li>
          ))}
        </ol>
      )}
      <p className="cx-demo-note">演示中只在这里展示，不会真的发短信或微信</p>
    </section>
  );
}

/** 给长辈的留言：文字原文（有方言版时一并显示）或语音，可试听 */
export function SentMessageCard({ card, who, dialect }: { card: TripCard; who: string; dialect: string }) {
  const [playing, setPlaying] = useState(false);
  const m = card.message;
  const audioUrl = m?.audioUrl;
  const play = async () => {
    if (!audioUrl) return;
    if (playing) {
      stopAudio();
      setPlaying(false);
      return;
    }
    setPlaying(true);
    try {
      await playAudio(audioUrl, { interrupt: true });
    } finally {
      setPlaying(false);
    }
  };
  const name = dialectName(dialect);
  return (
    <section className="cx-card" aria-labelledby="cf-msg-title">
      <h2 className="cx-card-title" id="cf-msg-title">
        给{who}的留言
        <span className="cx-card-sub">
          {card.deliveredAt ? `${dateTimeText(card.deliveredAt)} 送达` : ''}
          {card.opened ? ' · 已打开' : card.delivered ? ' · 还没打开' : ''}
        </span>
      </h2>
      {!m ? (
        <p className="cx-muted">这次没有留言。</p>
      ) : m.kind === 'text' ? (
        <>
          <blockquote className="cf-quote">{m.text}</blockquote>
          {m.dialectText && m.dialectText !== m.text ? (
            <p className="cf-dialect">
              <span className="cx-chip cx-chip-gray">{name}</span> {m.dialectText}
            </p>
          ) : null}
        </>
      ) : (
        <p className="cf-quote">语音留言</p>
      )}
      {audioUrl ? (
        <button type="button" className="cx-btn cx-btn-sm cx-btn-ghost cf-msg-play" onClick={play}>
          {playing ? '停止播放' : m?.kind === 'voice' ? '播放语音留言' : `听${name}朗读`}
        </button>
      ) : null}
    </section>
  );
}

/** 订单详情页（行程卡送出后） */
export function OrderDetailPage({ state }: { state: DemoState }) {
  const order = state.order;
  if (!order) return null;
  const card = state.tripCard;
  const who = eldersTitleOf(state);
  const primary = state.request?.elders.find((e) => e.id === card?.primaryElderId) ?? state.request?.elders[0];
  return (
    <div className="cf-page">
      <section className="cx-card" aria-labelledby="cf-order-title">
        <h2 className="cx-card-title" id="cf-order-title">
          订单信息
        </h2>
        <OrderInfo order={order} plan={state.plan} idPrefix="cf-od" />
        <p className="cx-demo-note">价格为演示数据，模拟支付未产生真实扣款</p>
      </section>
      <PickupMessagesCard messages={state.pickupMessages} plan={state.plan} delivered={card?.delivered === true} />
      {card ? <SentMessageCard card={card} who={who} dialect={primary?.dialect ?? 'cmn'} /> : null}
      {state.plan ? <TripSummary plan={state.plan} request={state.request} /> : null}
    </div>
  );
}
