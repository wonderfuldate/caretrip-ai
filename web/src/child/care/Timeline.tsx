// 看护面板的时间线（需求 14.7、18.1、18.2）：按日期分组，最新的在前；每条有时间、来源（图标加文字）和内容。
import { useState } from 'react';
import { isValidIso, timeOf } from '../../../../shared/time';
import type { TimelineEntry } from '../../../../shared/types';
import { SOURCE_ICONS } from './icons';
import { groupTimeline, sourceLabel, type TimelineSource } from './logic';

/** 默认显示最新的这么多条 */
export const TIMELINE_LIMIT = 15;

export function Timeline({ entries, today }: { entries: readonly TimelineEntry[]; today: string }) {
  const [showAll, setShowAll] = useState(false);
  const groups = groupTimeline(entries, today, showAll ? undefined : TIMELINE_LIMIT);
  const more = entries.length - TIMELINE_LIMIT;
  return (
    <section className="cx-card cc-timeline" aria-labelledby="cc-tl-title">
      <h2 className="cx-card-title" id="cc-tl-title">
        <span>时间线</span>
        <span className="cx-card-sub">最新的在上面</span>
      </h2>
      {entries.length === 0 ? (
        <p className="cx-muted">还没有动态</p>
      ) : (
        groups.map((g) => (
          <div key={g.date || 'unknown'} className="cc-tl-group">
            <h3 className="cc-tl-date">{g.label}</h3>
            <ol className="cc-tl-list">
              {g.entries.map((e) => {
                const src = (e.source in SOURCE_ICONS ? e.source : 'demo') as TimelineSource;
                return (
                  <li key={e.id} className={`cc-tl-item is-${src}`}>
                    <time className="cc-tl-time" dateTime={e.at}>
                      {isValidIso(e.at) ? timeOf(e.at) : e.at}
                    </time>
                    <div className="cc-tl-body">
                      <span className={`cc-src is-${src}`}>
                        {SOURCE_ICONS[src]}
                        <span>{sourceLabel(e.source)}</span>
                      </span>
                      <p className="cc-tl-text">{e.text}</p>
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        ))
      )}
      {more > 0 ? (
        <button type="button" className="cx-link cc-more" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
          {showAll ? '只看最新的' : `查看更早的 ${more} 条`}
        </button>
      ) : null}
    </section>
  );
}
