// 点一下开始录音，点“说好了”结束并发送；30 秒自动结束。
// 录不了音时保留常见问题入口，返回首页会取消录音及旧请求。
import { useEffect, useRef, useState } from 'react';
import type { ElderAskResponse } from '../../../../shared/types';
import {
  api,
  getAudioQueue,
  getSpeechProviders,
  playAudio,
  startBrowserRecognition,
  stopAudio,
  useRecorder,
  type RecognitionSession,
  type SpeechLang,
} from '../../common';
import {
  ASK_TIMEOUT_MS,
  askRequestOf,
  failedScreen,
  isTooShort,
  noMicScreen,
  screenOfResponse,
  SHORT_HINT_MS,
  speechOfScreen,
  TALK_SPEECH_PREFIX,
  tooShortSpeech,
  type AskRequest,
  type TalkPhase,
  type TalkScreen,
} from './logic';

const ASK_PATH = '/api/elder/ask';

/** 本次录音 */
interface Hold {
  seq: number;
  startedAt: number;
  /** recorder.start() 的结果：false 表示录不了音 */
  starting: Promise<boolean>;
  /** 浏览器识别（服务端语音识别配置为 browser 时） */
  recognition?: RecognitionSession;
}

export interface Talk {
  phase: TalkPhase;
  /** 麦克风已打开，可以结束本次录音 */
  ready: boolean;
  /** 已录秒数 */
  durationSec: number;
  /** 音量 0～1（正在听时） */
  level: number;
  /** 整屏回答页；没有时显示首页 */
  screen?: TalkScreen;
  /** 点一下开始 */
  press: () => void;
  /** 点“说好了”或达到录音上限；可重复调用 */
  release: () => void;
  /** 点常见问题按钮 */
  chooseFaq: (faqId: string) => void;
  /** 再听一遍 */
  replay: () => void;
  /** 回到首页 */
  close: () => void;
}

/** 正在播（或被浏览器拦住、等着点一下再播）的是不是问答的语音 */
function talkAudioActive(): boolean {
  const v = getAudioQueue().getView();
  const key = v.current?.item.key ?? (v.needsUnlock ? v.last?.key : undefined);
  return key?.startsWith(TALK_SPEECH_PREFIX) ?? false;
}

function stopTalkAudio(): void {
  if (talkAudioActive()) stopAudio();
}

export function useTalk(lang: SpeechLang): Talk {
  const releaseRef = useRef<() => void>(() => undefined);
  const recorder = useRecorder({ onLimit: () => releaseRef.current() });
  const [phase, setPhase] = useState<TalkPhase>('idle');
  const [ready, setReady] = useState(false);
  const [screen, setScreenState] = useState<TalkScreen | undefined>(undefined);
  const screenRef = useRef<TalkScreen | undefined>(undefined);
  const langRef = useRef(lang);
  langRef.current = lang;
  const asrRef = useRef<string | undefined>(undefined);
  const holdRef = useRef<Hold | undefined>(undefined);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const hintTimer = useRef<ReturnType<typeof setTimeout>>();

  const setScreen = (next: TalkScreen | undefined) => {
    screenRef.current = next;
    setScreenState(next);
  };
  /** 这一次还有效：没有关掉回答页，也没有开始新的一次 */
  const isCurrent = (seq: number) => seqRef.current === seq;
  /** 显示回答页（speak 为 true 时打断正在播的，播这一页的语音） */
  const show = (seq: number, next: TalkScreen, speak = true) => {
    if (!isCurrent(seq)) return;
    setScreen(next);
    const speech = speechOfScreen(next);
    if (speak && speech) void playAudio(speech, { interrupt: true });
  };

  // 服务端用浏览器识别时，按下时要同时开始浏览器识别；提前读好配置
  useEffect(() => {
    let alive = true;
    void getSpeechProviders().then((p) => {
      if (alive) asrRef.current = p?.asr;
    });
    return () => {
      alive = false;
      seqRef.current += 1;
      clearTimeout(hintTimer.current);
      abortRef.current?.abort();
      holdRef.current?.recognition?.abort();
      holdRef.current = undefined;
      stopTalkAudio();
    };
  }, []);

  const post = async (req: AskRequest): Promise<ElderAskResponse> => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const options = { timeoutMs: ASK_TIMEOUT_MS, signal: ac.signal };
    try {
      return req.kind === 'audio'
        ? await api.postAudio<ElderAskResponse>(ASK_PATH, req.audio, { ...options, contentType: 'audio/wav' })
        : await api.post<ElderAskResponse>(ASK_PATH, req.body, options);
    } finally {
      if (abortRef.current === ac) abortRef.current = undefined;
    }
  };

  const ask = async (seq: number, req: AskRequest) => {
    try {
      const res = await post(req);
      show(seq, screenOfResponse(res, langRef.current, seq));
    } catch {
      show(seq, failedScreen(langRef.current, seq));
    }
  };

  /** 录不了音：先显示“没有开麦克风”，再取常见问题按钮（空的文字，服务端返回今天适合的按钮，不调用模型） */
  const openNoMic = (seq: number, httpsUrl?: string) => {
    const extra = httpsUrl ? { httpsUrl } : {};
    show(seq, noMicScreen(langRef.current, seq, extra));
    post({ kind: 'json', body: { text: '' } }).then(
      (res) => show(seq, noMicScreen(langRef.current, seq, { ...extra, faqs: res.recognized ? [] : res.faqs }), false),
      () => show(seq, failedScreen(langRef.current, seq)),
    );
  };

  const press = () => {
    if (holdRef.current || screenRef.current) return;
    const seq = ++seqRef.current;
    clearTimeout(hintTimer.current);
    stopAudio();
    const unsupported = recorder.unsupported;
    if (unsupported) {
      setPhase('idle');
      openNoMic(seq, unsupported.code === 'insecure' ? unsupported.httpsUrl : undefined);
      return;
    }
    setReady(false);
    setPhase('holding');
    const recognition = asrRef.current === 'browser' ? startBrowserRecognition(langRef.current) : undefined;
    const starting = recorder.start();
    holdRef.current = { seq, startedAt: Date.now(), starting, ...(recognition ? { recognition } : {}) };
    void starting.then((ok) => {
      if (!isCurrent(seq)) return;
      if (ok) {
        if (holdRef.current?.seq === seq) {
          holdRef.current.startedAt = Date.now();
          setReady(true);
        }
        return;
      }
      // 没有麦克风权限等：直接给常见问题按钮
      const h = holdRef.current;
      if (h?.seq === seq) {
        holdRef.current = undefined;
        h.recognition?.abort();
      }
      setPhase('idle');
      openNoMic(seq);
    });
  };

  const release = () => {
    const h = holdRef.current;
    if (!h) return;
    holdRef.current = undefined;
    setReady(false);
    if (isTooShort(Date.now() - h.startedAt)) {
      // 误触：不发送，提示点一下重新开始
      seqRef.current += 1;
      recorder.cancel();
      h.recognition?.abort();
      setPhase('hint');
      void playAudio(tooShortSpeech(langRef.current, seqRef.current), { interrupt: true });
      hintTimer.current = setTimeout(() => setPhase((p) => (p === 'hint' ? 'idle' : p)), SHORT_HINT_MS);
      return;
    }
    const { seq } = h;
    setPhase('idle');
    // 结束后即发送：马上进入整屏“正在帮您查，请稍等”
    show(seq, { kind: 'waiting' });
    h.recognition?.stop();
    void (async () => {
      // 录音没开始成功时，press 里已经转到常见问题按钮
      if (!(await h.starting) || !isCurrent(seq)) return;
      const wav = await recorder.stop().catch(() => undefined);
      const text = h.recognition ? await h.recognition.result.catch(() => undefined) : undefined;
      if (!isCurrent(seq)) return;
      const req = askRequestOf(wav, text);
      if (req) await ask(seq, req);
      else show(seq, failedScreen(langRef.current, seq));
    })();
  };
  releaseRef.current = release;

  const chooseFaq = (faqId: string) => {
    const seq = ++seqRef.current;
    stopTalkAudio();
    show(seq, { kind: 'waiting' });
    void ask(seq, { kind: 'json', body: { faqId } });
  };

  const replay = () => {
    const speech = speechOfScreen(screenRef.current);
    if (speech) void playAudio(speech, { interrupt: true });
  };

  const close = () => {
    seqRef.current += 1;
    abortRef.current?.abort();
    recorder.cancel();
    holdRef.current?.recognition?.abort();
    holdRef.current = undefined;
    stopTalkAudio();
    clearTimeout(hintTimer.current);
    setReady(false);
    setScreen(undefined);
    setPhase('idle');
  };

  return { phase, ready, durationSec: recorder.durationSec, level: recorder.level, screen, press, release, chooseFaq, replay, close };
}
