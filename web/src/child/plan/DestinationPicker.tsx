// AI 推荐的目的地（需求 3.5：孝心旅行选择“让 AI 推荐”时）：每个目的地一张卡片，选定后 POST /api/planner/destination，
// 服务端随即为这个目的地生成方案（返回 202）。
import { useState } from 'react';
import type { DestinationChoice } from '../../../../shared/types';
import { api } from '../../common';
import { AiAvatar } from './ChatList';
import { useAction } from './useAction';

export interface DestinationPickerProps {
  options: readonly DestinationChoice[];
  busy: boolean;
}

export function DestinationPicker({ options, busy }: DestinationPickerProps) {
  const action = useAction();
  const [picked, setPicked] = useState<string>();
  if (options.length === 0) return null;
  const choose = (city: string) => {
    setPicked(city);
    void action.run(() => api.post('/api/planner/destination', { city }));
  };
  return (
    <li className="pl-msg is-ai">
      <AiAvatar />
      <section className="pl-bubble pl-dests-body" aria-label="AI 推荐的目的地">
        <p className="pl-questions-head">
          推荐这几个地方，选一个就开始安排
          {busy ? <span className="cx-muted">AI 正在规划，稍等再选</span> : null}
        </p>
        <ul className="pl-dests">
          {options.map((o) => (
            <li key={o.city}>
              <button
                type="button"
                className="pl-dest"
                disabled={busy || action.pending}
                onClick={() => choose(o.city)}
              >
                <span className="pl-dest-city">{o.city}</span>
                <span className="pl-dest-reason">{o.reason}</span>
                <span className="pl-dest-go" aria-hidden="true">
                  {action.pending && picked === o.city ? '正在提交…' : '就去这里'}
                </span>
                <span className="sr-only">，选择{o.city}</span>
              </button>
            </li>
          ))}
        </ul>
        {action.error ? (
          <p className="cx-error-text" role="alert">
            {action.error}
          </p>
        ) : null}
      </section>
    </li>
  );
}
