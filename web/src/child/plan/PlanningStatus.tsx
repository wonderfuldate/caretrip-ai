// 规划进行中的进度气泡（需求 3.1）：本轮标题、逐条显示正在做的事（如 正在查高铁、正在挑选适老酒店），
// 还没有进度时显示“AI 正在查车次、酒店和景点…”；附动画和已等待秒数（一轮要 30～40 秒）。
// 秒数每秒变化，对读屏软件隐藏，避免反复播报；新出现的进度步骤会随对话记录（role="log"）播报。
import { useEffect, useMemo, useState } from 'react';
import type { PlanningState } from '../../../../shared/types';
import { getStateSync } from '../../common';
import { AiAvatar } from './ChatList';
import { DEFAULT_PROGRESS_TEXT, elapsedSec, PLANNING_TITLES, progressSteps, turnRealStartMs } from './logic';

export interface PlanningStatusProps {
  planning: PlanningState;
  /** 演示时钟倍速（换算已等待的真实时间） */
  speed: number;
}

export function PlanningStatus({ planning, speed }: PlanningStatusProps) {
  // 按本轮编号记下开始的真实时间：只在换了一轮时重新换算，之后时钟跳转也不影响
  const startMs = useMemo(() => turnRealStartMs(planning.startedAt, getStateSync().demoNowMs(), speed, Date.now()), [planning.turnId]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const steps = progressSteps(planning.progress);
  const sec = elapsedSec(startMs, now);
  return (
    <li className="pl-msg is-ai">
      <AiAvatar />
      <div className="pl-bubble pl-progress">
        <p className="pl-progress-title">
          <span className="pl-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {PLANNING_TITLES[planning.kind]}
        </p>
        <ol className="pl-steps">
          {steps.length === 0 ? (
            <li className="pl-step is-active">{DEFAULT_PROGRESS_TEXT}</li>
          ) : (
            steps.map((s) => (
              <li key={s.text} className={`pl-step is-${s.state}`}>
                {s.text}
                {s.state === 'done' ? <span className="sr-only">（已完成）</span> : null}
              </li>
            ))
          )}
        </ol>
        <p className="pl-progress-time" aria-hidden="true">
          已等待 {sec} 秒 · 一轮大约 30～40 秒
        </p>
      </div>
    </li>
  );
}
