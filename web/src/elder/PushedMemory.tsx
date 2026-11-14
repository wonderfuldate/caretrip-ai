// 长辈端的回忆短片（任务 13.2；需求 23.3）：短片 ready 后，首页上整屏弹出“女儿给您做了一段回忆短片”，
// “看一看”打开播放器（common/MemoryPlayer.tsx，长辈端显示方言字幕），“回到首页”收起。看过（弹出过）的 id 记在本机，不再弹出。
// 整屏层在首页之上、整屏提醒层（AlertLayer）之下；只在首页生效。
import { useEffect, useState } from 'react';
import type { DemoState, MemoryReel } from '../../../shared/types';
import { stopAudio, type SpeechLang } from '../common';
import { MemoryPlayer } from '../common/MemoryPlayer';
import { addSeen, MEMORY_SEEN_KEY, MEMORY_TEXT, pushedMemoryOf } from '../common/memory';
import { ElderScreen } from './parts';
import { HomeIcon } from './home/icons';

function readSeen(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(MEMORY_SEEN_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function markSeen(id: string): void {
  try {
    localStorage.setItem(MEMORY_SEEN_KEY, JSON.stringify(addSeen(readSeen(), id)));
  } catch {
    // 存不了时本次会话内也不会再弹（shown 记在组件里）
  }
}

export interface PushedMemoryProps {
  state: DemoState | undefined;
  active: boolean;
  lang: SpeechLang;
}

export function PushedMemory({ state, active, lang }: PushedMemoryProps) {
  const [shown, setShown] = useState<{ reel: MemoryReel; playing: boolean }>();
  const memoryId = state?.memory?.status === 'ready' ? state.memory.id : undefined;
  const orderId = state?.tripCard?.orderId;

  useEffect(() => {
    if (!active || !state || shown) return;
    const reel = pushedMemoryOf(state, new Set(readSeen()));
    if (reel) {
      markSeen(reel.id);
      setShown({ reel, playing: false });
    }
  }, [memoryId, active, state !== undefined]);

  // 一键重置或重新生成后收起旧的
  useEffect(() => {
    if (shown && (shown.reel.orderId !== orderId || (state?.memory?.id ?? '') !== shown.reel.id)) setShown(undefined);
  }, [orderId, state?.memory?.id, shown]);

  if (!shown || !active) return null;
  if (shown.playing) return <MemoryPlayer reel={shown.reel} side="elder" lang={lang} onClose={() => setShown(undefined)} />;

  const child = state?.request?.childTitle ?? '女儿';
  const actions = (
    <>
      <button type="button" className="e-btn e-btn-primary" autoFocus onClick={() => setShown({ reel: shown.reel, playing: true })}>
        {MEMORY_TEXT.elderWatch}
      </button>
      <button
        type="button"
        className="e-btn e-btn-secondary"
        onClick={() => {
          stopAudio();
          setShown(undefined);
        }}
      >
        <HomeIcon />
        {MEMORY_TEXT.elderHome}
      </button>
    </>
  );
  return (
    <div className="e-photo-layer" role="dialog" aria-modal="true" aria-label="回忆短片">
      <ElderScreen label="回忆短片" actions={actions}>
        <div className="e-photo-body">
          <img className="e-photo-thumb" src={shown.reel.scenes[0]!.photoUrl} alt="" />
          <p className="e-hero">{MEMORY_TEXT.elderPrompt.replace('女儿', child)}</p>
        </div>
      </ElderScreen>
    </div>
  );
}
