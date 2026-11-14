// 求助流程里的“按住说”（长辈，需求 16.3）和“按住说普通话”（工作人员，需求 16.4）：按住录音，松开就发送。
// - 按下时立即显示“正在听，说完松开”，并停掉正在播的语音；不到 0.5 秒当作误触，按钮上提示“要按住不放再说”；
// - 服务端识别配置为 browser 时，按住的同时用浏览器识别（recognitionLang），松开后把文字和录音一起交给调用方；
// - 录不了音（不是 https、没有权限、没有麦克风）时调用 onBlocked，由调用方隐藏按钮；其他录音失败调用 onFailed。
// 最长 30 秒，录满自动发送。样式见 help.css（.e-help-hold）。
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  startBrowserRecognition,
  stopAudio,
  useRecorder,
  wavDurationSec,
  type RecognitionSession,
  type RecorderError,
  type SpeechLang,
} from '../../common';
import { HELP_TEXT, HOLD_HINT_MS, isAccidentalHold, isRecordingBlocked, RECOGNITION_WAIT_MS, settleWithin } from './logic';

export interface RecordedClip {
  /** 16kHz 单声道 WAV */
  audio: Blob;
  /** 浏览器识别出的文字（服务端识别配置为 browser 时） */
  text?: string;
}

export interface HoldToRecordProps {
  /** 按钮文字，也是读屏软件读出的名称 */
  label: string;
  /** 浏览器识别用的语言：长辈用方言，工作人员用普通话 */
  recognitionLang: SpeechLang;
  /** 服务端识别配置为 browser：按住时同时用浏览器识别 */
  browserAsr: boolean;
  /** 正在处理上一次的录音：按钮显示 busyLabel，按下不响应 */
  busy?: boolean;
  busyLabel?: string;
  onRecorded: (clip: RecordedClip) => void;
  onBlocked: (err: RecorderError) => void;
  onFailed: () => void;
}

function MicIcon() {
  return (
    <svg
      className="e-icon"
      aria-hidden
      focusable={false}
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
    >
      <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" />
    </svg>
  );
}

export function HoldToRecord(props: HoldToRecordProps) {
  const { label, recognitionLang, browserAsr, busy = false, busyLabel } = props;
  const propsRef = useRef(props);
  propsRef.current = props;
  const [tooShort, setTooShort] = useState(false);
  /** 已松开，正在收尾（取录音、等浏览器识别结果），还没交给调用方 */
  const [sending, setSending] = useState(false);
  /** 本次按下还没结束 */
  const activeRef = useRef(false);
  const startedAtRef = useRef(0);
  const sessionRef = useRef<RecognitionSession | undefined>(undefined);
  const hintTimer = useRef<ReturnType<typeof setTimeout>>();
  const finishRef = useRef<() => Promise<void>>(async () => undefined);
  const rec = useRecorder({ onLimit: () => void finishRef.current() });

  useEffect(
    () => () => {
      clearTimeout(hintTimer.current);
      sessionRef.current?.abort();
    },
    [],
  );

  // 录音出错：录不了的告诉调用方隐藏按钮，其他的提示再试一次
  useEffect(() => {
    const err = rec.error;
    if (!err) return;
    activeRef.current = false;
    sessionRef.current?.abort();
    sessionRef.current = undefined;
    if (isRecordingBlocked(err.code)) propsRef.current.onBlocked(err);
    else propsRef.current.onFailed();
  }, [rec.error]);

  const flashTooShort = () => {
    clearTimeout(hintTimer.current);
    setTooShort(true);
    hintTimer.current = setTimeout(() => setTooShort(false), HOLD_HINT_MS);
  };

  const begin = () => {
    if (busy || sending || activeRef.current) return;
    stopAudio();
    clearTimeout(hintTimer.current);
    setTooShort(false);
    activeRef.current = true;
    startedAtRef.current = Date.now();
    const session = browserAsr ? startBrowserRecognition(recognitionLang) : undefined;
    // 浏览器识别出错（如没有授权）不影响录音：结果当作没有文字，由服务端识别；先挂上处理，避免未处理的拒绝
    session?.result.catch(() => undefined);
    sessionRef.current = session;
    // 失败时原因在 rec.error 中，由上面的 effect 处理
    void rec.start();
  };

  const finish = async () => {
    if (!activeRef.current) return;
    activeRef.current = false;
    const session = sessionRef.current;
    sessionRef.current = undefined;
    if (isAccidentalHold(Date.now() - startedAtRef.current)) {
      rec.cancel();
      session?.abort();
      flashTooShort();
      return;
    }
    session?.stop();
    // 松开后立即显示“请稍等”（取录音最多 0.3 秒，等浏览器识别最多 4 秒）
    setSending(true);
    try {
      let audio: Blob;
      try {
        audio = await rec.stop();
      } catch {
        session?.abort();
        return;
      }
      // 第一次使用时等待授权，实际录到的可能很短
      if (isAccidentalHold(wavDurationSec(audio.size) * 1000)) {
        session?.abort();
        flashTooShort();
        return;
      }
      const text = session ? await settleWithin(session.result, RECOGNITION_WAIT_MS) : undefined;
      propsRef.current.onRecorded({ audio, ...(text ? { text } : {}) });
    } finally {
      setSending(false);
    }
  };
  finishRef.current = finish;

  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 不支持时松开在按钮外也能由 pointercancel 结束
    }
    begin();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault();
      begin();
    }
  };

  const onKeyUp = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      void finish();
    }
  };

  const waiting = busy || sending;
  const text = waiting
    ? (busyLabel ?? HELP_TEXT.loading)
    : rec.recording
      ? HELP_TEXT.listening
      : tooShort
        ? HELP_TEXT.tooShort
        : label;
  return (
    <button
      type="button"
      className={`e-btn e-help-hold${rec.recording ? ' is-holding' : ''}${waiting ? ' is-pending' : ''}`}
      aria-label={label}
      aria-pressed={rec.recording}
      aria-disabled={waiting}
      aria-busy={waiting}
      onPointerDown={onPointerDown}
      onPointerUp={() => void finish()}
      onPointerCancel={() => void finish()}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
    >
      {waiting ? null : <MicIcon />}
      <span aria-live="polite">{text}</span>
    </button>
  );
}
