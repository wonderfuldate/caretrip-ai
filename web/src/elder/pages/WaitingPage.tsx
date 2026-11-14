// 等待页（需求 10.1）：还没有行程卡时只有一句大字。
// 还没点过页面时提供“点一下开启声音”（次要按钮），这样行程卡送到时提示音和播报不会被浏览器拦住。
import { useAudioQueue } from '../../common';
import { unlockChime } from '../chime';
import { ElderScene, ElderScreen, LetterIcon, SoundUnlockButton } from '../parts';

export const WAITING_TEXT = '孩子为您安排好行程后，会在这里收到';

export function WaitingPage() {
  const audio = useAudioQueue();
  const unlock = () => {
    unlockChime();
    audio.unlock();
  };
  return (
    <ElderScreen
      label="等待行程卡"
      className="e-waiting"
      brand
      actions={!audio.unlocked || audio.needsUnlock ? <SoundUnlockButton onClick={unlock} /> : undefined}
    >
      <ElderScene><LetterIcon /></ElderScene>
      <h1 className="e-hero">下一段好旅程，<br />从这里出发。</h1>
      <p className="e-sub">{WAITING_TEXT}</p>
    </ElderScreen>
  );
}

/** 还没拿到第一份状态快照 */
export function LoadingPage() {
  return (
    <ElderScreen label="请稍等" brand>
      <ElderScene><LetterIcon /></ElderScene>
      <h1 className="e-hero" role="status">
        请稍等…
      </h1>
    </ElderScreen>
  );
}
