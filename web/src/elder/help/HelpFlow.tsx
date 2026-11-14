// 求助（需求 16；design.md 组件 10；任务 10.4）——点首页的“求助”后整屏显示，一屏只做一件事：
//   选择页：“要问什么？”、4 个按场景给出的常用求助大按钮（不调用模型）和“按住说”（长辈用方言说要去哪、要问什么）
//   → 正在写求助卡 → 求助卡页（给工作人员看）：大字普通话求助卡、给工作人员的说明和“按住说普通话”，自动用方言请长辈把手机给工作人员看
//   → 回答页（给长辈看）：方言大字和普通话原文，自动播报；“再问一句”回到求助卡页。
// 没听清长辈说的话：方言请再讲一次，重新给出服务端返回的 4 个按钮；没听清工作人员的回答：请再说一遍，并显示文字输入框。
// 录不了音（不是 https、没有麦克风权限）时不显示按住说，只用常用求助按钮，工作人员直接用文字输入框；给演示操作员一行小字。
// 每一屏最下面都是“回到首页”（onClose）。接口出错只显示“没有成功，请再点一次”；没有行程卡（409）显示“还没有收到行程卡”。
// 进入求助、开始录音时停掉正在播的语音；离开时停掉求助自己的语音。页面状态只在本机（刷新后从选择页重新开始）。
import './help.css';
import { useEffect, useRef, useState } from 'react';
import type { DemoState, HelpCardResponse, HelpPresetButton, HelpPresetsResponse, HelpReplyResponse } from '../../../../shared/types';
import { timeOf } from '../../../../shared/time';
import {
  api,
  checkRecordingEnv,
  currentRecordingEnv,
  getAudioQueue,
  getSpeechProviders,
  LONG_TIMEOUT_MS,
  playAudio,
  stopAudio,
  useAudioQueue,
  useDemoNow,
  type RecorderError,
  type SpeechItem,
} from '../../common';
import { speechLangOf } from '../view';
import { homeCardOf } from '../home/logic';
import type { RecordedClip } from './HoldToRecord';
import {
  HELP_SPEECH_PREFIX,
  HELP_TEXT,
  isConflict,
  MAX_NEED_CHARS,
  MAX_REPLY_CHARS,
  operatorHintOf,
  recognizedQuery,
  speechOfStep,
  stepAfterCard,
  stepAfterCardError,
  stepAfterReply,
  type CardStep,
  type HelpStep,
} from './logic';
import { PhotoFlow } from '../photo/PhotoAnswerScreen';
import { ChooseScreen, HelpCardScreen, HelpReplyScreen, MessageScreen } from './screens';

/** 停掉求助流程自己的语音（正在播的，或被浏览器拦住、等着点一下再播的） */
function stopHelpSpeech(): void {
  const v = getAudioQueue().getView();
  const key = v.current?.item.key ?? (v.needsUnlock ? v.last?.key : undefined);
  if (key?.startsWith(HELP_SPEECH_PREFIX)) stopAudio();
}

function speak(item: SpeechItem | undefined): void {
  if (item) void playAudio(item, { interrupt: true });
}

export function HelpFlow({ state, onClose }: { state: DemoState; onClose: () => void }): JSX.Element {
  const lang = speechLangOf(state);
  const nowIso = useDemoNow();
  const nowCard = homeCardOf(state, nowIso);
  const leg = nowCard.legIndex === undefined ? undefined : state.tripCard?.legs[nowCard.legIndex];
  const gate = nowCard.keyInfo.find((info) => /检票口|登机口/.test(info.label) && !/看大屏|待定|未知/.test(info.value));
  const [step, setStep] = useState<HelpStep>({ kind: 'loading' });
  /** 录不了音的原因；能录时为 undefined */
  const [mic, setMic] = useState<RecorderError | undefined>(() => checkRecordingEnv(currentRecordingEnv()));
  const [browserAsr, setBrowserAsr] = useState(false);
  /** 拍照问路（任务 13.1）：选择页上拍或选的照片；有照片时整屏显示拍照问路，“去求助”回到选择页 */
  const [photo, setPhoto] = useState<File | undefined>(undefined);
  /** 每发起一次请求或离开一屏加一，晚到的响应据此丢弃 */
  const tokenRef = useRef(0);
  const retrySeqRef = useRef(0);
  const audio = useAudioQueue();

  const canRecord = mic === undefined;
  const operatorHint = operatorHintOf(mic);
  const stepSpeech = speechOfStep(step, lang);
  const speaking = stepSpeech !== undefined && audio.current?.item.key === stepSpeech.key;

  const loadPresets = () => {
    const token = ++tokenRef.current;
    setStep({ kind: 'loading' });
    api.get<HelpPresetsResponse>('/api/help/presets').then(
      (r) => {
        if (token === tokenRef.current) setStep({ kind: 'choose', presets: r.presets });
      },
      (err: unknown) => {
        if (token === tokenRef.current) setStep(isConflict(err) ? { kind: 'noTrip' } : { kind: 'loadFailed' });
      },
    );
  };

  useEffect(() => {
    stopAudio();
    loadPresets();
    let alive = true;
    void getSpeechProviders().then((p) => {
      if (alive) setBrowserAsr(p?.asr === 'browser');
    });
    return () => {
      alive = false;
      tokenRef.current += 1;
      stopHelpSpeech();
    };
    // 只在进入求助时执行
  }, []);

  /** 生成求助卡：点常用求助按钮（模板）或按住说（录音） */
  const makeCard = (send: () => Promise<HelpCardResponse>, presets: HelpPresetButton[]) => {
    const token = ++tokenRef.current;
    stopAudio();
    setStep({ kind: 'making', presets });
    send().then(
      (res) => {
        if (token !== tokenRef.current) return;
        const next = stepAfterCard(res, ++retrySeqRef.current);
        setStep(next);
        speak(speechOfStep(next, lang));
      },
      (err: unknown) => {
        if (token === tokenRef.current) setStep(stepAfterCardError(err, presets));
      },
    );
  };

  const choosePreset = (presets: HelpPresetButton[], presetId: string) =>
    makeCard(() => api.post<HelpCardResponse>('/api/help/card', { presetId }, { timeoutMs: LONG_TIMEOUT_MS }), presets);

  const elderSaid = (presets: HelpPresetButton[], clip: RecordedClip) =>
    makeCard(
      () =>
        api.postAudio<HelpCardResponse>('/api/help/card', clip.audio, {
          timeoutMs: LONG_TIMEOUT_MS,
          query: recognizedQuery(clip.text, MAX_NEED_CHARS),
        }),
      presets,
    );

  /** 翻译工作人员的回答：按住说普通话（录音）或文字输入 */
  const sendReply = (from: CardStep, send: () => Promise<HelpReplyResponse>) => {
    if (from.pending) return;
    const token = ++tokenRef.current;
    stopAudio();
    const waiting: CardStep = { kind: 'card', card: from.card, pending: true, ...(from.staffRetry !== undefined ? { staffRetry: from.staffRetry } : {}) };
    setStep(waiting);
    send().then(
      (res) => {
        if (token !== tokenRef.current) return;
        const next = stepAfterReply(from.card, res);
        setStep(next);
        speak(speechOfStep(next, lang));
      },
      (err: unknown) => {
        if (token !== tokenRef.current) return;
        // 求助卡已不在（如一键重置后重新送出）：从选择页重新开始
        if (isConflict(err)) loadPresets();
        else setStep({ ...waiting, pending: false, failed: true });
      },
    );
  };

  const staffSaid = (from: CardStep, clip: RecordedClip) =>
    sendReply(from, () =>
      api.postAudio<HelpReplyResponse>('/api/help/reply', clip.audio, {
        timeoutMs: LONG_TIMEOUT_MS,
        query: recognizedQuery(clip.text, MAX_REPLY_CHARS),
      }),
    );

  const staffTyped = (from: CardStep, text: string) =>
    sendReply(from, () => api.post<HelpReplyResponse>('/api/help/reply', { text, typed: true }, { timeoutMs: LONG_TIMEOUT_MS }));

  /** 录不了音：之后都不显示按住说 */
  const blocked = (err: RecorderError) => setMic(err);
  /** 录音失败（如麦克风被占用）：提示再点一次 */
  const recordFailed = () => setStep((s) => (s.kind === 'choose' || s.kind === 'card' ? { ...s, failed: true } : s));

  const close = () => {
    tokenRef.current += 1;
    stopHelpSpeech();
    onClose();
  };

  if (photo) return <PhotoFlow file={photo} lang={lang} onHome={close} onHelp={() => setPhoto(undefined)} />;

  switch (step.kind) {
    case 'loading':
      return <MessageScreen label="求助" text={HELP_TEXT.loading} tone="status" onClose={close} />;
    case 'loadFailed':
      return <MessageScreen label="求助" text={HELP_TEXT.failed} tone="error" onRetry={loadPresets} onClose={close} />;
    case 'noTrip':
      return <MessageScreen label="求助" text={HELP_TEXT.noTrip} tone="alert" onClose={close} />;
    case 'making':
      return <MessageScreen label="正在写求助卡" text={HELP_TEXT.making} tone="status" onClose={close} />;
    case 'choose': {
      const { presets } = step;
      return (
        <ChooseScreen
          presets={presets}
          {...(step.retry ? { retry: step.retry } : {})}
          failed={step.failed === true}
          lang={lang}
          canRecord={canRecord}
          browserAsr={browserAsr}
          {...(operatorHint ? { operatorHint } : {})}
          onPreset={(id) => choosePreset(presets, id)}
          onRecorded={(clip) => elderSaid(presets, clip)}
          onBlocked={blocked}
          onRecordFailed={recordFailed}
          onReplay={() => speak(stepSpeech)}
          onClose={close}
          onPhoto={(file) => {
            stopHelpSpeech();
            setPhoto(file);
          }}
        />
      );
    }
    case 'card': {
      const from = step;
      return (
        <HelpCardScreen
          card={step.card}
          {...(leg ? { transport: {
            number: leg.productId,
            from: leg.fromName,
            to: leg.toName,
            departTime: timeOf(leg.departAt),
            ...(gate ? { gate } : {}),
          } } : {})}
          {...(step.staffRetry !== undefined ? { staffRetry: step.staffRetry } : {})}
          pending={step.pending === true}
          failed={step.failed === true}
          canRecord={canRecord}
          browserAsr={browserAsr}
          {...(operatorHint ? { operatorHint } : {})}
          onStaffRecorded={(clip) => staffSaid(from, clip)}
          onStaffTyped={(text) => staffTyped(from, text)}
          onBlocked={blocked}
          onRecordFailed={recordFailed}
          onReplay={() => speak(stepSpeech)}
          onClose={close}
        />
      );
    }
    case 'reply': {
      const { card } = step;
      return (
        <HelpReplyScreen
          reply={step.reply}
          speaking={speaking}
          needsUnlock={audio.needsUnlock}
          onUnlock={() => audio.unlock()}
          onReplay={() => speak(stepSpeech)}
          onAskAgain={() => {
            tokenRef.current += 1;
            stopHelpSpeech();
            setStep({ kind: 'card', card });
          }}
          onClose={close}
        />
      );
    }
  }
}
