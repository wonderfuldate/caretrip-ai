// 看护面板顶部的行程状态摘要：爸妈此刻在哪一步、陪行步骤、行程卡和位置共享状态、游玩日进度（需求 9.5、10.8、14.7、17.5、18.1）。
import type { DemoState } from '../../../../shared/types';
import { CHECK_ICON } from './icons';
import {
  CONSENT_LABELS,
  careSummary,
  dayProgressViews,
  formatAt,
  primaryTitleOf,
  eldersTitleOf,
  type DayProgressView,
  type LegProgressView,
} from './logic';

const STEP_STATUS_TEXT = { done: '已完成', current: '进行中', todo: '未开始' } as const;

function LegSteps({ leg, today }: { leg: LegProgressView; today: string }) {
  return (
    <div className="cc-leg">
      <p className="cc-leg-label">
        <span className="cx-chip">{leg.directionName}</span>
        <span>{leg.label}</span>
      </p>
      <ol className="cc-steps" aria-label={`${leg.directionName}陪行步骤，共 ${leg.total} 步，已完成 ${leg.current} 步`}>
        {leg.steps.map((s, i) => (
          <li key={s.key || i} className={`cc-step is-${s.status}`} aria-current={s.status === 'current' ? 'step' : undefined}>
            <span className="cc-step-dot" aria-hidden="true">
              {s.status === 'done' ? CHECK_ICON : i + 1}
            </span>
            <span className="cc-step-title">{s.title}</span>
            <span className="sr-only">（{STEP_STATUS_TEXT[s.status]}）</span>
          </li>
        ))}
      </ol>
      {leg.delayMin > 0 || leg.metAt || leg.checkinAt ? (
        <ul className="cc-checkpoints">
          {leg.delayMin > 0 ? (
            <li className="cc-flag is-warn">
              晚点 {leg.delayMin} 分钟 · 预计 {formatAt(leg.arriveAt, today)} 到
            </li>
          ) : null}
          {leg.metAt ? <li className="cc-flag is-ok">已会合 {formatAt(leg.metAt, today)}</li> : null}
          {leg.checkinAt ? <li className="cc-flag is-ok">已入住 {formatAt(leg.checkinAt, today)}</li> : null}
        </ul>
      ) : null}
    </div>
  );
}

function Checkpoint({ done, label, at, today }: { done: boolean; label: string; at?: string; today: string }) {
  return (
    <li className={`cc-cp${done ? ' is-done' : ''}`}>
      <span className="cc-cp-mark" aria-hidden="true">
        {done ? CHECK_ICON : null}
      </span>
      <span className="cc-cp-text">
        {label}
        {done && at ? <time dateTime={at}> {formatAt(at, today)}</time> : null}
      </span>
      <span className="sr-only">{done ? '（已完成）' : '（还没有）'}</span>
    </li>
  );
}

function DayProgressList({ days, today, hotelWord }: { days: DayProgressView[]; today: string; hotelWord: string }) {
  return (
    <div className="cc-days">
      <h3 className="cc-sub-title">游玩进度</h3>
      <ul>
        {days.map((d) => (
          <li key={d.date} className={`cc-day${d.isToday ? ' is-today' : ''}`}>
            <p className="cc-day-head">
              第 {d.index} 天 · {d.title}
              {d.isToday ? <span className="cx-chip">今天</span> : null}
            </p>
            <ul className="cc-cps">
              <Checkpoint done={d.leftAt !== undefined} label="已出门" at={d.leftAt} today={today} />
              {d.attractions.map((a) => (
                <Checkpoint key={a.name} done={a.at !== undefined} label={`已到达${a.name}`} at={a.at} today={today} />
              ))}
              <Checkpoint done={d.backHotelAt !== undefined} label={`已返回${hotelWord}`} at={d.backHotelAt} today={today} />
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface SummaryCardProps {
  state: DemoState;
  now: string;
  today: string;
  /** 行程卡还没送出时，去送出页 */
  onSend?: () => void;
}

export function SummaryCard({ state, now, today, onSend }: SummaryCardProps) {
  const summary = careSummary(state, now);
  const who = eldersTitleOf(state);
  const primary = primaryTitleOf(state);
  const plan = state.plan;
  const days = dayProgressViews(state.tripCard, today);
  const c = summary.card;
  return (
    <section className="cx-card cc-summary" aria-labelledby="cc-summary-title">
      <h2 className="cx-card-title" id="cc-summary-title">
        <span>{who}的行程</span>
        {plan?.destination ? <span className="cx-card-sub">{plan.destination}</span> : null}
      </h2>

      <div className={`cc-now is-${summary.tone}`} role="status" aria-live="polite" aria-atomic="true">
        <p className="cc-now-label">此刻</p>
        <p className="cc-now-headline">{summary.headline}</p>
        {summary.detail ? <p className="cc-now-detail">{summary.detail}</p> : null}
      </div>

      {summary.leg ? <LegSteps leg={summary.leg} today={today} /> : null}

      {c ? (
        <dl className="cc-kvs">
          <div className="cc-kv">
            <dt>行程卡</dt>
            <dd>
              {!c.delivered
                ? '还没有送出'
                : c.opened
                  ? `${primary}已打开`
                  : `已送达${c.deliveredAt ? `（${formatAt(c.deliveredAt, today)}）` : ''}，等待${primary}打开`}
            </dd>
          </div>
          <div className="cc-kv">
            <dt>位置共享</dt>
            <dd>
              {c.opened ? CONSENT_LABELS[c.consent] : '打开行程卡后选择'}
              {c.opened && c.consent === 'disagree' ? <span className="cx-muted">，由{primary}点“我到了”推进</span> : null}
            </dd>
          </div>
        </dl>
      ) : null}

      {c && !c.delivered && onSend ? (
        <button type="button" className="cx-btn cc-send" onClick={onSend}>
          去送出行程卡
        </button>
      ) : null}

      {days.length > 0 ? <DayProgressList days={days} today={today} hotelWord={plan?.hotel ? '酒店' : '住处'} /> : null}
    </section>
  );
}
