// 首次打开行程卡（需求 10.3～10.6）：先播子女留言，再用方言播报行程概要，最后问是否共享位置。
// 每一屏可暂停、继续或重播当前段落；留言和概要另有“跳过”，问共享位置仍由长辈自己选择。
// 留言、概要播完后自动进入下一步（播不出来时按字数留出阅读时间，见 view.ts 的 advanceDelayMs）。
import { useEffect, useRef, useState } from 'react';
import { getAudioQueue, playAudio, stopAudio, useAudioQueue, useNowPlaying, type PlayOutcome } from '../../common';
import { prepareSpeech } from '../../common/prepareSpeech';
import { stageAdvance, type OpeningSegment, type OpeningStage } from '../view';
import { CheckIcon, CrossIcon, ElderScreen, PinIcon, PlaybackButton, SkipIcon, SoundUnlockButton, SpeakingHint } from '../parts';

interface SpokenSegment {
  /** 再听一遍 */
  replay: () => void;
  /** 跳过：停止这段语音；有下一步时立即进入下一步 */
  skip: () => void;
  preparing: boolean;
}

/**
 * 进入这一步时播放 segment 的语音；暂停保留本次播放，重播与跳过取消上次请求。
 * 播完（或播不出来）后过一会儿调用 onFinished；被“再听一遍”打断时等重播完再调用；
 * 点“跳过”时立即调用（一步只调用一次，见 view.ts 的 stageAdvance）。
 * 段落内容在播放时读取最新的（文字留言的方言朗读可能稍晚补上）。离开这一步时停止这段语音。
 */
function useSpokenSegment(stage: OpeningStage, segment: OpeningSegment | undefined, onFinished?: () => void): SpokenSegment {
  const [preparing, setPreparing] = useState(false);
  const segmentRef = useRef(segment);
  segmentRef.current = segment;
  const finishedRef = useRef(onFinished);
  finishedRef.current = onFinished;
  const actionsRef = useRef<Pick<SpokenSegment, 'replay' | 'skip'>>({ replay: () => undefined, skip: () => undefined });

  useEffect(() => {
    let alive = true;
    let request: AbortController | undefined;
    const advance = stageAdvance(() => {
      if (alive) finishedRef.current?.();
    });
    const follow = (p: Promise<PlayOutcome>, text: string) => {
      void p.then((outcome) => {
        if (alive && finishedRef.current) advance.played(outcome, text);
      });
    };
    const speak = () => {
      advance.restart();
      request?.abort();
      const controller = new AbortController();
      request = controller;
      const s = segmentRef.current;
      if (!s) return follow(Promise.resolve<PlayOutcome>('failed'), '');
      setPreparing(!s.speech.url);
      void prepareSpeech(s.speech, controller.signal).then((ready) => {
        if (!alive || controller.signal.aborted) return;
        setPreparing(false);
        follow(playAudio(ready, { interrupt: true }), s.lines.join(''));
      }).catch(() => {
        if (alive && !controller.signal.aborted) setPreparing(false);
      });
    };
    const skip = () => {
      // 先停语音（那次播放以 stopped 结束，不会再安排前进），再立即进入下一步
      request?.abort();
      setPreparing(false);
      stopAudio();
      if (finishedRef.current) advance.skip();
    };
    actionsRef.current = { replay: speak, skip };
    speak();
    return () => {
      alive = false;
      request?.abort();
      advance.dispose();
      const key = segmentRef.current?.speech.key;
      if (key && getAudioQueue().getView().current?.item.key === key) stopAudio();
    };
  }, [stage]);

  return { replay: () => actionsRef.current.replay(), skip: () => actionsRef.current.skip(), preparing };
}

function useSpeaking(segment: OpeningSegment | undefined): boolean {
  const now = useNowPlaying();
  return segment !== undefined && now !== undefined && now.item.key === segment.speech.key && !now.paused;
}

export interface OpeningPageProps {
  stage: Exclude<OpeningStage, 'consent'>;
  segment: OpeningSegment | undefined;
  /** 这一段播完，进入下一步 */
  onFinished: () => void;
}

/** 播留言、播概要 */
export function OpeningPage({ stage, segment, onFinished }: OpeningPageProps) {
  const { replay, skip, preparing } = useSpokenSegment(stage, segment, onFinished);
  const speaking = useSpeaking(segment);
  const audio = useAudioQueue();
  return (
    <ElderScreen
      label={segment?.heading ?? '行程卡'}
      className={`e-opening e-opening-${stage}`}
      brand
      actions={
        <>
          {audio.needsUnlock ? <SoundUnlockButton onClick={() => audio.unlock()} /> : null}
          <div className="e-opening-controls">
            <PlaybackButton speechKey={segment?.speech.key} preparing={preparing} onReplay={replay} />
            <button type="button" className="e-btn e-btn-secondary" onClick={skip}>
              <SkipIcon />跳过
            </button>
          </div>
        </>
      }
    >
      {segment?.heading ? <h1 className="e-heading">{segment.heading}</h1> : null}
      <div className="e-speech">
        {segment?.lines.map((line, i) => (
          <p key={i}>{line}</p>
        ))}
      </div>
      <SpeakingHint active={speaking} />
    </ElderScreen>
  );
}

export interface ConsentPageProps {
  segment: OpeningSegment | undefined;
  /** 提交选择；失败时抛错（页面显示“没有成功，请再点一次”） */
  onChoose: (agree: boolean) => Promise<void>;
}

/** 问是否共享位置：两个同样大的按钮 */
export function ConsentPage({ segment, onChoose }: ConsentPageProps) {
  const { replay, skip: cancelSpeech, preparing } = useSpokenSegment('consent', segment);
  const speaking = useSpeaking(segment);
  const audio = useAudioQueue();
  /** 正在提交的选择 */
  const [pending, setPending] = useState<boolean | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [question, detail] = segment?.lines ?? [];

  const choose = (agree: boolean) => {
    if (pending !== undefined) return;
    setPending(agree);
    setFailed(false);
    cancelSpeech();
    onChoose(agree).catch(() => {
      setPending(undefined);
      setFailed(true);
    });
  };

  const choice = (agree: boolean) => {
    const busy = pending === agree;
    return (
      <button
        type="button"
        className={`e-btn e-btn-choice ${agree ? 'e-btn-yes' : 'e-btn-no'}${busy ? ' is-pending' : ''}`}
        aria-label={agree ? '同意共享位置' : '不同意共享位置'}
        aria-disabled={pending !== undefined}
        aria-busy={busy}
        onClick={() => choose(agree)}
      >
        {busy ? (
          '请稍等…'
        ) : (
          <>
            {agree ? <CheckIcon /> : <CrossIcon />}
            {agree ? '同意' : '不同意'}
          </>
        )}
      </button>
    );
  };

  return (
    <ElderScreen
      label="共享位置"
      className="e-consent"
      actions={
        <>
          {audio.needsUnlock ? <SoundUnlockButton onClick={() => audio.unlock()} /> : null}
          <div className="e-choices">
            {choice(true)}
            {choice(false)}
          </div>
          <PlaybackButton speechKey={segment?.speech.key} preparing={preparing} onReplay={replay} />
        </>
      }
    >
      <PinIcon />
      <h1 className="e-hero">{question}</h1>
      {detail ? <p className="e-sub">{detail}</p> : null}
      {failed ? (
        <p className="e-error" role="alert">
          没有成功，请再点一次
        </p>
      ) : (
        <SpeakingHint active={speaking} />
      )}
    </ElderScreen>
  );
}
