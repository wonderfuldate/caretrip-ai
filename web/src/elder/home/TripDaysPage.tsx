// 全部行程（需求 11.5、26.6、26.7）：整屏页面，一次显示一天的大字卡片（日期、标题、方言文字），
// “听这一天”逐天播报；“上一天”“下一天”只用点击切换，不用滑动；顶部“回到首页”一步回到首页。
import { useEffect, useState } from 'react';
import type { TripCard } from '../../../../shared/types';
import { cancelAudio, playAudio, useAudioQueue, type SpeechLang } from '../../common';
import { PauseIcon, PlayIcon, SpeakerIcon } from '../parts';
import { ArrowIcon, HomeIcon } from './icons';
import { dayCardLines, dayCardSpeech, initialDayIndex } from './logic';

export interface TripDaysPageProps {
  tripCard: TripCard;
  /** 今天（演示时钟的日期 YYYY-MM-DD） */
  today: string;
  lang: SpeechLang;
  onClose: () => void;
}

export function TripDaysPage({ tripCard, today, lang, onClose }: TripDaysPageProps) {
  const days = tripCard.dayCards;
  const [index, setIndex] = useState(() => initialDayIndex(days, today));
  const i = Math.min(index, Math.max(0, days.length - 1));
  const day = days[i];
  const speech = day ? dayCardSpeech(day, lang) : undefined;
  const audio = useAudioQueue();
  const current = audio.current?.item.key === speech?.key ? audio.current : undefined;
  const listenLabel = current ? (current.paused ? '继续' : '暂停') : '听这一天';

  const speechKey = speech?.key;
  // 换天或离开时，取消这一天的播放（包括暂停中和等待解锁的语音）。
  useEffect(() => () => { if (speechKey) cancelAudio(speechKey); }, [speechKey]);

  const go = (next: number) => {
    if (speechKey) cancelAudio(speechKey);
    setIndex(next);
  };
  const close = () => {
    if (speechKey) cancelAudio(speechKey);
    onClose();
  };

  return (
    <main className="e-days" aria-label="全部行程">
      <button type="button" className="e-btn e-btn-secondary" aria-label="回到首页" onClick={close}>
        <HomeIcon />
        回到首页
      </button>
      <section className="e-days-card" aria-labelledby="e-days-title">
        {day ? (
          <>
            <p className="e-days-count">
              <span>{`第 ${i + 1} 天，共 ${days.length} 天`}</span>
              {day.date === today ? <span className="e-days-today">今天</span> : null}
            </p>
            <h1 id="e-days-title" className="e-days-title">
              {day.title}
            </h1>
            <div className="e-days-text">
              {dayCardLines(day).map((line, k) => (
                <p key={k}>{line}</p>
              ))}
            </div>
          </>
        ) : (
          <h1 id="e-days-title" className="e-days-title">
            还没有行程
          </h1>
        )}
      </section>
      {speech ? (
        // 暂停保留当前播放位置；继续时从原位置接着听这一天。
        <button
          type="button"
          className={`e-btn ${current ? 'e-btn-secondary' : 'e-btn-primary'} e-days-listen`}
          aria-label={listenLabel}
          onClick={current ? (current.paused ? audio.resume : audio.pause) : () => void playAudio(speech, { interrupt: true })}
        >
          {current ? (current.paused ? <PlayIcon /> : <PauseIcon />) : <SpeakerIcon />}
          {listenLabel}
        </button>
      ) : null}
      {days.length > 1 ? (
        <div className="e-days-nav">
          <button type="button" className="e-btn e-btn-secondary" aria-label="上一天" disabled={i === 0} onClick={() => go(i - 1)}>
            <ArrowIcon dir="left" />
            上一天
          </button>
          <button
            type="button"
            className="e-btn e-btn-secondary"
            aria-label="下一天"
            disabled={i >= days.length - 1}
            onClick={() => go(i + 1)}
          >
            下一天
            <ArrowIcon dir="right" />
          </button>
        </div>
      ) : null}
    </main>
  );
}
