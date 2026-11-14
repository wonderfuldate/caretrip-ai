// 每日行程（需求 3.3、3.7）：每天一个可展开的条目，标题是日期和当天主题；展开后是时间段列表：
// 时间、类型标签（景点、用餐、休息、吃药…）、景点名或安排、代步设施（如缆车）、步行强度、门票优惠和往返酒店的当地交通。
// 第一天默认展开；方案更新后有变化的日子自动展开并标“已更新”。
import type { DayPlan } from '../../../../shared/types';
import { dateLabel } from '../../../../shared/text';
import { UpdatedChip } from './PlanCard';
import { localTransportText, SLOT_KIND_NAMES, slotTimeText, WALK_LEVEL_NAMES } from './logic';

export interface PlanDaysProps {
  days: readonly DayPlan[];
  changedDays: readonly string[];
}

export function PlanDays({ days, changedDays }: PlanDaysProps) {
  if (days.length === 0) return null;
  return (
    <section className="pl-sec" aria-labelledby="pl-days-title">
      <h3 className="pl-sec-title" id="pl-days-title">
        每日行程 <span className="cx-card-sub">共 {days.length} 天</span>
      </h3>
      <div className="pl-days">
        {days.map((d, i) => {
          const changed = changedDays.includes(d.date);
          return (
            <details key={d.date} className={`pl-day${changed ? ' is-changed' : ''}`} open={i === 0 || changed}>
              <summary className="pl-day-sum">
                <span className="pl-day-date">{dateLabel(d.date)}</span>
                <span className="pl-day-title">{d.title}</span>
                <UpdatedChip show={changed} />
              </summary>
              <ol className="pl-slots">
                {d.slots.map((s, j) => {
                  const title = s.attractionName ?? s.text;
                  const showText = s.attractionName !== undefined && s.text.trim() !== '' && s.text !== s.attractionName;
                  const tags = [
                    ...(s.aids ?? []).map((a) => `代步：${a}`),
                    ...(s.walkLevel ? [WALK_LEVEL_NAMES[s.walkLevel]] : []),
                    ...(s.ticketNote ? [`门票：${s.ticketNote}`] : []),
                  ];
                  return (
                    <li key={`${s.start}-${j}`} className={`pl-slot is-${s.kind}`}>
                      <span className="pl-slot-time">{slotTimeText(s)}</span>
                      <div className="pl-slot-main">
                        <p className="pl-slot-title">
                          <span className={`pl-kind is-${s.kind}`}>{SLOT_KIND_NAMES[s.kind] ?? s.kind}</span>
                          {title}
                        </p>
                        {showText ? <p className="pl-slot-text">{s.text}</p> : null}
                        {tags.length > 0 ? (
                          <ul className="pl-chips">
                            {tags.map((t) => (
                              <li key={t} className={`cx-chip${t.startsWith('代步') ? '' : ' cx-chip-gray'}`}>
                                {t}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {s.localTransport ? (
                          <p className="pl-slot-text">从酒店过去：{localTransportText(s.localTransport)}</p>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </details>
          );
        })}
      </div>
    </section>
  );
}
