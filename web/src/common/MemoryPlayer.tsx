// 回忆短片播放器（任务 13.2；需求 23.1～23.3），子女端和长辈端共用：
// - 整屏（position: fixed，以手机画框为准），照片铺满，CSS 缓慢推拉（Ken Burns），场景之间淡入淡出；
// - 底部日期地点小标签和大字字幕：子女端普通话，长辈端方言；
// - 按场景顺序播放旁白（key 前缀 memory:），没有语音的场景用浏览器朗读；停留满 durationMs 且语音播完后切下一张；
// - 子女端按钮：播放/暂停、重播、关闭；长辈端只有两个大按钮：播放中“跳过”（播完为“再看一遍”）、“回到首页”。关闭时停掉 memory: 的语音。
import './memory.css';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { MemoryReel } from '../../../shared/types';
import type { SpeechLang } from './browserSpeech';
import {
  captionOf,
  kenBurnsOf,
  MEMORY_FADE_MS,
  MEMORY_SPEECH_PREFIX,
  MEMORY_TEXT,
  memorySpeechOf,
  shouldAdvance,
  type MemorySide,
} from './memory';
import { getAudioQueue, playAudio, stopAudio } from './useAudio';

/** 停掉回忆短片自己的语音（正在播的，或被浏览器拦住、等着点一下再播的） */
export function stopMemorySpeech(): void {
  const v = getAudioQueue().getView();
  const key = v.current?.item.key ?? (v.needsUnlock ? v.last?.key : undefined);
  if (key?.startsWith(MEMORY_SPEECH_PREFIX)) stopAudio();
}

export interface MemoryPlayerProps {
  reel: MemoryReel;
  side: MemorySide;
  /** 浏览器朗读用的语言 */
  lang: SpeechLang;
  onClose: () => void;
}

const TICK_MS = 200;

export function MemoryPlayer({ reel, side, lang, onClose }: MemoryPlayerProps) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [ended, setEnded] = useState(false);
  /** 每次重播或继续播放加一：重新开始当前场景的计时、动画和语音 */
  const [run, setRun] = useState(0);
  const firstRef = useRef<HTMLButtonElement>(null);
  const scenes = reel.scenes;
  const scene = scenes[index]!;

  useEffect(() => {
    firstRef.current?.focus({ preventScroll: true });
    return () => stopMemorySpeech();
  }, []);

  useEffect(() => {
    if (!playing || ended) return;
    let alive = true;
    let audioDone = false;
    const startedAt = Date.now();
    void playAudio(memorySpeechOf(reel, index, scene, lang), { interrupt: true }).then(() => {
      audioDone = true;
    });
    const timer = setInterval(() => {
      if (!alive || !shouldAdvance(Date.now() - startedAt, scene.durationMs, audioDone)) return;
      alive = false;
      clearInterval(timer);
      if (index + 1 < scenes.length) setIndex(index + 1);
      else setEnded(true);
    }, TICK_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [reel.id, index, playing, ended, run]);

  const replay = () => {
    stopMemorySpeech();
    setIndex(0);
    setEnded(false);
    setPlaying(true);
    setRun((n) => n + 1);
  };
  const toggle = () => {
    if (ended) return replay();
    if (playing) {
      stopMemorySpeech();
      setPlaying(false);
    } else {
      setPlaying(true);
      setRun((n) => n + 1);
    }
  };
  const close = () => {
    stopMemorySpeech();
    onClose();
  };
  /** 跳过：停掉这一张的旁白，立即换下一张（最后一张时结束） */
  const skip = () => {
    stopMemorySpeech();
    if (index + 1 < scenes.length) setIndex(index + 1);
    else setEnded(true);
  };

  const caption = captionOf(scene, side);
  return (
    <div
      className={`mp-layer mp-${side}${playing && !ended ? '' : ' mp-paused'}`}
      role="dialog"
      aria-modal="true"
      aria-label={`回忆短片：${reel.title}`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
    >
      <div className="mp-stage" aria-hidden="true">
        {scenes.map((s, i) => {
          const k = kenBurnsOf(i);
          const style = {
            '--mp-from': `translate(${k.from.x}%, ${k.from.y}%) scale(${k.from.scale})`,
            '--mp-to': `translate(${k.to.x}%, ${k.to.y}%) scale(${k.to.scale})`,
            '--mp-dur': `${s.durationMs + MEMORY_FADE_MS}ms`,
            '--mp-fade': `${MEMORY_FADE_MS}ms`,
          } as CSSProperties;
          const active = i === index;
          return (
            <img
              key={active ? `${i}-${run}` : i}
              className={`mp-photo${active ? ' mp-active' : ''}`}
              src={s.photoUrl}
              alt=""
              style={style}
              loading={i <= index + 1 ? 'eager' : 'lazy'}
            />
          );
        })}
      </div>
      <div className="mp-shade" aria-hidden="true" />
      <p className="mp-title">{reel.title}</p>
      <div className="mp-bottom">
        <div className="mp-caption" aria-live="polite">
          <span className="mp-tag">
            {scene.dateLabel}
            {scene.place ? ` · ${scene.place}` : ''}
          </span>
          <p className="mp-text" lang={side === 'child' ? 'zh-CN' : undefined}>
            {caption}
          </p>
        </div>
        <div className="mp-dots" aria-label={`第 ${index + 1} 张，共 ${scenes.length} 张`}>
          {scenes.map((_, i) => (
            <span key={i} className={i === index ? 'mp-dot mp-dot-on' : i < index ? 'mp-dot mp-dot-done' : 'mp-dot'} />
          ))}
        </div>
        {side === 'child' ? (
          <div className="mp-actions">
            <button ref={firstRef} type="button" className="mp-btn mp-btn-primary" onClick={toggle}>
              {ended ? '重播' : playing ? '暂停' : '播放'}
            </button>
            <button type="button" className="mp-btn" onClick={replay}>
              重播
            </button>
            <button type="button" className="mp-btn" onClick={close}>
              关闭
            </button>
          </div>
        ) : (
          <div className="mp-actions mp-actions-elder">
            {/* 播放中这里是“跳过”（停掉旁白、换下一张），播完换成“再看一遍”；长辈端仍只有两个按钮 */}
            {ended ? (
              <button ref={firstRef} type="button" className="mp-big mp-big-primary" onClick={replay}>
                {MEMORY_TEXT.elderAgain}
              </button>
            ) : (
              <button ref={firstRef} type="button" className="mp-big" aria-label="跳过" onClick={skip}>
                跳过
              </button>
            )}
            <button type="button" className="mp-big" onClick={close}>
              {MEMORY_TEXT.elderHome}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
