// 语音留言（需求 9.1）：按住录音（最长 30 秒，显示时长和音量动画），松开结束；录完可试听和重录。
// 上传在送出时进行（见 SendCard），这里只产出 16kHz WAV Blob；blob: 地址由持有录音的 SendCard 释放。
// 非 https 页面不能录音，提示打开 https 地址。
import { useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { playAudio, stopAudio, useRecorder, wavDurationSec } from '../../common';
import { secondsText, VOICE_MAX_SEC, VOICE_MIN_SEC } from './logic';

export interface VoiceClip {
  blob: Blob;
  /** 试听用的 blob: 地址 */
  objectUrl: string;
  durationSec: number;
}

export interface VoiceRecorderProps {
  clip?: VoiceClip;
  onChange: (clip: VoiceClip | undefined) => void;
  disabled?: boolean;
}

/** 音量动画五根竖条的相对高度 */
const BARS = [0.55, 0.85, 1, 0.75, 0.5];

export function VoiceRecorder({ clip, onChange, disabled }: VoiceRecorderProps) {
  const [hint, setHint] = useState<string | undefined>(undefined);
  const [playing, setPlaying] = useState(false);
  /** 本次按下已开始录音、还没结束 */
  const activeRef = useRef(false);
  const finishingRef = useRef(false);
  const finishRef = useRef<() => Promise<void>>(async () => undefined);
  const descId = useId();

  const rec = useRecorder({
    maxSec: VOICE_MAX_SEC,
    onLimit: () => {
      setHint(`已录满 ${VOICE_MAX_SEC} 秒，自动结束`);
      void finishRef.current();
    },
  });

  const finish = async () => {
    if (!activeRef.current || finishingRef.current) return;
    finishingRef.current = true;
    activeRef.current = false;
    try {
      const blob = await rec.stop();
      const sec = wavDurationSec(blob.size);
      if (sec < VOICE_MIN_SEC) {
        setHint('说得太短了，请按住按钮多说一会儿');
        return;
      }
      onChange({ blob, objectUrl: URL.createObjectURL(blob), durationSec: Math.min(sec, VOICE_MAX_SEC) });
    } catch {
      // 原因在 rec.error 中显示
    } finally {
      finishingRef.current = false;
    }
  };
  finishRef.current = finish;

  const begin = async () => {
    if (disabled || rec.unsupported || activeRef.current || finishingRef.current) return;
    stopAudio();
    setPlaying(false);
    setHint(undefined);
    activeRef.current = true;
    const ok = await rec.start();
    if (!ok) activeRef.current = false;
  };

  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 不支持时松开在按钮外也能由 pointercancel 结束
    }
    void begin();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault();
      void begin();
    }
  };

  const onKeyUp = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      void finish();
    }
  };

  const preview = async () => {
    if (!clip) return;
    if (playing) {
      stopAudio();
      setPlaying(false);
      return;
    }
    setPlaying(true);
    try {
      await playAudio(clip.objectUrl, { interrupt: true });
    } finally {
      setPlaying(false);
    }
  };

  const redo = () => {
    stopAudio();
    setPlaying(false);
    setHint(undefined);
    onChange(undefined);
  };

  if (rec.unsupported) {
    const u = rec.unsupported;
    return (
      <div className="cf-voice cf-voice-blocked" role="note">
        <p>{u.code === 'insecure' ? '录音需要用 https 打开本页面。' : u.message}</p>
        {u.code === 'insecure' && u.httpsUrl ? (
          <a className="cx-btn cx-btn-sm cx-btn-ghost cf-https-link" href={u.httpsUrl}>
            用 https 打开本页
          </a>
        ) : null}
        <p className="cx-muted">也可以改用文字留言。</p>
      </div>
    );
  }

  if (clip) {
    return (
      <div className="cf-voice">
        <div className="cf-clip">
          <button
            type="button"
            className="cf-clip-play"
            onClick={preview}
            disabled={disabled}
            aria-label={playing ? '停止试听' : `试听语音留言，${Math.max(1, Math.round(clip.durationSec))} 秒`}
          >
            <span className={`cf-play-icon${playing ? ' is-playing' : ''}`} aria-hidden="true" />
            <span aria-hidden="true">{playing ? '停止' : '试听'}</span>
          </button>
          <span className="cf-clip-wave" aria-hidden="true">
            {Array.from({ length: 14 }, (_, i) => (
              <i key={i} style={{ height: `${30 + ((i * 37) % 60)}%` }} />
            ))}
          </span>
          <span className="cf-clip-len">{secondsText(clip.durationSec)}</span>
        </div>
        <button type="button" className="cx-btn cx-btn-sm cx-btn-ghost" onClick={redo} disabled={disabled}>
          重录
        </button>
      </div>
    );
  }

  const level = rec.recording ? rec.level : 0;
  return (
    <div className="cf-voice">
      <button
        type="button"
        className={`cf-hold${rec.recording ? ' is-recording' : ''}`}
        onPointerDown={onPointerDown}
        onPointerUp={() => void finish()}
        onPointerCancel={() => void finish()}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onContextMenu={(e) => e.preventDefault()}
        disabled={disabled}
        aria-pressed={rec.recording}
        aria-describedby={descId}
      >
        <span className="cf-hold-mic" aria-hidden="true">
          <svg viewBox="0 0 24 24" focusable="false">
            <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
            <path d="M6 11a6 6 0 0 0 12 0M12 17v4M9 21h6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        </span>
        <span>{rec.recording ? '松开结束' : '按住录音'}</span>
      </button>
      <div className="cf-rec-status">
        {rec.recording ? (
          <>
            <span className="cf-level" aria-hidden="true">
              {BARS.map((b, i) => (
                <i key={i} style={{ transform: `scaleY(${0.15 + Math.min(1, level * 1.4) * b * 0.85})` }} />
              ))}
            </span>
            <span className="cf-rec-time" role="timer" aria-label={`已录 ${Math.floor(rec.durationSec)} 秒`}>
              {secondsText(rec.durationSec)} / {secondsText(VOICE_MAX_SEC)}
            </span>
          </>
        ) : null}
        <span className={rec.recording ? 'sr-only' : 'cx-muted'} id={descId}>
          按住按钮说话，松开结束，最长 {VOICE_MAX_SEC} 秒
        </span>
      </div>
      {hint ? (
        <p className="cf-hint" role="status">
          {hint}
        </p>
      ) : null}
      {rec.error ? (
        <p className="cx-error-text" role="alert">
          {rec.error.code === 'insecure' && rec.error.httpsUrl ? (
            <>
              录音需要用 https 打开本页面：<a href={rec.error.httpsUrl}>{rec.error.httpsUrl}</a>
            </>
          ) : (
            rec.error.message
          )}
        </p>
      ) : null}
    </div>
  );
}
