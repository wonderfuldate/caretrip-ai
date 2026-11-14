// 呼叫提示（需求 11.4）：长辈点“打给{子女称呼}”后，子女端任何页面顶部都会出现“{称呼}正在呼叫你”（WebSocket 推送，2 秒内）。
// 订阅状态里未处理的 call 通知；“接听（模拟）”或“知道了”把这些呼叫都标记为已处理。新的呼叫到来时响两声提示音（浏览器允许时）。
import './care.css';
import { useEffect, useRef, useState } from 'react';
import { errorMessage, useDemoState } from '../../common';
import { isValidIso, timeOf } from '../../../../shared/time';
import { markAllHandled } from './actions';
import { KIND_ICONS } from './icons';
import { pendingCalls } from './logic';
import { playRing } from './ring';

/** 接听后的提示显示这么久 */
const ANSWERED_MS = 2500;

export function CallAlert() {
  const { state } = useDemoState();
  const calls = pendingCalls(state);
  const latest = calls[0];
  const idsKey = calls.map((c) => c.id).join(',');
  const seen = useRef<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [answered, setAnswered] = useState<string>();

  // 新的呼叫：响铃一次
  useEffect(() => {
    const fresh = calls.filter((c) => !seen.current.has(c.id));
    for (const c of fresh) seen.current.add(c.id);
    if (fresh.length > 0) void playRing().catch(() => false);
    // 依赖只用 idsKey（未处理呼叫的编号），快照更新但呼叫没变时不重复响铃
  }, [idsKey]);

  useEffect(() => {
    if (!answered) return undefined;
    const t = setTimeout(() => setAnswered(undefined), ANSWERED_MS);
    return () => clearTimeout(t);
  }, [answered]);

  if (!latest && !answered) return null;

  if (!latest) {
    return (
      <div className="cc-call is-answered" role="status">
        <p className="cc-call-title">{answered}</p>
      </div>
    );
  }

  const handleAll = async (after?: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await markAllHandled(calls.map((c) => c.id));
      if (after) setAnswered(after);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const who = latest.text.replace(/正在呼叫你$/, '') || '长辈';
  return (
    <div className="cc-call" role="alert" aria-labelledby="cc-call-title">
      <div className="cc-call-main">
        <span className="cc-call-icon">{KIND_ICONS.call}</span>
        <div className="cc-call-body">
          <p className="cc-call-title" id="cc-call-title">
            {latest.text}
          </p>
          <p className="cc-call-sub">
            模拟呼叫{isValidIso(latest.at) ? ` · ${timeOf(latest.at)}` : ''}
            {calls.length > 1 ? ` · 共 ${calls.length} 次未接` : ''}
          </p>
        </div>
      </div>
      <div className="cc-call-actions">
        <button type="button" className="cc-call-btn is-accept" disabled={busy} onClick={() => void handleAll(`已接听${who}的电话（模拟）`)}>
          接听（模拟）
        </button>
        <button type="button" className="cc-call-btn" disabled={busy} onClick={() => void handleAll()}>
          知道了
        </button>
      </div>
      {error ? (
        <p className="cc-call-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
