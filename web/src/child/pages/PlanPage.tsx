// 对话规划页（任务 9.2；需求 3.1、3.7、4.3、5.11、6.1、6.7、7.1～7.4；design.md 组件 1、7）。
// 布局（从上到下）：
// - 吸顶方案条：当前合计和预算状态、“{爸妈}画像”入口、“查看方案”入口（方案更新后有小红点）；
// - 对话流：出行信息摘要 → 对话（子女右侧、AI 左侧，合计和预算句子高亮；出错提示旁有“重试”）
//   → 规划进度（进行中）→ AI 推荐的目的地 → 关怀追问卡片 → “确认方案，去下单”；
// - 底部输入栏：快捷短语 + 输入框（规划中不能发送，但可以先写）；
// - 抽屉：当前方案（总览、合计与预算、按天展开、费用明细）和长辈出行画像（来源、修改、删除）。
// 所有操作都发给服务端，结果随 WebSocket 快照更新；规划中（planning.busy）不能去确认页（见 view.ts 的 canShow）。
import '../plan/plan.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { formatYuan } from '../../../../shared/order';
import { monthDayText } from '../../../../shared/text';
import { eldersTitle } from '../../../../shared/trip-request';
import type { Plan } from '../../../../shared/types';
import { api } from '../../common';
import { CareQuestions } from '../plan/CareQuestions';
import { ChatInput } from '../plan/ChatInput';
import { ChatList } from '../plan/ChatList';
import { DestinationPicker } from '../plan/DestinationPicker';
import { DEFAULT_QUICK_PHRASES, diffPlans, quickPhrases, stableKey, type PlanChange } from '../plan/logic';
import { PlanBar } from '../plan/PlanBar';
import { PlanningStatus } from '../plan/PlanningStatus';
import { PlanSheet } from '../plan/PlanSheet';
import { ProfilePanel } from '../plan/ProfilePanel';
import { canShow, PACKAGE_NAMES, type ChildPageProps } from '../view';

// ---------------------------------------------------------------------------
// 演示故事里子女要说的话（GET /api/demo/sample，只读），用作快捷短语；取不到时用默认短语
// ---------------------------------------------------------------------------

interface StoryLines {
  origin?: string;
  destination?: string;
  childLines: string[];
}

let storyCache: StoryLines | undefined;

function useStoryLines(): StoryLines | undefined {
  const [story, setStory] = useState(storyCache);
  useEffect(() => {
    if (storyCache) return;
    let alive = true;
    api
      .get<{ request?: { origin?: unknown; destination?: unknown }; childLines?: unknown }>('/api/demo/sample')
      .then((r) => {
        const lines = Array.isArray(r.childLines) ? r.childLines.filter((l): l is string => typeof l === 'string') : [];
        storyCache = {
          ...(typeof r.request?.origin === 'string' ? { origin: r.request.origin } : {}),
          ...(typeof r.request?.destination === 'string' ? { destination: r.request.destination } : {}),
          childLines: lines,
        };
        if (alive) setStory(storyCache);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return story;
}

// ---------------------------------------------------------------------------
// 方案的变化：记下上一版，方案更新时算出变了哪些部分（需求 5.11、6.2）
// ---------------------------------------------------------------------------

function usePlanChange(plan: Plan | undefined, viewing: boolean): { change: PlanChange | undefined; unseen: boolean } {
  const key = useMemo(() => (plan ? stableKey(plan) : ''), [plan]);
  const last = useRef({ key, plan });
  const viewingRef = useRef(viewing);
  viewingRef.current = viewing;
  const [change, setChange] = useState<PlanChange>();
  const [unseen, setUnseen] = useState(false);

  // 只在方案内容变化时比较：plan 对象每次快照都是新的，key 相同就不算变化
  useEffect(() => {
    const prev = last.current;
    if (prev.key === key) return;
    last.current = { key, plan };
    setChange(diffPlans(prev.plan, plan));
    setUnseen(plan !== undefined && !viewingRef.current);
  }, [key]);

  useEffect(() => {
    if (viewing) setUnseen(false);
  }, [viewing]);

  return { change, unseen };
}

// ---------------------------------------------------------------------------
// 新消息、进度、追问出现时滚到对话末尾（滚动容器是 PhoneFrame 的 .pf-screen）
// ---------------------------------------------------------------------------

function useScrollToEnd(trigger: string) {
  const endRef = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  useEffect(() => {
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const behavior: ScrollBehavior = first.current || reduce ? 'auto' : 'smooth';
    first.current = false;
    // 等这一帧布局完成（也晚于骨架换页时的“回到顶部”）。只滚动画框内的 .pf-screen：
    // scrollIntoView 会连带滚动画框和整个窗口（电脑上窗口比画框矮时画框会被顶上去）
    const id = requestAnimationFrame(() => {
      const end = endRef.current;
      const screen = end?.closest('.pf-screen');
      if (screen) screen.scrollTo({ top: screen.scrollHeight, behavior });
      else end?.scrollIntoView({ block: 'end', behavior });
    });
    return () => cancelAnimationFrame(id);
  }, [trigger]);
  return endRef;
}

export function PlanPage({ state, nav }: ChildPageProps) {
  const request = state.request;
  const planning = state.planning;
  const busy = planning?.busy === true;
  const plan = state.plan;
  const elders = request?.elders ?? [];
  const [sheet, setSheet] = useState<'plan' | 'profile' | null>(null);
  const { change, unseen } = usePlanChange(plan, sheet === 'plan');
  const story = useStoryLines();

  const canRetry = !busy && planning?.error !== undefined;
  const destinationOptions = state.destinationOptions ?? [];
  const canConfirm = canShow('confirm', state);
  const confirm = () => {
    setSheet(null);
    nav.go('confirm');
  };

  const storyMatches =
    story !== undefined && request !== undefined && story.origin === request.origin && story.destination === request.destination;
  const phrases = quickPhrases(storyMatches ? [...story.childLines, ...DEFAULT_QUICK_PHRASES] : DEFAULT_QUICK_PHRASES, state.chat);

  const endRef = useScrollToEnd(
    [
      state.chat.length,
      busy ? 'busy' : 'idle',
      planning?.progress.length ?? 0,
      planning?.error ?? '',
      state.pendingQuestions.map((q) => q.id).join(','),
      destinationOptions.length,
      plan ? 'plan' : '',
    ].join('|'),
  );

  if (!request) {
    return (
      <div className="cx-center">
        <p>还没有出行信息</p>
        <button type="button" className="cx-btn" onClick={() => nav.go('form')}>
          去填写出行信息
        </button>
      </div>
    );
  }

  const showCta = plan !== undefined && !busy && state.pendingQuestions.length === 0 && destinationOptions.length === 0;
  const waiting = state.chat.length === 0 && !busy && !canRetry && !plan;

  return (
    <div className="pl-page">
      <PlanBar
        plan={plan}
        budget={request.budget}
        busy={busy}
        unseen={unseen}
        change={change}
        profileLabel={`${eldersTitle(elders)}画像`}
        profileCount={state.profile.length}
        onOpenPlan={() => setSheet('plan')}
        onOpenProfile={() => setSheet('profile')}
      />

      <div className="pl-flow">
        <section className="pl-trip" aria-label="出行信息">
          <p className="pl-trip-main">
            <strong>
              {PACKAGE_NAMES[request.packageType]} · {eldersTitle(elders)}
            </strong>
            <button type="button" className="cx-link" onClick={() => nav.go('form')}>
              修改信息
            </button>
          </p>
          <p className="pl-trip-sub">
            {request.origin} → {request.destination ?? '让 AI 推荐目的地'} · {monthDayText(request.departDate)}
            {request.returnDate ? ` 至 ${monthDayText(request.returnDate)}` : ''}
            {request.budget !== undefined ? ` · 预算 ${formatYuan(request.budget)} 元` : ''}
          </p>
          <p className="cx-demo-note">价格为演示数据</p>
        </section>

        <ChatList
          chat={state.chat}
          canRetry={canRetry}
          retryReason={planning?.error}
          heldAnswers={state.pendingQuestions.length === 0 ? (state.careBatch?.length ?? 0) : 0}
        >
          {waiting ? <li className="pl-msg is-note">等待 AI 开始规划…</li> : null}
          {busy && planning ? <PlanningStatus planning={planning} speed={state.clock.speed} /> : null}
          {destinationOptions.length > 0 ? <DestinationPicker options={destinationOptions} busy={busy} /> : null}
          <CareQuestions questions={state.pendingQuestions} elders={elders} busy={busy} retryPending={canRetry} />
          {showCta ? (
            <li className="pl-msg pl-cta">
              <p>对方案满意就可以下单了，也可以继续跟 AI 说想怎么改。</p>
              <div className="pl-cta-btns">
                <button type="button" className="cx-btn cx-btn-ghost" onClick={() => setSheet('plan')}>
                  查看方案
                </button>
                <button type="button" className="cx-btn" disabled={!canConfirm} onClick={confirm}>
                  确认方案，去下单
                </button>
              </div>
            </li>
          ) : null}
        </ChatList>
        <div ref={endRef} className="pl-end" aria-hidden="true" />
      </div>

      <ChatInput busy={busy} phrases={phrases} />

      {sheet === 'plan' && plan ? (
        <PlanSheet
          plan={plan}
          request={request}
          change={change}
          busy={busy}
          canConfirm={canConfirm}
          onConfirm={confirm}
          onClose={() => setSheet(null)}
        />
      ) : null}
      {sheet === 'profile' ? (
        <ProfilePanel profile={state.profile} elders={elders} planning={planning} onClose={() => setSheet(null)} />
      ) : null}
    </div>
  );
}
