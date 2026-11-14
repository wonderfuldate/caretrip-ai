// 整屏提醒层（任务 10.5；需求 13.3、14.6、15.1、15.5、17.3、18.7、26.11）：盖在长辈端所有页面之上，一次只显示一条。
// 每条只有：顶部图标和类型文字、中间的方言大字、主按钮“知道了”和次要按钮“再听一遍”。一直显示到长辈点“知道了”。
// - 出现时把焦点移到“知道了”，并自动播报一次（有预合成语音先播语音，没有时浏览器朗读）；被浏览器拦住时显示“点一下开启声音”。
// - 点“知道了”：按钮立即变为“好的”，不到 1 秒后关闭。提醒提交 ack，失败时保留卡片并提示再点一次；
//   晚点和本程结束没有服务端确认接口，已读记在本机。
// 挑选规则见 logic.ts。
import './alerts.css';
import { useEffect, useId, useRef, useState } from 'react';
import type { DemoState } from '../../../../shared/types';
import { api, getAudioQueue, getStateSync, playAudio, stopAudio, useAudioQueue } from '../../common';
import { CheckIcon, ReplayButton, SoundUnlockButton } from '../parts';
import {
  ackSettled,
  END_READY_WAIT_MS,
  keyParts,
  loadReadKeys,
  pendingEndKey,
  pickAlert,
  saveReadKey,
  type AlertIcon,
  type ElderAlert,
} from './logic';

/** “好的”显示这么久后关闭（毫秒） */
const OK_SHOW_MS = 600;
/** 确认请求的超时：本机服务，不宜久等 */
const ACK_TIMEOUT_MS = 5000;

/** 已经自动播报过的提示（本页内），同一条不重复自动播报 */
const spokenKeys = new Set<string>();

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export interface AlertLayerProps {
  state: DemoState | undefined;
  /** 长辈已打开行程卡、进入首页后才显示（App 的 view.kind === 'home'） */
  active: boolean;
}

export function AlertLayer({ state, active }: AlertLayerProps) {
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set(loadReadKeys(safeStorage())));
  const [endWaitOver, setEndWaitOver] = useState<ReadonlySet<string>>(() => new Set());
  const local = { done, endWaitOver };
  const alert = active ? pickAlert(state, local) : undefined;
  const pendingEnd = active ? pendingEndKey(state, local) : undefined;

  // 本程结束提示等方言改写，等太久就先显示普通话原文
  useEffect(() => {
    if (!pendingEnd) return;
    const timer = setTimeout(() => setEndWaitOver((s) => new Set(s).add(pendingEnd)), END_READY_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pendingEnd]);

  const finish = (a: ElderAlert) => {
    if (a.source !== 'reminder') saveReadKey(safeStorage(), a.key);
    setDone((s) => new Set(s).add(a.key));
  };

  if (!alert) return null;
  return <AlertCard key={alert.key} alert={alert} onDone={finish} />;
}

interface AlertCardProps {
  alert: ElderAlert;
  onDone: (alert: ElderAlert) => void;
}

function AlertCard({ alert, onDone }: AlertCardProps) {
  const audio = useAudioQueue();
  const [phase, setPhase] = useState<'idle' | 'ok' | 'failed'>('idle');
  const okRef = useRef<HTMLButtonElement>(null);
  const alertRef = useRef(alert);
  alertRef.current = alert;
  const titleId = useId();
  const bodyId = useId();

  /** 正在播（或被浏览器拦住、等着点一下再播）的是不是这一条 */
  const isMine = () => {
    const v = getAudioQueue().getView();
    const key = alertRef.current.speech.key;
    return v.current?.item.key === key || (v.needsUnlock && v.last?.key === key);
  };
  const speak = () => void playAudio(alertRef.current.speech, { interrupt: true });

  // 出现时：焦点移到“知道了”，自动播报一次。离开时还在播这一条就停掉（被别的提示顶掉的，回来时再播一次）
  useEffect(() => {
    okRef.current?.focus();
    const key = alertRef.current.key;
    if (!spokenKeys.has(key)) {
      spokenKeys.add(key);
      speak();
    }
    return () => {
      if (isMine()) {
        stopAudio();
        spokenKeys.delete(key);
      }
    };
    // 只在这一条出现时执行（文字从普通话换成方言时不重播）
  }, []);

  // 方言语音比提示晚就绪（晚点安抚、推后接站、本程结束）：出现时读的是普通话原文，
  // 语音就绪后、长辈还没点“知道了”时，自动用方言再播一次（需求 15.1、15.5、18.7）
  const spokeUrl = useRef(Boolean(alert.speech.url));
  useEffect(() => {
    if (!alert.speech.url || spokeUrl.current) return;
    spokeUrl.current = true;
    if (phase === 'idle') speak();
    // 只看语音地址从无到有的那一次
  }, [alert.speech.url]);

  const ack = () => {
    if (phase === 'ok') return;
    setPhase('ok');
    if (isMine()) stopAudio();
    const started = Date.now();
    const close = () => setTimeout(() => onDone(alertRef.current), Math.max(0, OK_SHOW_MS - (Date.now() - started)));
    const a = alertRef.current;
    if (a.source !== 'reminder') {
      close();
      return;
    }
    api
      .post('/api/elder/action', { action: 'ack', reminderId: a.id }, { timeoutMs: ACK_TIMEOUT_MS })
      .then(
        () => true,
        (err: unknown) => ackSettled(err),
      )
      .then((ok) => {
        if (!ok) {
          setPhase('failed');
          return;
        }
        void getStateSync().refresh();
        close();
      });
  };

  return (
    <div
      className={`ax-layer ax-${alert.source}`}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
    >
      <header className="ax-head">
        <AlertIconSvg icon={alert.icon} />
        <h1 id={titleId} className="ax-title">
          {alert.title}
        </h1>
      </header>
      <div id={bodyId} className="ax-body">
        {alert.lines.map((line, i) => (
          <p key={i}>
            {keyParts(line).map((part, j) =>
              part.key ? (
                <strong key={j} className="ax-key">
                  {part.text}
                </strong>
              ) : (
                part.text
              ),
            )}
          </p>
        ))}
      </div>
      {phase === 'failed' ? (
        <p className="e-error" role="alert">
          没有成功，请再点一次
        </p>
      ) : null}
      <div className="ax-actions">
        <button
          ref={okRef}
          type="button"
          className={`e-btn e-btn-primary${phase === 'ok' ? ' is-pending' : ''}`}
          aria-disabled={phase === 'ok'}
          onClick={ack}
        >
          {phase === 'ok' ? (
            <>
              <CheckIcon />
              好的
            </>
          ) : (
            '知道了'
          )}
        </button>
        {audio.needsUnlock ? <SoundUnlockButton onClick={() => audio.unlock()} /> : null}
        {/* 正在播这一条时换成“跳过”：只停语音，卡片一直留到点“知道了” */}
        <ReplayButton onClick={speak} speaking={audio.current?.item.key === alert.speech.key} onSkip={stopAudio} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 顶部图标（装饰用，旁边有类型文字）
// ---------------------------------------------------------------------------

const svgProps = {
  'aria-hidden': true,
  focusable: false,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  viewBox: '0 0 24 24',
} as const;

function AlertIconSvg({ icon }: { icon: AlertIcon }) {
  switch (icon) {
    case 'bell':
      return (
        <svg className="ax-icon" {...svgProps}>
          <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z" />
          <path d="M10 21h4" />
        </svg>
      );
    case 'clock':
      return (
        <svg className="ax-icon" {...svgProps}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3 2" />
        </svg>
      );
    case 'check':
      return (
        <svg className="ax-icon" {...svgProps} strokeWidth={2.6}>
          <circle cx="12" cy="12" r="8.5" strokeWidth={2} />
          <path d="m8 12.3 2.8 2.8L16.2 9.5" />
        </svg>
      );
  }
}
