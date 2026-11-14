// 收到行程卡（需求 10.2）：占据主要屏幕的大字提示和“叮咚”提示音，一直显示到长辈点“打开”。
// 提示音在进入页面时响一次，之后每 30 秒再响一次，共 3 次；被浏览器拦住时显示“点一下开启声音”。
import { useEffect, useState } from 'react';
import { getAudioQueue, useAudioQueue } from '../../common';
import { playChime, unlockChime } from '../chime';
import { ElderScene, ElderScreen, LetterIcon, SoundUnlockButton } from '../parts';

export const CHIME_REPEAT_MS = 30_000;
export const CHIME_TIMES = 3;

export interface ReceivedPageProps {
  /** 如 女儿给您送来一趟北京之旅 */
  title: string;
  onOpen: () => void;
}

export function ReceivedPage({ title, onOpen }: ReceivedPageProps) {
  const audio = useAudioQueue();
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    let alive = true;
    let times = 0;
    const ring = () => {
      times += 1;
      void playChime(getAudioQueue().getView().volume).then((r) => {
        if (alive) setBlocked(r === 'blocked');
      });
    };
    ring();
    const id = setInterval(() => {
      if (times < CHIME_TIMES) ring();
      else clearInterval(id);
    }, CHIME_REPEAT_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const unlock = () => {
    unlockChime();
    audio.unlock();
    void playChime(audio.volume).then((r) => setBlocked(r === 'blocked'));
  };

  return (
    <ElderScreen
      label="收到行程卡"
      className="e-received"
      brand
      actions={
        <>
          <button type="button" className="e-btn e-btn-primary" aria-label="打开行程卡" onClick={onOpen}>
            打开行程卡
          </button>
          {blocked || audio.needsUnlock ? <SoundUnlockButton onClick={unlock} /> : null}
        </>
      }
    >
      <div className="e-received-card" role="alert">
        <ElderScene><LetterIcon className="e-hero-icon e-ring" /></ElderScene>
        <p className="e-eyebrow">收到新的行程安排</p>
        <h1 className="e-hero e-hero-xl">{title}</h1>
      </div>
    </ElderScreen>
  );
}
