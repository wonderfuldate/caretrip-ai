// 点按语音的整屏回答页：盖住首页，在整屏提醒层之下。
// 每种情况一屏只有一件事：
// - waiting：“正在帮您查，请稍等”；
// - answer：上方小字“您问 …”，中间方言回答大字，自动播报；
// - choose：没听清或录不了音，一两句大字 + 3～4 个常见问题大按钮；
// - failed：“没有成功，请再说一次”。
// 底部固定：主按钮“回到首页”（等待时为次要样式），有语音时加“再听一遍”（正在说时为“跳过”），被浏览器拦住时加“点一下开启声音”。
import { useEffect, useRef } from 'react';
import { useAudioQueue } from '../../common';
import { HomeIcon } from '../home/icons';
import { ReplayButton, SoundUnlockButton, SpeakingHint } from '../parts';
import { speechOfScreen, TALK_TEXT, type TalkScreen } from './logic';

export interface AnswerScreenProps {
  screen: TalkScreen;
  onHome: () => void;
  onReplay: () => void;
  onFaq: (faqId: string) => void;
}

const LABELS: Record<TalkScreen['kind'], string> = {
  waiting: '正在帮您查',
  answer: '回答',
  choose: '常见问题',
  failed: '没有成功',
};

/** 回答超过这么多字时用小一号的大字（28px） */
const LONG_ANSWER_CHARS = 60;

export function AnswerScreen({ screen, onHome, onReplay, onFaq }: AnswerScreenProps) {
  const audio = useAudioQueue();
  const layerRef = useRef<HTMLDivElement>(null);
  const homeRef = useRef<HTMLButtonElement>(null);
  const speech = speechOfScreen(screen);
  const speaking = speech !== undefined && audio.current?.item.key === speech.key;

  // 打开时把焦点移到“回到首页”；点了常见问题按钮（按钮随即消失）后焦点也回到这里
  useEffect(() => {
    if (!layerRef.current?.contains(document.activeElement)) homeRef.current?.focus({ preventScroll: true });
  }, [screen]);

  return (
    <div ref={layerRef} className={`e-talk-layer e-talk-${screen.kind}`} role="dialog" aria-modal="true" aria-label={LABELS[screen.kind]}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); onHome(); }
        if (event.key !== 'Tab') return;
        const buttons = Array.from(layerRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}>
      <p className="e-talk-companion"><span aria-hidden>✦</span> 小行在这里</p>
      <div className="e-talk-body" aria-live="polite">
        <ScreenBody screen={screen} onFaq={onFaq} />
        {screen.kind === 'answer' ? <SpeakingHint active={speaking} /> : null}
      </div>
      <div className="e-talk-actions">
        <button
          ref={homeRef}
          type="button"
          className={`e-btn ${screen.kind === 'waiting' ? 'e-btn-secondary' : 'e-btn-primary'}`}
          aria-label={TALK_TEXT.home}
          onClick={onHome}
        >
          <HomeIcon />
          {TALK_TEXT.home}
        </button>
        {speech && audio.needsUnlock ? <SoundUnlockButton onClick={() => audio.unlock()} /> : null}
        {speech ? <ReplayButton onClick={onReplay} speaking={speaking} /> : null}
      </div>
    </div>
  );
}

function ScreenBody({ screen, onFaq }: { screen: TalkScreen; onFaq: (faqId: string) => void }) {
  switch (screen.kind) {
    case 'waiting':
      return (
        <>
          <WaitIcon />
          <p className="e-hero">{TALK_TEXT.waiting}</p>
        </>
      );
    case 'answer':
      return (
        <>
          {screen.question ? (
            <p className="e-talk-asked">
              <span className="e-talk-asked-label">{TALK_TEXT.asked}</span>
              <span className="e-talk-asked-text">{screen.question}</span>
            </p>
          ) : null}
          {/* 回答较长（如“今日去边度”）时字号收到 28px，少滚动 */}
          <div className={`e-talk-say${screen.lines.join('').length > LONG_ANSWER_CHARS ? ' is-long' : ''}`}>
            {screen.lines.map((line, i) => (
              <p key={i}>{line}</p>
            ))}
          </div>
        </>
      );
    case 'choose':
      return (
        <>
          <div className="e-talk-say e-talk-center">
            {screen.lines.map((line, i) => (
              <p key={i}>{line}</p>
            ))}
          </div>
          {screen.loading ? (
            <p className="e-sub">{TALK_TEXT.faqLoading}</p>
          ) : screen.faqs.length > 0 ? (
            <ul className="e-talk-faqs" aria-label="常见问题">
              {screen.faqs.map((f) => (
                <li key={f.id}>
                  <button type="button" className="e-btn e-talk-faq" onClick={() => onFaq(f.id)}>
                    {f.label}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {/* 给演示操作员看：录音要用 https 打开 */}
          {screen.httpsUrl ? <p className="e-talk-https">请用 https 打开：{screen.httpsUrl}</p> : null}
        </>
      );
    case 'failed':
      return (
        <>
          <WarnIcon />
          <div className="e-talk-say e-talk-center">
            {screen.lines.map((line, i) => (
              <p key={i}>{line}</p>
            ))}
          </div>
        </>
      );
  }
}

// ---------------------------------------------------------------------------
// 图标（装饰用，旁边都有文字）
// ---------------------------------------------------------------------------

const svgProps = {
  'aria-hidden': true,
  focusable: false,
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  viewBox: '0 0 24 24',
} as const;

function WaitIcon() {
  return (
    <svg className="e-talk-icon e-talk-spin" {...svgProps} strokeWidth={2.4}>
      <circle cx="12" cy="12" r="8.5" opacity={0.25} />
      <path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" />
    </svg>
  );
}

function WarnIcon() {
  return (
    <svg className="e-talk-icon e-talk-warn" {...svgProps} strokeWidth={2}>
      <path d="M12 3.5 21.5 20h-19z" />
      <path d="M12 10v4.5" />
      <circle cx="12" cy="17.2" r="0.6" fill="currentColor" />
    </svg>
  );
}
