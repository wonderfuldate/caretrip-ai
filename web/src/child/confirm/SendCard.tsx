// 送出页（需求 9.1、9.2、9.4）：给长辈留一句话（文字 ≤100 字或语音 ≤30 秒，也可以不留言），“送给{合称}”。
// - 语音留言在送出时先 POST /api/media 上传（同一段录音只传一次），再 POST /api/tripcard/send { audioUrl }；
//   文字留言直接 POST /api/tripcard/send { text }。
// - 送出前显示行程卡的方言改写和语音合成进度（tripCard.compiled），未完成也允许送出。
// - 送出成功后 tripCard.delivered 为 true，阶段变为 delivered，子女端自动切到看护面板（view.ts）。
import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import type { DemoState } from '../../../../shared/types';
import { api, ApiError, errorMessage, getStateSync } from '../../common';
import { getLastSample } from '../../demo/sample';
import {
  checkMessage,
  eldersTitleOf,
  MESSAGE_MAX_CHARS,
  messageExamples,
  messageSummary,
  sendBodyOf,
  sendErrorText,
  tripCardProgress,
  yuan,
  type MessageMode,
} from './logic';
import { OrderInfo } from './OrderDetail';
import { VoiceRecorder, type VoiceClip } from './VoiceRecorder';

const TABS: readonly { mode: MessageMode; label: string }[] = [
  { mode: 'text', label: '文字留言' },
  { mode: 'voice', label: '语音留言' },
];

/** 演示故事里的留言示例：先用演示控制条最近填入的，没有时向服务端取一次（失败就只用默认示例） */
function useSampleMessage(): string | undefined {
  const [text, setText] = useState<string | undefined>(() => getLastSample()?.voiceMessageText);
  useEffect(() => {
    if (text !== undefined) return;
    let alive = true;
    api
      .get<{ voiceMessageText?: string }>('/api/demo/sample')
      .then((r) => {
        if (alive && typeof r.voiceMessageText === 'string') setText(r.voiceMessageText);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
    // 只在挂载时取一次
  }, []);
  return text;
}

type Phase = 'idle' | 'uploading' | 'sending' | 'sent';

export function SendCard({ state }: { state: DemoState }) {
  const who = eldersTitleOf(state);
  const card = state.tripCard;
  const order = state.order;
  const primary = state.request?.elders.find((e) => e.id === card?.primaryElderId) ?? state.request?.elders[0];

  const [mode, setMode] = useState<MessageMode>('text');
  const [text, setText] = useState('');
  const [clip, setClip] = useState<VoiceClip | undefined>(undefined);
  const [uploaded, setUploaded] = useState<{ blob: Blob; url: string } | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | undefined>(undefined);
  const sample = useSampleMessage();
  const baseId = useId();
  const textId = `${baseId}-text`;
  const counterId = `${baseId}-count`;

  // 换掉或删除录音、离开页面时释放试听用的 blob: 地址
  useEffect(() => {
    if (!clip) return;
    const url = clip.objectUrl;
    return () => URL.revokeObjectURL(url);
  }, [clip]);

  const check = checkMessage(text);
  const busy = phase === 'uploading' || phase === 'sending' || phase === 'sent';
  const blocked = mode === 'text' && check.over;
  const examples = messageExamples(who, sample);

  const send = async () => {
    if (busy || !card) return;
    if (blocked) {
      setError(`文字留言最多 ${MESSAGE_MAX_CHARS} 字，现在有 ${check.count} 字`);
      return;
    }
    setError(undefined);
    try {
      let audioUrl: string | undefined;
      if (mode === 'voice' && clip) {
        if (uploaded && uploaded.blob === clip.blob) {
          audioUrl = uploaded.url;
        } else {
          setPhase('uploading');
          const r = await api.postAudio<{ ok: true; url: string }>('/api/media', clip.blob, { timeoutMs: 30_000 });
          audioUrl = r.url;
          setUploaded({ blob: clip.blob, url: r.url });
        }
      }
      setPhase('sending');
      await api.post('/api/tripcard/send', sendBodyOf(mode, text, audioUrl), { timeoutMs: 20_000 });
      setPhase('sent');
      void getStateSync().refresh();
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      const r = sendErrorText(status, errorMessage(err));
      setError(r.text);
      setPhase('idle');
      if (r.alreadySent) void getStateSync().refresh();
    }
  };

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next: MessageMode = mode === 'text' ? 'voice' : 'text';
    setMode(next);
    document.getElementById(`${baseId}-tab-${next}`)?.focus();
  };

  const progress = card ? tripCardProgress(card.compiled, primary?.dialect) : [];

  return (
    <div className="cf-page">
      {order ? (
        <details className="cx-card cf-order-mini">
          <summary>
            <span className="cf-paid">已支付</span>
            <span className="cf-order-mini-text">
              订单 {order.id} · {yuan(order.total)}
            </span>
            <span className="cf-order-mini-more">订单详情</span>
          </summary>
          <div className="cf-order-mini-body">
            <OrderInfo order={order} plan={state.plan} idPrefix="cf-sd" />
          </div>
        </details>
      ) : null}

      <section className="cx-card cf-send" aria-labelledby="cf-send-title">
        <h2 className="cf-send-title" id="cf-send-title">
          给{who}留句话
        </h2>
        <p className="cx-muted">
          {who}第一次打开行程卡时，会先听到你的话
        </p>

        <div className="cf-tabs" role="tablist" aria-label="留言方式">
          {TABS.map((t) => (
            <button
              key={t.mode}
              type="button"
              role="tab"
              id={`${baseId}-tab-${t.mode}`}
              aria-selected={mode === t.mode}
              aria-controls={`${baseId}-panel-${t.mode}`}
              tabIndex={mode === t.mode ? 0 : -1}
              className={`cf-tab${mode === t.mode ? ' is-on' : ''}`}
              onClick={() => setMode(t.mode)}
              onKeyDown={onTabKey}
              disabled={busy}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div
          role="tabpanel"
          id={`${baseId}-panel-text`}
          aria-labelledby={`${baseId}-tab-text`}
          hidden={mode !== 'text'}
          className="cf-panel"
        >
          <label className="sr-only" htmlFor={textId}>
            给{who}的文字留言，最多 {MESSAGE_MAX_CHARS} 字
          </label>
          <textarea
            id={textId}
            className={`cx-textarea cf-textarea${check.over ? ' is-over' : ''}`}
            rows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={`想对${who}说的话，比如：路上慢慢走，玩得开心`}
            aria-describedby={counterId}
            aria-invalid={check.over || undefined}
            disabled={busy}
          />
          <p className={`cf-counter${check.over ? ' is-over' : ''}`} id={counterId} aria-live="polite">
            {check.count}/{MESSAGE_MAX_CHARS}
            {check.over ? `，超出 ${check.count - MESSAGE_MAX_CHARS} 字` : ''}
          </p>
          {examples.length > 0 ? (
            <div className="cf-examples">
              <p className="cf-examples-label">试试这样说</p>
              <ul>
                {examples.map((s) => (
                  <li key={s}>
                    <button type="button" className="cf-example" onClick={() => setText(s)} disabled={busy}>
                      <span className="sr-only">填入示例：</span>
                      {s}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        <div
          role="tabpanel"
          id={`${baseId}-panel-voice`}
          aria-labelledby={`${baseId}-tab-voice`}
          hidden={mode !== 'voice'}
          className="cf-panel"
        >
          <VoiceRecorder clip={clip} onChange={setClip} disabled={busy} />
        </div>
      </section>

      <section className="cx-card" aria-labelledby="cf-card-title">
        <h2 className="cx-card-title" id="cf-card-title">
          行程卡
          <span className="cx-card-sub">{card ? '已生成' : '生成中'}</span>
        </h2>
        {card ? (
          <>
            <ul className="cf-progress">
              {progress.map((p) => (
                <li key={p.label} className={`cf-progress-row is-${p.status}`}>
                  <span className="cf-progress-label">{p.label}</span>
                  <span className="cf-progress-text">{p.text}</span>
                  {p.ratio !== undefined ? (
                    <span className="cf-bar" aria-hidden="true">
                      <i style={{ width: `${Math.round(p.ratio * 100)}%` }} />
                    </span>
                  ) : p.status === 'running' ? (
                    <span className="cf-bar is-indeterminate" aria-hidden="true">
                      <i />
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="cx-muted">
              {progress.every((p) => p.status === 'done')
                ? `已经准备好，送出后${who}马上能收到。`
                : `还没处理完也可以先送出，${who}打开时没合成好的语音会现场合成。`}
            </p>
            <p className="cf-card-facts">
              {card.legs.length} 段陪行步骤 · {card.dayCards.length} 张每日卡片 · {card.reminders.length} 条提醒
            </p>
            {card.pickupMessage ? (
              <p className="cf-card-facts">送出后会把接站安排发给{card.pickupMessage.to}（模拟发送）</p>
            ) : null}
          </>
        ) : (
          <p className="cx-muted" role="status">
            <span className="cx-spinner" aria-hidden="true" />
            正在生成行程卡…
          </p>
        )}
      </section>

      <div className="cf-send-foot">
        <p className={`cf-send-summary${blocked ? ' is-over' : ''}`}>
          {messageSummary(mode, text, clip?.durationSec)}
        </p>
        {error ? (
          <p className="cx-error-text cf-msg" role="alert">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          className="cx-btn cf-send-btn"
          onClick={send}
          disabled={!card || busy || blocked}
          aria-busy={phase === 'uploading' || phase === 'sending'}
        >
          {phase === 'uploading' ? (
            <>
              <span className="cx-spinner" aria-hidden="true" />
              正在上传语音…
            </>
          ) : phase === 'sending' ? (
            <>
              <span className="cx-spinner" aria-hidden="true" />
              正在送出…
            </>
          ) : phase === 'sent' ? (
            '已送出，正在打开看护面板…'
          ) : (
            `送给${who}`
          )}
        </button>
      </div>
    </div>
  );
}
