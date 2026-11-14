// 长辈端首页（任务 10.2；需求 11、14.1、14.4、17.1、17.4、18.4、26）。从上到下只有三样东西，一屏放下、不用滚动：
//   1. 现在卡片：此刻要做的一件事（标题、≤ 2 行大字、关键信息），“听听怎么走”，标题旁的“全部行程”小入口；
//      需要长辈确认时卡片下方紧接一个确认按钮（我到了 / 我见到张师傅了 / 到酒店了 / 回到酒店了），这时它最醒目；
//   2. “点一下，问问小行”（10.3 的 TalkButton）：没有确认按钮时它最醒目；
//   3. 并排的“找人帮忙”（10.4 的 HelpFlow，整屏）和“打给{子女称呼}”（模拟呼叫，整屏）。
// 卡片内容变化时自动用方言播报一次（useCardSpeech）。全部行程、求助、呼叫都是整屏页面，一步回到首页。
// 不显示价格、订单号和技术信息；接口出错时只显示“已经记下了”或“没有成功，请再点一次”。
import '../home/home.css';
import { useEffect, useRef, useState } from 'react';
import { dateOf } from '../../../../shared/time';
import type { DemoState } from '../../../../shared/types';
import { api, ApiError, getStateSync, useDemoNow } from '../../common';
import { HelpFlow } from '../help/HelpFlow';
import { CallScreen, type CallStatus } from '../home/CallScreen';
import { HelpIcon, PhoneIcon } from '../home/icons';
import {
  actionDoneText,
  ALREADY_TEXT,
  BASE_SCREEN,
  cardSpeechOf,
  confirmActionOf,
  fitCard,
  HOME_SPEECH_PREFIX,
  homeCardOf,
  keyInfoOf,
  noticeLineOf,
  RETRY_TEXT,
  type HomeAction,
} from '../home/logic';
import { NowCardView } from '../home/NowCardView';
import { TripDaysPage } from '../home/TripDaysPage';
import { stopSpeechWithPrefix, useCardSpeech } from '../home/useCardSpeech';
import { CheckIcon, ElderBrand } from '../parts';
import { TalkButton } from '../talk/TalkButton';
import { childTitleOf, speechLangOf } from '../view';

export interface HomePageProps {
  state: DemoState;
  /** 拍照问路回答页上点了“去求助”（App 的计数）：变化时打开求助 */
  openHelpSeq?: number;
}

/** 首页上的整屏子页面 */
type HomeView = 'home' | 'days' | 'help' | 'call';

/** 确认后的提示显示多久（毫秒） */
const MESSAGE_MS = 4000;

/** 屏幕（画框）的宽高：窗口宽度超过 500px 时是 375×812 的画框，否则是整个窗口（见 PhoneFrame） */
function readScreen(): { width: number; height: number } {
  if (typeof window === 'undefined' || window.innerWidth > 500) return BASE_SCREEN;
  return { width: window.innerWidth, height: window.innerHeight };
}

function useScreenSize(): { width: number; height: number } {
  const [size, setSize] = useState(readScreen);
  useEffect(() => {
    const onResize = () =>
      setSize((prev) => {
        const next = readScreen();
        return next.width === prev.width && next.height === prev.height ? prev : next;
      });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return size;
}

export function HomePage({ state, openHelpSeq = 0 }: HomePageProps) {
  const nowIso = useDemoNow();
  const [view, setView] = useState<HomeView>('home');
  const [callStatus, setCallStatus] = useState<CallStatus>('calling');
  const [pending, setPending] = useState<HomeAction['action'] | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const messageTimer = useRef<ReturnType<typeof setTimeout>>();

  const card = homeCardOf(state, nowIso);
  const lang = speechLangOf(state);
  const child = childTitleOf(state);
  const speech = cardSpeechOf(state, card, lang);
  const { replay, preparing } = useCardSpeech(speech, view === 'home', HOME_SPEECH_PREFIX);
  const confirm = confirmActionOf(state, card);
  const screen = useScreenSize();
  const notice = noticeLineOf(card);
  const fitted = fitCard(
    { title: card.title, lines: card.lines, keyInfo: keyInfoOf(card), ...(notice ? { notice } : {}) },
    screen,
    confirm !== undefined,
  );

  useEffect(() => () => clearTimeout(messageTimer.current), []);
  // 卡片换了内容，上一次确认的提示不再显示
  useEffect(() => {
    clearTimeout(messageTimer.current);
    setMessage(undefined);
  }, [speech.key]);

  const showMessage = (text: string | undefined) => {
    clearTimeout(messageTimer.current);
    setMessage(text);
    if (text) messageTimer.current = setTimeout(() => setMessage(undefined), MESSAGE_MS);
  };

  const open = (next: HomeView) => {
    stopSpeechWithPrefix(HOME_SPEECH_PREFIX);
    setView(next);
  };

  useEffect(() => {
    if (openHelpSeq > 0) open('help');
    // 只在计数变化时执行
  }, [openHelpSeq]);

  const doConfirm = async (a: HomeAction) => {
    if (pending) return;
    setPending(a.action);
    showMessage(undefined);
    try {
      const r = await api.post<{ changed?: boolean }>('/api/elder/action', { action: a.action });
      showMessage(actionDoneText(a.action, r.changed !== false, child));
    } catch (err) {
      showMessage(err instanceof ApiError && err.status === 409 ? ALREADY_TEXT : RETRY_TEXT);
    } finally {
      setPending(undefined);
      void getStateSync().refresh();
    }
  };

  const call = () => {
    open('call');
    setCallStatus('calling');
    api.post('/api/elder/action', { action: 'call' }).catch(() => setCallStatus('failed'));
  };

  if (view === 'help') return <HelpFlow state={state} onClose={() => setView('home')} />;
  if (view === 'days' && state.tripCard) {
    return <TripDaysPage tripCard={state.tripCard} today={dateOf(nowIso)} lang={lang} onClose={() => setView('home')} />;
  }
  if (view === 'call') {
    return <CallScreen childTitle={child} status={callStatus} onHangUp={() => setView('home')} onRetry={call} />;
  }

  return (
    <main className="e-home" aria-label="首页">
      <ElderBrand />
      <NowCardView
        card={card}
        lines={fitted.lines}
        keyInfo={fitted.keyInfo}
        {...(notice ? { notice } : {})}
        speechKey={speech.key}
        preparing={preparing}
        onReplay={replay}
        onShowDays={() => open('days')}
      />
      {message ? (
        <p className="e-home-msg" role="status">
          <CheckIcon />
          {message.replace(/^好的，/, '')}
        </p>
      ) : confirm ? (
        <button
          type="button"
          className={`e-btn e-btn-primary e-home-confirm${pending ? ' is-pending' : ''}`}
          aria-label={confirm.label}
          aria-disabled={pending !== undefined}
          aria-busy={pending !== undefined}
          onClick={() => void doConfirm(confirm)}
        >
          {pending ? (
            '请稍等…'
          ) : (
            <>
              <CheckIcon />
              {confirm.label}
            </>
          )}
        </button>
      ) : null}
      {!confirm && !message && state.tripCard ? (
        <p className="e-home-reassurance"><CheckIcon /><span>{child}已安排好行程</span></p>
      ) : null}
      <div className="e-home-talk" data-emphasis={confirm && !message ? 'low' : 'high'}>
        <TalkButton state={state} />
      </div>
      <div className="e-home-row">
        <button type="button" className="e-btn e-home-help" onClick={() => open('help')}>
          <HelpIcon />
          找人帮忙
        </button>
        <button type="button" className="e-btn e-home-call" aria-label={`打给${child}`} onClick={call}>
          <PhoneIcon />
          打给{child}
        </button>
      </div>
    </main>
  );
}
