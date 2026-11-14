// 长辈端各页面共用的小部件：整屏布局、次要按钮（再听一遍、点一下开启声音）、正在播报的提示和图标。
// 样式见 elder.css（e- 前缀）。
import type { ReactNode } from 'react';
import { stopAudio, useAudioQueue, useNowPlaying } from '../common';

export interface ElderScreenProps {
  /** 读屏软件读出的页面名称 */
  label: string;
  /** 页面主体：一两句大字，在可用空间内垂直居中 */
  children: ReactNode;
  /** 底部固定位置的按钮（主按钮在上，次要按钮在下） */
  actions?: ReactNode;
  className?: string;
  brand?: boolean;
}

/** 整屏布局：主体居中，按钮固定在底部（需求 26.5、26.6） */
export function ElderScreen({ label, children, actions, className, brand = false }: ElderScreenProps) {
  return (
    <main className={`e-screen${className ? ` ${className}` : ''}`} aria-label={label}>
      {brand ? <ElderBrand /> : null}
      <div className="e-screen-body">{children}</div>
      {actions ? <div className="e-screen-actions">{actions}</div> : null}
    </main>
  );
}

/** 轻量品牌页眉，不占用核心任务卡的阅读空间。 */
export function ElderBrand() {
  return (
    <header className="e-brand">
      <svg className="e-brand-mark" viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <path d="M16 3C19 11 21 13 29 16C21 19 19 21 16 29C13 21 11 19 3 16C11 13 13 11 16 3Z" fill="currentColor" />
        <circle cx="16" cy="16" r="3" fill="var(--e-yellow)" />
      </svg>
      <span className="e-brand-name">孝行</span>
      <span className="e-brand-note">一路安心</span>
    </header>
  );
}

/** 信件与位置等状态的统一插画：真实矢量图标、杏黄火花和绿色叶片。 */
export function ElderScene({ children }: { children: ReactNode }) {
  return (
    <div className="e-scene" aria-hidden="true">
      {children}
      <svg className="e-scene-spark" viewBox="0 0 40 40" fill="currentColor">
        <path d="m20 0 4.5 12 11-6.5L29 17l11 3-12 4.5 6.5 11L23 29l-3 11-4.5-12-11 6.5L11 23 0 20l12-4.5-6.5-11L17 11Z" />
      </svg>
    </div>
  );
}

export interface ReplayButtonProps {
  /** 点击未播放状态的按钮，重新播放当前内容 */
  onClick: () => void;
  /** 未播放时的文字；首页保留“听听怎么走”，其他页面默认“再听一遍” */
  label?: string;
  /** 这一屏的语音正在播；不传时看播放队列里有没有正在播的 */
  speaking?: boolean;
  /** 点“跳过”：默认停止播放（也取消浏览器朗读） */
  onSkip?: () => void;
}

/** 播报时同一按钮显示“跳过”，停止后恢复原文案；可访问名称直接来自可见文字。 */
export function ReplayButton({ onClick, label = '再听一遍', speaking, onSkip }: ReplayButtonProps) {
  const now = useNowPlaying();
  const active = speaking ?? now !== undefined;
  return (
    <button
      type="button"
      className={`e-btn e-btn-secondary${active ? ' e-btn-skip' : ''}`}
      onClick={active ? (onSkip ?? stopAudio) : onClick}
    >
      {active ? <SkipIcon /> : <SpeakerIcon />}
      {active ? '跳过' : label}
    </button>
  );
}

/** 当前段落的播放控制：暂停保留播放位置，继续不会重新开始或跳到下一段。 */
export function PlaybackButton({ speechKey, onReplay, label = '再听一遍', preparing = false }: {
  speechKey?: string;
  onReplay: () => void;
  label?: string;
  preparing?: boolean;
}) {
  const audio = useAudioQueue();
  const current = audio.current?.item.key === speechKey ? audio.current : undefined;
  const failed = !current && audio.last?.key === speechKey && audio.lastOutcome === 'failed';
  const text = preparing ? '请稍等' : current ? (current.paused ? '继续' : '暂停') : failed ? '重新播放' : label;
  return (
    <button type="button" className="e-btn e-btn-secondary e-btn-playback"
      disabled={preparing} aria-busy={preparing}
      onClick={current ? (current.paused ? audio.resume : audio.pause) : onReplay}>
      {current ? (current.paused ? <PlayIcon /> : <PauseIcon />) : <SpeakerIcon />}
      {text}
    </button>
  );
}

/** “点一下开启声音”：浏览器拦住了自动播放时显示 */
export function SoundUnlockButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="e-btn e-btn-secondary e-btn-sound" aria-label="点一下开启声音" onClick={onClick}>
      <SpeakerIcon />
      点一下开启声音
    </button>
  );
}

/** 正在播报时显示“正在说…”（同时有图标和文字，不只靠颜色） */
export function SpeakingHint({ active }: { active: boolean }) {
  return (
    <p className="e-speaking" role="status" aria-live="polite">
      {active ? (
        <>
          <SpeakerIcon />
          正在说…
        </>
      ) : null}
    </p>
  );
}

// ---------------------------------------------------------------------------
// 图标（装饰用，旁边都有文字，对读屏软件隐藏）
// ---------------------------------------------------------------------------

const svgProps = {
  'aria-hidden': true,
  focusable: false,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2.2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  viewBox: '0 0 24 24',
} as const;

export function SpeakerIcon() {
  return (
    <svg className="e-icon" {...svgProps}>
      <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor" />
      <path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" />
    </svg>
  );
}

export function PauseIcon() {
  return <svg className="e-icon" {...svgProps}><path d="M8 5v14M16 5v14" strokeWidth={4} /></svg>;
}

export function PlayIcon() {
  return <svg className="e-icon" {...svgProps}><path d="m7 4 13 8-13 8z" fill="currentColor" /></svg>;
}

/** 跳过：向右的三角和竖线 */
export function SkipIcon() {
  return (
    <svg className="e-icon" {...svgProps}>
      <path d="M5.5 5.5 15 12l-9.5 6.5z" fill="currentColor" />
      <path d="M18.5 5.5v13" strokeWidth={2.6} />
    </svg>
  );
}

export function LetterIcon({ className = 'e-hero-icon' }: { className?: string }) {
  return (
    <svg className={className} {...svgProps} strokeWidth={1.6}>
      <rect x="3" y="5.5" width="18" height="13" rx="2" />
      <path d="m3.5 7 8.5 6.5L20.5 7" />
    </svg>
  );
}

export function PinIcon() {
  return (
    <svg className="e-hero-icon" {...svgProps} strokeWidth={1.6}>
      <path d="M12 21s-6.5-6.2-6.5-11.2a6.5 6.5 0 0 1 13 0C18.5 14.8 12 21 12 21z" />
      <circle cx="12" cy="9.8" r="2.4" />
    </svg>
  );
}

export function CheckIcon() {
  return (
    <svg className="e-icon" {...svgProps} strokeWidth={3}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

export function CrossIcon() {
  return (
    <svg className="e-icon" {...svgProps} strokeWidth={3}>
      <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
    </svg>
  );
}
