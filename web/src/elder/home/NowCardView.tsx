// 现在卡片（需求 11.2、11.3、11.5、14.1、17.1）：标题和右上角的“全部行程”小入口、不超过 2 行大字、
// 晚点时的一句提示、几项关键信息（≥ 32px），底部“听听怎么走”，播报时可暂停、继续。
import type { NowCardInfo } from '../../../../shared/now-card';
import { useAudioQueue } from '../../common';
import { PlaybackButton, SoundUnlockButton } from '../parts';
import { AlertIcon } from './icons';
import type { HomeCard } from './logic';

export interface NowCardViewProps {
  card: HomeCard;
  /** 大字（fitCard 取舍后的） */
  lines: string[];
  keyInfo: NowCardInfo[];
  /** 晚点提示（一句） */
  notice?: string;
  /** 这张卡片的语音标识，避免暂停其他页面的播报。 */
  speechKey: string;
  preparing?: boolean;
  onReplay: () => void;
  onShowDays: () => void;
}

export function NowCardView({ card, lines, keyInfo, notice, speechKey, preparing, onReplay, onShowDays }: NowCardViewProps) {
  const audio = useAudioQueue();
  const [focus, ...details] = keyInfo;
  const step = /^第\s*(\d+)\s*步[：:]\s*(.+)$/.exec(card.title);
  // 时间独立放大后正文去重，车次/人名仍保留在完整句子中，避免破坏语意；语音始终使用完整原文。
  const displayLines = lines.map((line) => focus && /时间|时刻/.test(focus.label) && line.includes(focus.value)
    ? line.replace(focus.value, '').replace(/\s+/g, ' ').replace(/，\s+/g, '，').trim()
    : line);
  return (
    <section className="e-home-card" aria-labelledby="e-home-card-title">
      <div className="e-home-card-head">
        <div className="e-home-card-heading">
          {step ? <p className="e-home-step">现在 · 第 {step[1]} 步</p> : null}
          <h1 id="e-home-card-title" className="e-home-card-title">{step ? step[2] : card.title}</h1>
        </div>
        <button type="button" className="e-home-days" aria-label="全部行程" onClick={onShowDays}>
          <span>全部</span>
          <span>行程</span>
        </button>
      </div>
      {focus ? (
        <div className="e-home-focus" data-compact={focus.value.length > 7}>
          <strong>{focus.value}</strong>
          <span>{focus.label}</span>
        </div>
      ) : null}
      {displayLines.map((line, i) => (
        <p key={i} className="e-home-line">
          {line}
        </p>
      ))}
      {notice ? (
        <p className="e-home-notice">
          <AlertIcon />
          <span>{notice}</span>
        </p>
      ) : null}
      {details.length > 0 ? (
        <dl className="e-home-info">
          {details.map((info) => (
            <div key={info.label} className="e-home-info-row">
              <dt>{info.label}</dt>
              <dd>{info.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="e-home-card-foot">
        {audio.needsUnlock ? (
          <SoundUnlockButton onClick={() => audio.unlock()} />
        ) : (
          <PlaybackButton label="听听怎么走" speechKey={speechKey} preparing={preparing} onReplay={onReplay} />
        )}
      </div>
    </section>
  );
}
