// 求助流程的各屏（任务 10.4；需求 16、26）。每屏只突出一个主要操作，最下面固定是“回到首页”。
// 状态和接口调用在 HelpFlow.tsx；这里只负责显示。样式见 help.css（e-help- 前缀）。
import { useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { HelpCard, HelpPresetButton } from '../../../../shared/types';
import type { RecorderError, SpeechLang } from '../../common';
import { HelpIcon, HomeIcon } from '../home/icons';
import { ElderScreen, ReplayButton, SoundUnlockButton, SpeakerIcon, SpeakingHint } from '../parts';
import { PhotoButton } from '../photo/PhotoAnswerScreen';
import { HoldToRecord, type RecordedClip } from './HoldToRecord';
import { cardLines, HELP_TEXT, MAX_REPLY_CHARS, showMandarin, typedReplyText, type ElderRetry, type ReplyView } from './logic';

/** 回到首页：每一屏最下面（需求 26.6）；回答页上它是主按钮 */
export function HomeButton({ onClick, primary = false }: { onClick: () => void; primary?: boolean }) {
  return (
    <button type="button" className={`e-btn ${primary ? 'e-btn-primary' : 'e-btn-secondary'}`} aria-label="回到首页" onClick={onClick}>
      <HomeIcon />
      回到首页
    </button>
  );
}

// ---------------------------------------------------------------------------
// 一句话的屏：请稍等、正在写求助卡、还没有收到行程卡、没有成功
// ---------------------------------------------------------------------------

export interface MessageScreenProps {
  label: string;
  text: string;
  /** status：等待中；alert：需要长辈知道（回到首页为主按钮）；error：没有成功（“再试一次”为主按钮） */
  tone: 'status' | 'alert' | 'error';
  onRetry?: () => void;
  onClose: () => void;
}

export function MessageScreen({ label, text, tone, onRetry, onClose }: MessageScreenProps) {
  return (
    <ElderScreen
      label={label}
      className="e-help"
      actions={
        <>
          {onRetry ? (
            <button type="button" className="e-btn e-btn-primary" aria-label="再试一次" onClick={onRetry}>
              再试一次
            </button>
          ) : null}
          <HomeButton onClick={onClose} primary={tone === 'alert'} />
        </>
      }
    >
      {tone === 'error' ? (
        <p className="e-error e-help-error-big" role="alert">
          {text}
        </p>
      ) : (
        <p className="e-hero" role={tone === 'alert' ? 'alert' : 'status'} aria-live="polite">
          {text}
        </p>
      )}
    </ElderScreen>
  );
}

// ---------------------------------------------------------------------------
// 选择页：要问什么？4 个常用求助大按钮 + 按住说
// ---------------------------------------------------------------------------

export interface ChooseScreenProps {
  presets: HelpPresetButton[];
  /** 没听清长辈说的话：方言请再讲一次 */
  retry?: ElderRetry;
  failed?: boolean;
  lang: SpeechLang;
  canRecord: boolean;
  browserAsr: boolean;
  /** 录不了音时给演示操作员的一行小字 */
  operatorHint?: string;
  onPreset: (id: string) => void;
  onRecorded: (clip: RecordedClip) => void;
  onBlocked: (err: RecorderError) => void;
  onRecordFailed: () => void;
  onReplay: () => void;
  onClose: () => void;
  /** 拍照问路（任务 13.1）：拍或选了一张指示牌照片 */
  onPhoto?: (file: File) => void;
}

export function ChooseScreen(props: ChooseScreenProps) {
  const { presets, retry, failed, lang, canRecord, browserAsr, operatorHint } = props;
  return (
    <ElderScreen label="求助" className="e-help e-help-choose" actions={<HomeButton onClick={props.onClose} />}>
      {retry ? (
        <>
          <p className="e-help-retry" role="alert">
            {retry.dialect}
          </p>
          <div className="e-help-center">
            <ReplayButton onClick={props.onReplay} />
          </div>
        </>
      ) : (
        <h1 className="e-hero">{HELP_TEXT.title}</h1>
      )}
      {failed ? (
        <p className="e-error" role="alert">
          {HELP_TEXT.failed}
        </p>
      ) : null}
      {presets.length > 0 ? (
        <div className="e-help-presets" role="group" aria-label="常用求助">
          {presets.map((p) => (
            <button key={p.id} type="button" className="e-btn e-help-preset" aria-label={p.label} onClick={() => props.onPreset(p.id)}>
              <HelpIcon />
              {p.label}
            </button>
          ))}
        </div>
      ) : null}
      {props.onPhoto ? <PhotoButton onPick={props.onPhoto} /> : null}
      {canRecord ? (
        <HoldToRecord
          label={HELP_TEXT.holdElder}
          recognitionLang={lang}
          browserAsr={browserAsr}
          onRecorded={props.onRecorded}
          onBlocked={props.onBlocked}
          onFailed={props.onRecordFailed}
        />
      ) : operatorHint ? (
        <p className="e-help-operator">{operatorHint}</p>
      ) : null}
    </ElderScreen>
  );
}

// ---------------------------------------------------------------------------
// 求助卡页（给工作人员看）
// ---------------------------------------------------------------------------

export interface HelpCardScreenProps {
  card: HelpCard;
  /** 仅使用当前真实交通段；没有具体检票口时不展示猜测的编号。 */
  transport?: { number: string; from: string; to: string; departTime: string; gate?: { label: string; value: string } };
  /** 没听清工作人员的回答：请再说一遍（同时显示文字输入框） */
  staffRetry?: string;
  /** 正在翻译 */
  pending: boolean;
  failed: boolean;
  canRecord: boolean;
  browserAsr: boolean;
  operatorHint?: string;
  onStaffRecorded: (clip: RecordedClip) => void;
  onStaffTyped: (text: string) => void;
  onBlocked: (err: RecorderError) => void;
  onRecordFailed: () => void;
  onReplay: () => void;
  onClose: () => void;
}

export function HelpCardScreen(props: HelpCardScreenProps) {
  const { card, transport, staffRetry, pending, failed, canRecord, browserAsr, operatorHint } = props;
  const typing = !canRecord || staffRetry !== undefined;
  const dialect = card.dialectName.trim() || '普通话';
  return (
    <ElderScreen
      label="求助卡"
      className="e-help e-help-cardpage"
      actions={
        <>
          {canRecord ? (
            <HoldToRecord
              label={HELP_TEXT.holdStaff}
              recognitionLang="cmn"
              browserAsr={browserAsr}
              busy={pending}
              busyLabel={HELP_TEXT.translating}
              onRecorded={props.onStaffRecorded}
              onBlocked={props.onBlocked}
              onFailed={props.onRecordFailed}
            />
          ) : null}
          <HomeButton onClick={props.onClose} />
        </>
      }
    >
      {/* 给长辈：把手机给工作人员看 */}
      <div className="e-help-top">
        <p className="e-help-show">
          {HELP_TEXT.showStaff.map((part) => (
            <span key={part}>{part}</span>
          ))}
        </p>
        <button type="button" className="e-btn e-btn-secondary" onClick={props.onReplay}>
          <SpeakerIcon />重听
        </button>
      </div>
      {/* 给工作人员：普通话大字求助卡 */}
      <section className="e-help-card" aria-label="求助卡" lang="zh-CN">
        <p className="e-help-language">我只会讲{dialect}</p>
        {card.need.trim() ? <h1 className="e-help-need">您好，{card.need}</h1> : cardLines(card).map((line, i) => <p key={i}>{line}</p>)}
        {transport ? (
          <div className="e-help-transport" aria-label="当前交通信息">
            <div className="e-help-transport-top"><strong>{transport.number}</strong><span><b>{transport.departTime}</b> 出发</span></div>
            <div className="e-help-route"><strong>{transport.from}</strong><span aria-label="到">→</span><strong>{transport.to}</strong></div>
            {transport.gate ? <div className="e-help-gate"><span>{transport.gate.label}</span><strong>{transport.gate.value}</strong></div> : null}
          </div>
        ) : null}
      </section>
      {failed ? (
        <p className="e-error e-help-staff-msg" role="alert">
          {HELP_TEXT.failed}
        </p>
      ) : staffRetry !== undefined ? (
        <p className="e-help-staff-retry e-help-staff-msg" role="alert">
          {staffRetry}
        </p>
      ) : (
        <p className="e-help-note">{canRecord ? '请说普通话' : '请在下方输入'}，手机会用{dialect}播报。</p>
      )}
      {typing ? <StaffTyping pending={pending} primary={!canRecord} onSend={props.onStaffTyped} /> : null}
      {!canRecord && operatorHint ? <p className="e-help-operator">{operatorHint}</p> : null}
    </ElderScreen>
  );
}

/** 工作人员的文字输入框（长辈端唯一的输入框，需求 16.6、26.8） */
function StaffTyping({ pending, primary, onSend }: { pending: boolean; primary: boolean; onSend: (text: string) => void }) {
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const send = () => {
    if (pending) return;
    const text = typedReplyText(value);
    if (!text) {
      inputRef.current?.focus();
      return;
    }
    onSend(text);
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };
  // 回车发送，Shift+回车换行（输入法组字时的回车不算）
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <form className="e-help-type" onSubmit={onSubmit}>
      <textarea
        ref={inputRef}
        className="e-help-input"
        rows={2}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={HELP_TEXT.typePlaceholder}
        aria-label="工作人员输入回答"
        maxLength={MAX_REPLY_CHARS}
        enterKeyHint="send"
        autoComplete="off"
        lang="zh-CN"
      />
      <button
        type="submit"
        className={`e-btn ${primary ? 'e-btn-primary' : 'e-btn-secondary'} e-help-send${pending ? ' is-pending' : ''}`}
        aria-label="发送"
        aria-disabled={pending}
        aria-busy={pending}
      >
        {pending ? '请稍等' : '发送'}
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------
// 回答页（给长辈看）：方言大字 + 普通话原文
// ---------------------------------------------------------------------------

export interface HelpReplyScreenProps {
  reply: ReplyView;
  speaking: boolean;
  needsUnlock: boolean;
  onUnlock: () => void;
  onReplay: () => void;
  /** 再问一句：回到求助卡页，工作人员可以继续按住说 */
  onAskAgain: () => void;
  onClose: () => void;
}

export function HelpReplyScreen({ reply, speaking, needsUnlock, onUnlock, onReplay, onAskAgain, onClose }: HelpReplyScreenProps) {
  return (
    <ElderScreen
      label="工作人员的回答"
      className="e-help e-help-replypage"
      actions={
        <>
          {needsUnlock ? <SoundUnlockButton onClick={onUnlock} /> : null}
          <div className="e-help-row">
            <ReplayButton onClick={onReplay} speaking={speaking} />
            <button type="button" className="e-btn e-btn-secondary" aria-label="再问一句" onClick={onAskAgain}>
              再问一句
            </button>
          </div>
          <HomeButton onClick={onClose} primary />
        </>
      }
    >
      <h1 className="e-heading">{HELP_TEXT.staffHeading}</h1>
      <section className="e-help-answer" aria-label="工作人员的回答">
        <p className="e-help-answer-dialect">{reply.dialect}</p>
        {showMandarin(reply) ? (
          <p className="e-help-answer-mandarin" lang="zh-CN">
            普通话原文：{reply.mandarin}
          </p>
        ) : null}
      </section>
      <SpeakingHint active={speaking} />
    </ElderScreen>
  );
}
