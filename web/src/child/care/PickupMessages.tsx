// 发给接站人的消息（需求 9.3、9.4、15.3）：发送时间、内容和“模拟发送”标签，最新的在前。
import type { DemoState } from '../../../../shared/types';
import { formatAt, pickupMessagesDesc } from './logic';

export function PickupMessages({ state, today }: { state: DemoState; today: string }) {
  const messages = pickupMessagesDesc(state);
  const planned = state.tripCard?.pickupMessage;
  if (messages.length === 0 && !planned) return null;
  return (
    <section className="cx-card cc-pickup" aria-labelledby="cc-pickup-title">
      <h2 className="cx-card-title" id="cc-pickup-title">
        <span>接站消息</span>
        <span className="cx-card-sub">发给{messages[0]?.to ?? planned?.to}</span>
      </h2>
      {messages.length === 0 ? (
        <p className="cx-muted">送出行程卡时会同时发给{planned?.to}。</p>
      ) : (
        <ul className="cc-msgs">
          {messages.map((m, i) => (
            <li key={`${m.at}-${i}`} className="cc-msg">
              <p className="cc-msg-head">
                <span>{m.text.startsWith('更新：') ? '更新消息' : '接站安排'}</span>
                <time dateTime={m.at}>{formatAt(m.at, today)}</time>
                <span className="cx-chip cx-chip-gray">模拟发送</span>
              </p>
              <p className="cc-msg-text">{m.text}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
