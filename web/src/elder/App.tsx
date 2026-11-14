// 长辈端（/elder）的页面骨架（任务 10.1）：按 elderViewOf（view.ts）决定显示哪一页。
//   loading 请稍等 → waiting 等待页 → received 收到提示 → opening 打开流程（留言 → 概要 → 共享位置）→ home 首页。
// 打开流程的步骤记在本机（opening）；“打开”和“共享位置”的选择通过 POST /api/elder/action 写入演示状态，
// 刷新页面后由状态决定：已打开没选共享位置 → 问共享位置；选过 → 首页。
// 后续任务的接入位置：
// - 10.2 首页：替换 pages/HomePage.tsx（首页里的子页面，如全部行程，由 HomePage 自己管理或在这里加本机状态）；
// - 10.3 按住说话、10.4 求助：从首页进入，同上；
// - 10.5 整屏提醒、晚点安抚和本程结束：挂在下面的“整屏提醒层”位置，盖在所有页面之上（position: fixed 以画框为准）。
import './elder.css';
import { useEffect, useState, type ReactNode } from 'react';
import { api, getStateSync, stopAudio, useDemoState } from '../common';
import { AlertLayer } from './alerts/AlertLayer';
import { installChimeUnlock } from './chime';
import { HomePage } from './pages/HomePage';
import { ConsentPage, OpeningPage } from './pages/OpeningPage';
import { PushedPhotoAnswer } from './photo/PhotoAnswerScreen';
import { PushedMemory } from './PushedMemory';
import { ReceivedPage } from './pages/ReceivedPage';
import { LoadingPage, WaitingPage } from './pages/WaitingPage';
import {
  cardKeyOf,
  elderViewOf,
  firstOpeningStage,
  nextOpeningStage,
  openingSegment,
  receivedTitle,
  speechLangOf,
  type ElderLocal,
  type OpeningStage,
} from './view';

/** 长辈操作：成功后补拉一次快照（WebSocket 推送稍慢或断开时页面也能及时切换） */
async function elderAction(body: { action: 'open' } | { action: 'consent'; agree: boolean }): Promise<void> {
  await api.post('/api/elder/action', body);
  void getStateSync().refresh();
}

export function App() {
  const { state } = useDemoState();
  const [opening, setOpening] = useState<ElderLocal['opening']>(undefined);
  /** 拍照问路回答页上点了“去求助”的次数：变化时首页打开求助 */
  const [helpSeq, setHelpSeq] = useState(0);
  const view = elderViewOf(state, { opening });
  const card = state?.tripCard;

  useEffect(() => installChimeUnlock(), []);

  const goStage = (stage: OpeningStage | undefined) => {
    if (!card) return;
    setOpening(stage ? { cardKey: cardKeyOf(card), stage } : undefined);
  };

  const open = () => {
    if (!card) return;
    goStage(firstOpeningStage(card));
    // 打开失败也继续播放；选择共享位置时服务端会一并记为打开
    elderAction({ action: 'open' }).catch(() => undefined);
  };

  const choose = async (agree: boolean) => {
    stopAudio();
    await elderAction({ action: 'consent', agree });
  };

  let page: ReactNode;
  switch (view.kind) {
    case 'loading':
      page = <LoadingPage />;
      break;
    case 'waiting':
      page = <WaitingPage />;
      break;
    case 'received':
      page = <ReceivedPage title={receivedTitle(state!)} onOpen={open} />;
      break;
    case 'opening': {
      const { stage } = view;
      const segment = openingSegment(state!, stage);
      page =
        stage === 'consent' ? (
          <ConsentPage key="consent" segment={segment} onChoose={choose} />
        ) : (
          <OpeningPage key={stage} stage={stage} segment={segment} onFinished={() => goStage(nextOpeningStage(stage))} />
        );
      break;
    }
    case 'home':
      page = <HomePage state={state!} openHelpSeq={helpSeq} />;
      break;
  }

  return (
    <div className="elder-app">
      {page}
      {/* 拍照问路（任务 13.1）：演示控制条用预置照片触发时整屏显示回答，在首页之上、整屏提醒层之下；“去求助”打开首页的求助 */}
      <PushedPhotoAnswer
        state={state}
        active={view.kind === 'home'}
        lang={state ? speechLangOf(state) : 'yue'}
        onHelp={() => setHelpSeq((n) => n + 1)}
      />
      {/* 回忆短片（任务 13.2）：短片生成后首页整屏弹出，在整屏提醒层之下 */}
      <PushedMemory state={state} active={view.kind === 'home'} lang={state ? speechLangOf(state) : 'yue'} />
      {/* 整屏提醒层（任务 10.5）：提醒、晚点安抚、本程结束，盖在所有页面之上，只有“知道了” */}
      <AlertLayer state={state} active={view.kind === 'home'} />
    </div>
  );
}
