// 点一下开始、说完点结束。录音与回答覆盖首页，随时可以一步返回。
import './talk.css';
import { useEffect, useRef, type CSSProperties } from 'react';
import type { DemoState } from '../../../../shared/types';
import { HomeIcon } from '../home/icons';
import { speechLangOf } from '../view';
import { AnswerScreen } from './AnswerScreen';
import { talkLabel, TALK_TEXT } from './logic';
import { useTalk, type Talk } from './useTalk';

function MicIcon() {
  return (
    <svg className="e-icon" aria-hidden focusable={false} fill="none" stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
      <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" />
    </svg>
  );
}

/** 实际麦克风音量控制竖条，不显示未经识别的假转写。 */
function LevelBars({ level }: { level: number }) {
  const v = Math.min(1, Math.max(0, Number.isFinite(level) ? level : 0));
  return (
    <span className="e-talk-level" aria-hidden style={{ '--e-talk-level': v.toFixed(2) } as CSSProperties}>
      <i /><i /><i /><i /><i />
    </span>
  );
}

function RecordingScreen({ talk, lang, onHome }: { talk: Talk; lang: 'yue' | 'cmn'; onHome: () => void }) {
  const layerRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const homeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    (talk.ready ? doneRef : homeRef).current?.focus({ preventScroll: true });
  }, [talk.ready]);

  return (
    <div className="e-talk-layer e-talk-recording" role="dialog" aria-modal="true" aria-labelledby="e-record-title"
      ref={layerRef} onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); onHome(); }
        if (event.key !== 'Tab') return;
        const buttons = Array.from(layerRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}>
      <div className="e-record-heading">
        <span className="e-record-companion"><i aria-hidden />小行陪着您</span>
        <h1 id="e-record-title" aria-live="polite">{talk.ready ? '我在听，慢慢说' : '正在打开麦克风'}</h1>
        <p>{lang === 'yue' ? '讲粤语也没关系' : '用普通话慢慢说'}</p>
      </div>
      <div className="e-record-center">
        <div className="e-record-orbit" aria-hidden>
          <span className="e-record-spark">✦</span>
          <span className="e-record-leaf" />
          <div className="e-record-disc"><LevelBars level={talk.level} /></div>
        </div>
        <p className="e-record-guidance">不用一直按住</p>
        <p className="e-record-duration">{talk.ready ? `已听 ${Math.floor(talk.durationSec)} 秒` : '请允许使用麦克风'}</p>
      </div>
      <div className="e-talk-actions">
        <button ref={doneRef} type="button" className="e-btn e-btn-primary e-record-done" disabled={!talk.ready} onClick={talk.release}>
          <span className="e-record-stop" aria-hidden />说好了
        </button>
        <button ref={homeRef} type="button" className="e-btn e-btn-secondary" onClick={onHome}><HomeIcon />回到首页</button>
      </div>
    </div>
  );
}

export function TalkButton({ state }: { state: DemoState }): JSX.Element {
  const lang = speechLangOf(state);
  const talk = useTalk(lang);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // 太快结束会直接退出录音页，让键盘使用者能立即重试。
    if (talk.phase === 'hint') buttonRef.current?.focus({ preventScroll: true });
  }, [talk.phase]);
  const close = () => {
    talk.close();
    buttonRef.current?.focus({ preventScroll: true });
  };

  return (
    <>
      <button ref={buttonRef} type="button" className={`e-btn e-talk-btn${talk.phase === 'hint' ? ' is-hint' : ''}`}
        aria-label={TALK_TEXT.idle} aria-haspopup="dialog" onClick={talk.press}>
        {talk.phase !== 'hint' ? <MicIcon /> : null}
        <span aria-live="polite">{talkLabel(talk.phase)}</span>
      </button>
      {talk.phase === 'holding' ? <RecordingScreen talk={talk} lang={lang} onHome={close} /> : null}
      {talk.screen ? <AnswerScreen screen={talk.screen} onHome={close} onReplay={talk.replay} onFaq={talk.chooseFaq} /> : null}
    </>
  );
}
