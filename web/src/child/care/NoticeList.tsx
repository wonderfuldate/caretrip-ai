// 看护面板的通知区（需求 13.4、13.5、15.2～15.4、16.7、17.6、18.3、18.5、18.6）：
// 晚点（影响、建议、一键推后接站、改签方案和调整当天安排）、求助（求助卡和工作人员回答）、报平安、呼叫、提醒，
// 未处理的置顶；已处理的只显示最近几条，其余折叠。
import { useState, type ReactNode } from 'react';
import { errorMessage } from '../../common';
import { dialectName } from '../../../../shared/trip-request';
import type { DemoState } from '../../../../shared/types';
import { markHandled, runDelayAction } from './actions';
import { KIND_ICONS } from './icons';
import {
  careNotices,
  delayViewOf,
  eldersTitleOf,
  formatAt,
  helpSessionFor,
  NOTICE_KIND_LABELS,
  primaryTitleOf,
  splitDelayText,
  type CareNotice,
  type DelayActionKey,
} from './logic';

/** 已处理的通知默认显示几条 */
export const HANDLED_VISIBLE = 3;

interface CardProps {
  notice: CareNotice;
  state: DemoState;
  today: string;
}

/** “知道了 / 已查看”按钮：标记为已处理 */
function HandleButton({ id, label }: { id: string; label: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <div className="cc-actions">
      <button
        type="button"
        className="cx-btn cx-btn-sm cx-btn-ghost"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(undefined);
          try {
            await markHandled(id);
          } catch (err) {
            setError(errorMessage(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? '正在提交…' : label}
      </button>
      {error ? (
        <p className="cx-error-text" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** 通知卡片的外框：图标、类别、时间、处理状态 */
function NoticeShell({ notice, today, title, children }: { notice: CareNotice; today: string; title: ReactNode; children?: ReactNode }) {
  const headingId = `cc-n-${notice.key.replace(/[^\w-]/g, '_')}`;
  return (
    <article className={`cc-notice is-${notice.kind}${notice.pending ? ' is-pending' : ' is-handled'}`} aria-labelledby={headingId}>
      <header className="cc-notice-head">
        <span className="cc-kind">
          <span className="cc-kind-icon">{KIND_ICONS[notice.kind]}</span>
          {NOTICE_KIND_LABELS[notice.kind]}
        </span>
        <time className="cc-notice-time" dateTime={notice.at}>
          {formatAt(notice.at, today)}
        </time>
        <span className={`cc-state${notice.pending ? ' is-pending' : ''}`}>{notice.pending ? '未处理' : '已处理'}</span>
      </header>
      <h3 className="cc-notice-title" id={headingId}>
        {title}
      </h3>
      {children}
    </article>
  );
}

const ACTION_LABELS: Readonly<Record<DelayActionKey, string>> = {
  postponePickup: '一键推后接站',
  rebook: '查看改签方案（模拟）',
  adjustDay: '调整当天安排（模拟）',
};

const CONFIRM_LABELS: Readonly<Record<Exclude<DelayActionKey, 'postponePickup'>, string>> = {
  rebook: '确认改签（模拟）',
  adjustDay: '确认调整（模拟）',
};

function Done({ children }: { children: ReactNode }) {
  return (
    <div className="cc-done" role="status">
      {children}
    </div>
  );
}

function DelayCard({ notice, state, today }: CardProps) {
  const n = notice.notification!;
  const view = delayViewOf(state, n);
  const { headline, items } = splitDelayText(n.text);
  const [open, setOpen] = useState<Exclude<DelayActionKey, 'postponePickup'> | null>(null);
  const [busy, setBusy] = useState<DelayActionKey | null>(null);
  const [error, setError] = useState<string>();
  const who = eldersTitleOf(state);
  const actions = view?.actions ?? [];
  const elderNotice = state.tripCard?.delayNotice;
  const pickupNotice = view && elderNotice?.kind === 'pickup' && elderNotice.legId === view.leg.legId ? elderNotice : undefined;

  const run = async (action: DelayActionKey) => {
    setBusy(action);
    setError(undefined);
    try {
      await runDelayAction(n.id, action);
      setOpen(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const planOf = (a: Exclude<DelayActionKey, 'postponePickup'>) => (a === 'rebook' ? view?.rebookPlan : view?.adjustDayPlan);

  return (
    <NoticeShell notice={notice} today={today} title={headline || n.text}>
      {items.length > 0 ? (
        <ul className="cc-delay-items">
          {items.map((it, i) => (
            <li key={i}>
              {it.label ? <strong>{it.label}：</strong> : null}
              {it.text}
            </li>
          ))}
        </ul>
      ) : null}

      {view?.postponed ? (
        <Done>
          <p className="cc-done-title">接站已推后到 {formatAt(view.postponed.meetAt, today)}，已同步给{view.postponed.name}</p>
          {view.postponed.message ? (
            <div className="cc-msg">
              <p className="cc-msg-head">
                <span>发给{view.postponed.message.to}</span>
                <time dateTime={view.postponed.message.at}>{formatAt(view.postponed.message.at, today)}</time>
                <span className="cx-chip cx-chip-gray">模拟发送</span>
              </p>
              <p className="cc-msg-text">{view.postponed.message.text}</p>
            </div>
          ) : null}
          {pickupNotice ? (
            <p className="cc-done-note">
              已告诉{who}：{pickupNotice.mandarin}
            </p>
          ) : null}
        </Done>
      ) : null}
      {view?.rebooked ? (
        <Done>
          <p className="cc-done-title">已确认改签方案（模拟）</p>
          {view.rebooked.plan ? <p className="cc-done-note">{view.rebooked.plan}</p> : null}
        </Done>
      ) : null}
      {view?.dayAdjusted ? (
        <Done>
          <p className="cc-done-title">已调整当天安排（模拟）</p>
          {view.dayAdjusted.plan ? <p className="cc-done-note">{view.dayAdjusted.plan}</p> : null}
        </Done>
      ) : null}

      {open ? (
        <div className="cc-plan" role="region" aria-label={open === 'rebook' ? '改签方案（模拟）' : '调整当天安排（模拟）'}>
          <p className="cc-plan-title">{open === 'rebook' ? '改签方案（模拟）' : '调整当天安排（模拟）'}</p>
          <p className="cc-plan-text">{planOf(open) ?? '方案正在生成，请稍后再看'}</p>
          <div className="cc-actions">
            <button type="button" className="cx-btn cx-btn-sm" disabled={busy !== null} onClick={() => void run(open)}>
              {busy === open ? '正在执行…' : CONFIRM_LABELS[open]}
            </button>
            <button type="button" className="cx-link" disabled={busy !== null} onClick={() => setOpen(null)}>
              收起
            </button>
          </div>
        </div>
      ) : null}

      {actions.length > 0 ? (
        <div className="cc-actions cc-delay-actions">
          {actions.map((a) =>
            a === 'postponePickup' ? (
              <button key={a} type="button" className="cx-btn cx-btn-sm" disabled={busy !== null} onClick={() => void run(a)}>
                {busy === a ? '正在推后…' : ACTION_LABELS[a]}
              </button>
            ) : open === a ? null : (
              <button
                key={a}
                type="button"
                className="cx-btn cx-btn-sm cx-btn-ghost"
                disabled={busy !== null}
                aria-expanded={false}
                onClick={() => setOpen(a)}
              >
                {ACTION_LABELS[a]}
              </button>
            ),
          )}
        </div>
      ) : notice.pending ? (
        <HandleButton id={n.id} label="知道了" />
      ) : null}
      {error ? (
        <p className="cx-error-text" role="alert">
          {error}
        </p>
      ) : null}
    </NoticeShell>
  );
}

function HelpCardNotice({ notice, state, today }: CardProps) {
  const n = notice.notification!;
  const session = helpSessionFor(state, n);
  const who = eldersTitleOf(state);
  const i = n.text.indexOf('：');
  const need = i >= 0 ? n.text.slice(i + 1) : '';
  const dialect = session?.card.dialectName ?? dialectName(state.request?.elders.find((e) => e.isPrimary)?.dialect ?? 'cmn');
  return (
    <NoticeShell notice={notice} today={today} title={`${who}正在向工作人员求助`}>
      {need ? (
        <p className="cc-help-need">
          <strong>求助内容：</strong>
          {need}
        </p>
      ) : null}
      {session ? (
        <>
          <blockquote className="cc-help-card">
            <p className="cc-help-card-label">求助卡（给工作人员看的普通话）</p>
            <p>{session.card.text}</p>
          </blockquote>
          {session.replies.length > 0 ? (
            <ul className="cc-replies" aria-label="工作人员的回答">
              {session.replies.map((r) => (
                <li key={r.id} className="cc-reply">
                  <p className="cc-reply-head">
                    工作人员回答
                    <time dateTime={r.at}>{formatAt(r.at, today)}</time>
                    {r.typed ? <span className="cx-chip cx-chip-gray">文字输入</span> : null}
                  </p>
                  <p>
                    <span className="cc-reply-lang">普通话</span>
                    {r.mandarin}
                  </p>
                  {r.translated && r.dialect !== r.mandarin ? (
                    <p>
                      <span className="cc-reply-lang">{dialect}</span>
                      {r.dialect}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="cx-muted">等待工作人员回答…</p>
          )}
        </>
      ) : null}
      {notice.pending ? <HandleButton id={n.id} label="已查看" /> : null}
    </NoticeShell>
  );
}

function SafeCard({ notice, today }: CardProps) {
  const n = notice.notification!;
  return (
    <NoticeShell notice={notice} today={today} title={n.text}>
      {notice.pending ? <HandleButton id={n.id} label="知道了" /> : null}
    </NoticeShell>
  );
}

function CallCard({ notice, today }: CardProps) {
  const n = notice.notification!;
  return (
    <NoticeShell notice={notice} today={today} title={n.text}>
      {notice.pending ? <HandleButton id={n.id} label="知道了" /> : <p className="cx-muted">已处理（模拟呼叫）</p>}
    </NoticeShell>
  );
}

function ReminderCard({ notice, state, today }: CardProps) {
  const r = notice.reminder!;
  const title = primaryTitleOf(state);
  return (
    <NoticeShell notice={notice} today={today} title={notice.pending ? `已提醒${title}` : `${title}已确认`}>
      <p className="cc-notice-text">{r.mandarin}</p>
      {notice.pending ? <p className="cx-muted">等待{title}点“知道了”</p> : null}
    </NoticeShell>
  );
}

function OtherCard({ notice, today }: CardProps) {
  const n = notice.notification!;
  return (
    <NoticeShell notice={notice} today={today} title={n.text}>
      {notice.pending ? <HandleButton id={n.id} label="知道了" /> : null}
    </NoticeShell>
  );
}

function NoticeCard(props: CardProps) {
  switch (props.notice.kind) {
    case 'delay':
      return <DelayCard {...props} />;
    case 'help':
      return <HelpCardNotice {...props} />;
    case 'safe':
      return <SafeCard {...props} />;
    case 'call':
      return <CallCard {...props} />;
    case 'reminder':
      return <ReminderCard {...props} />;
    default:
      return <OtherCard {...props} />;
  }
}

export function NoticeList({ state, today }: { state: DemoState; today: string }) {
  const [showAll, setShowAll] = useState(false);
  const notices = careNotices(state);
  const pending = notices.filter((n) => n.pending);
  const handled = notices.filter((n) => !n.pending);
  const visibleHandled = showAll ? handled : handled.slice(0, HANDLED_VISIBLE);
  const hidden = handled.length - visibleHandled.length;
  return (
    <section className="cx-card cc-notices" aria-labelledby="cc-notices-title">
      <h2 className="cx-card-title" id="cc-notices-title">
        <span>通知</span>
        {pending.length > 0 ? (
          <span className="cc-badge">{pending.length} 条未处理</span>
        ) : (
          <span className="cx-card-sub">{notices.length > 0 ? '都处理好了' : ''}</span>
        )}
      </h2>
      {notices.length === 0 ? (
        <p className="cx-muted">还没有通知。晚点、求助、报平安、呼叫和提醒都会出现在这里。</p>
      ) : (
        <ul className="cc-notice-list">
          {[...pending, ...visibleHandled].map((n) => (
            <li key={n.key}>
              <NoticeCard notice={n} state={state} today={today} />
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 || (showAll && handled.length > HANDLED_VISIBLE) ? (
        <button type="button" className="cx-link cc-more" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
          {showAll ? '收起已处理的通知' : `查看更早的 ${hidden} 条已处理通知`}
        </button>
      ) : null}
    </section>
  );
}
