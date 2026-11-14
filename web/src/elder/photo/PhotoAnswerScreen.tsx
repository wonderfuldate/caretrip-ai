// 拍照问路的长辈端（任务 13.1；需求 22.1、22.3、26）：
// - PhotoButton：求助选择页上的“拍照问路”大按钮，点了打开相机（隐藏的 <input type="file" capture>），也可以选一张图；
// - PhotoFlow：缩小照片 → POST /api/elder/photo → “正在看，请稍等” → 回答页；
// - PushedPhotoAnswer：演示控制条用预置照片触发时，首页上整屏弹出同一个回答（看过的不再弹，本机刚拍的不弹）；
// - PhotoAnswerScreen：整屏回答页，方言大字、普通话小字、自动播报；“再听一遍”“回到首页”，看不清楚时加“去求助”。
// 整屏层盖住首页（position: fixed，以手机画框为准），在整屏提醒（z-index 100）之下。不显示技术信息。
import './photo.css';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import type { DemoState, PhotoAnswer, PhotoAskResponse } from '../../../../shared/types';
import { api, getAudioQueue, LONG_TIMEOUT_MS, playAudio, stopAudio, useAudioQueue, type SpeechLang } from '../../common';
import { HomeIcon } from '../home/icons';
import { ElderScreen, ReplayButton, SoundUnlockButton, SpeakingHint } from '../parts';
import {
  beginLocalPhoto,
  endLocalPhoto,
  fitWithin,
  isLocalPhotoPending,
  markPhotoAnswerSeen,
  PHOTO_JPEG_QUALITY,
  PHOTO_SPEECH_PREFIX,
  PHOTO_TEXT,
  photoErrorText,
  photoSpeechOf,
  pushedPhotoAnswer,
  readSeenPhotoAnswers,
  showMandarin,
} from './logic';

/** 停掉拍照问路自己的语音（正在播的，或被浏览器拦住、等着点一下再播的） */
function stopPhotoSpeech(): void {
  const v = getAudioQueue().getView();
  const key = v.current?.item.key ?? (v.needsUnlock ? v.last?.key : undefined);
  if (key?.startsWith(PHOTO_SPEECH_PREFIX)) stopAudio();
}

// ---------------------------------------------------------------------------
// 拍照按钮
// ---------------------------------------------------------------------------

export function PhotoButton({ onPick }: { onPick: (file: File) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // 清空，下次选同一张也会触发
    e.target.value = '';
    if (file) onPick(file);
  };
  return (
    <>
      <button type="button" className="e-btn e-photo-btn" aria-label={PHOTO_TEXT.button} onClick={() => inputRef.current?.click()}>
        <CameraIcon />
        {PHOTO_TEXT.button}
      </button>
      <input ref={inputRef} type="file" accept="image/*" capture="environment" hidden tabIndex={-1} aria-hidden="true" onChange={onChange} />
    </>
  );
}

/** 缩到长边 1280 像素以内的 JPEG；浏览器解不了（如个别 HEIC）时原样上传 JPEG、PNG、WebP，其他格式报错 */
async function shrinkPhoto(file: File): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file);
    const { width, height } = fitWithin(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', PHOTO_JPEG_QUALITY));
    if (blob) return blob;
  } catch {
    // 下面原样上传
  }
  if (['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return file;
  throw new Error('照片格式不支持');
}

// ---------------------------------------------------------------------------
// 长辈拍照问路的流程
// ---------------------------------------------------------------------------

type PhotoScreenState = { kind: 'waiting' } | { kind: 'answer'; answer: PhotoAnswer } | { kind: 'failed'; text: string };

export interface PhotoFlowProps {
  file: File;
  lang: SpeechLang;
  onHome: () => void;
  /** 回到求助的选择页 */
  onHelp: () => void;
}

export function PhotoFlow({ file, lang, onHome, onHelp }: PhotoFlowProps) {
  const [screen, setScreen] = useState<PhotoScreenState>({ kind: 'waiting' });

  useEffect(() => {
    let alive = true;
    stopAudio();
    beginLocalPhoto();
    let answerId: string | undefined;
    shrinkPhoto(file)
      .then((blob) =>
        api.request<PhotoAskResponse>('POST', '/api/elder/photo', { body: blob, contentType: blob.type || 'image/jpeg', timeoutMs: LONG_TIMEOUT_MS }),
      )
      .then(
        (res) => {
          answerId = res.id;
          if (alive) setScreen({ kind: 'answer', answer: res });
        },
        (err: unknown) => {
          if (alive) setScreen({ kind: 'failed', text: photoErrorText(err) });
        },
      )
      .finally(() => endLocalPhoto(answerId));
    return () => {
      alive = false;
      stopPhotoSpeech();
    };
  }, [file]);

  return <PhotoAnswerScreen screen={screen} lang={lang} onHome={onHome} onHelp={onHelp} />;
}

// ---------------------------------------------------------------------------
// 演示控制条触发的回答
// ---------------------------------------------------------------------------

export interface PushedPhotoAnswerProps {
  state: DemoState | undefined;
  /** 只在首页生效（打开流程、等待页不弹） */
  active: boolean;
  lang: SpeechLang;
  /** 看不清楚时“去求助”：打开首页的求助 */
  onHelp: () => void;
}

export function PushedPhotoAnswer({ state, active, lang, onHelp }: PushedPhotoAnswerProps) {
  const [shown, setShown] = useState<PhotoAnswer | undefined>(undefined);
  const baselined = useRef(false);
  const latestId = state?.lastPhotoAnswer?.id;
  const orderId = state?.tripCard?.orderId;

  useEffect(() => {
    if (!state) return;
    // 打开页面前就有的回答不弹出
    if (!baselined.current) {
      baselined.current = true;
      if (latestId) markPhotoAnswerSeen(latestId);
      return;
    }
    if (!active) return;
    const a = pushedPhotoAnswer(state, new Set(readSeenPhotoAnswers()), isLocalPhotoPending());
    if (a) {
      markPhotoAnswerSeen(a.id);
      setShown(a);
    }
    // 只在出现新的回答、回到首页时检查
  }, [latestId, active, state !== undefined]);

  // 行程卡换了（如一键重置）时收起
  useEffect(() => {
    if (shown && shown.orderId !== orderId) setShown(undefined);
  }, [orderId, shown]);

  if (!shown || !active) return null;
  const close = () => {
    stopPhotoSpeech();
    setShown(undefined);
  };
  return (
    <PhotoAnswerScreen
      key={shown.id}
      screen={{ kind: 'answer', answer: shown }}
      lang={lang}
      onHome={close}
      onHelp={() => {
        close();
        onHelp();
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// 整屏回答页
// ---------------------------------------------------------------------------

export interface PhotoAnswerScreenProps {
  screen: PhotoScreenState;
  lang: SpeechLang;
  onHome: () => void;
  onHelp: () => void;
}

const LABELS: Record<PhotoScreenState['kind'], string> = { waiting: '正在看', answer: '拍照问路', failed: '没有成功' };

export function PhotoAnswerScreen({ screen, lang, onHome, onHelp }: PhotoAnswerScreenProps) {
  const audio = useAudioQueue();
  const layerRef = useRef<HTMLDivElement>(null);
  const firstRef = useRef<HTMLButtonElement>(null);
  const answer = screen.kind === 'answer' ? screen.answer : undefined;
  const speech = answer ? photoSpeechOf(answer, lang) : undefined;
  const speaking = speech !== undefined && audio.current?.item.key === speech.key;
  const unclear = answer?.matched === false || screen.kind === 'failed';

  // 有回答时自动播报一次；离开时停掉
  useEffect(() => {
    if (speech) void playAudio(speech, { interrupt: true });
  }, [speech?.key]);
  useEffect(() => () => stopPhotoSpeech(), []);

  // 焦点放到主按钮上
  useEffect(() => {
    if (!layerRef.current?.contains(document.activeElement)) firstRef.current?.focus({ preventScroll: true });
  }, [screen.kind]);

  const home = (primary: boolean) => (
    <button
      ref={primary ? firstRef : undefined}
      type="button"
      className={`e-btn ${primary ? 'e-btn-primary' : 'e-btn-secondary'}`}
      aria-label={PHOTO_TEXT.home}
      onClick={onHome}
    >
      <HomeIcon />
      {PHOTO_TEXT.home}
    </button>
  );

  const actions = (
    <>
      {unclear ? (
        <button ref={firstRef} type="button" className="e-btn e-btn-primary" aria-label={PHOTO_TEXT.help} onClick={onHelp}>
          {PHOTO_TEXT.help}
        </button>
      ) : null}
      {speech && audio.needsUnlock ? <SoundUnlockButton onClick={() => audio.unlock()} /> : null}
      {speech ? <ReplayButton onClick={() => void playAudio(speech, { interrupt: true })} speaking={speaking} onSkip={stopPhotoSpeech} /> : null}
      {home(!unclear && screen.kind !== 'waiting')}
    </>
  );

  // 整屏层（position: fixed）盖住首页，里面用长辈端统一的 ElderScreen 布局：主体居中，按钮在底部
  return (
    <div ref={layerRef} className={`e-photo-layer e-photo-${screen.kind}`} role="dialog" aria-modal="true" aria-label={LABELS[screen.kind]}>
      <ElderScreen label={LABELS[screen.kind]} actions={actions}>
        <div className="e-photo-body" aria-live="polite">
          {screen.kind === 'waiting' ? (
            <>
              <WaitIcon />
              <p className="e-hero">{PHOTO_TEXT.waiting}</p>
            </>
          ) : screen.kind === 'failed' ? (
            <p className="e-photo-say e-photo-center" role="alert">
              {screen.text}
            </p>
          ) : (
            <>
              <img className="e-photo-thumb" src={screen.answer.photoUrl} alt={PHOTO_TEXT.photoAlt} />
              <p className="e-photo-say">{screen.answer.dialect}</p>
              {showMandarin(screen.answer) ? (
                <p className="e-photo-mandarin" lang="zh-CN">
                  普通话：{screen.answer.mandarin}
                </p>
              ) : null}
              <SpeakingHint active={speaking} />
            </>
          )}
        </div>
      </ElderScreen>
    </div>
  );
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

function CameraIcon() {
  return (
    <svg className="e-icon" {...svgProps} strokeWidth={2.2}>
      <path d="M4 8h3l1.6-2.4h6.8L17 8h3v11H4z" />
      <circle cx="12" cy="13.2" r="3.4" />
    </svg>
  );
}

function WaitIcon() {
  return (
    <svg className="e-photo-icon e-photo-spin" {...svgProps} strokeWidth={2.4}>
      <circle cx="12" cy="12" r="8.5" opacity={0.25} />
      <path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" />
    </svg>
  );
}
