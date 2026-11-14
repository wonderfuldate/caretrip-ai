// 看护面板（任务 9.4；design.md 组件 12；需求 9.4、9.5、10.8、13.4、13.5、14.7、15.2～15.4、16.7、17.5、17.6、18.1～18.3、18.5、18.6）。
// 下单后（ordered、delivered 阶段）可去，行程卡送出后是默认页面；底部 Tab“看护”。从上到下：
// 1. 行程状态摘要：爸妈此刻在哪一步、陪行步骤、行程卡和位置共享状态、游玩日进度；
// 2. 通知：晚点（一键推后接站、改签方案、调整当天安排）、求助、报平安、呼叫、提醒，未处理的置顶；
// 3. 时间线：最新的在上面，每条标明来源；
// 4. 发给接站人的消息（模拟发送）。
// 呼叫提示在所有页面都显示，见 care/CallAlert.tsx（挂在 App.tsx）。
import '../care/care.css';
import { useDemoNow } from '../../common';
import { dateOf } from '../../../../shared/time';
import { MemoryCard } from '../care/MemoryCard';
import { NoticeList } from '../care/NoticeList';
import { PickupMessages } from '../care/PickupMessages';
import { ProfileSaveCard } from '../care/ProfileSaveCard';
import { SummaryCard } from '../care/SummaryCard';
import { Timeline } from '../care/Timeline';
import type { ChildPageProps } from '../view';

export function CarePage({ state, nav }: ChildPageProps) {
  const now = useDemoNow(1000);
  const today = dateOf(now);
  return (
    <div className="cc-page">
      <ProfileSaveCard state={state} />
      <SummaryCard state={state} now={now} today={today} onSend={() => nav.go('confirm')} />
      <NoticeList state={state} today={today} />
      {/* 回忆短片（任务 13.2）：生成、播放、下载 */}
      <MemoryCard state={state} />
      <Timeline entries={state.timeline} today={today} />
      <PickupMessages state={state} today={today} />
    </div>
  );
}
