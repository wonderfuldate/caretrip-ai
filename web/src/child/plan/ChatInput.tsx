// 底部输入栏（需求 6.1）：快捷短语 + 输入框 + 发送，POST /api/chat { text }。
// 规划进行中（busy）不能发送（服务端会返回 409），但可以先把话写好。
import { useId, useState } from 'react';
import { api } from '../../common';
import { useAction } from './useAction';

const TEXT_MAX = 500;

export interface ChatInputProps {
  busy: boolean;
  /** 快捷短语，点一下直接发送 */
  phrases: readonly string[];
}

export function ChatInput({ busy, phrases }: ChatInputProps) {
  const [text, setText] = useState('');
  const action = useAction();
  const uid = useId();
  const hintId = `${uid}-hint`;
  const blocked = busy || action.pending;

  const send = async (value: string, fromInput: boolean) => {
    const t = value.trim();
    if (t === '' || blocked) return;
    const ok = await action.run(() => api.post('/api/chat', { text: t }));
    if (ok && fromInput) setText((cur) => (cur.trim() === t ? '' : cur));
  };

  return (
    <div className="pl-inputbar">
      {phrases.length > 0 ? (
        <div className="pl-phrases" role="group" aria-label="快捷短语，点一下直接发送">
          {phrases.map((p) => (
            <button key={p} type="button" className="pl-phrase" disabled={blocked} onClick={() => void send(p, false)}>
              {p}
            </button>
          ))}
        </div>
      ) : null}
      <form
        className="pl-input-row"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text, true);
        }}
      >
        <label className="sr-only" htmlFor={`${uid}-input`}>
          对 AI 说
        </label>
        <input
          id={`${uid}-input`}
          className="pl-input"
          type="text"
          value={text}
          maxLength={TEXT_MAX}
          enterKeyHint="send"
          autoComplete="off"
          placeholder={busy ? 'AI 正在规划，可以先写好' : '想怎么改？如：酒店便宜一点'}
          aria-describedby={busy ? hintId : undefined}
          onChange={(e) => {
            setText(e.target.value);
            if (action.error) action.clearError();
          }}
        />
        <button type="submit" className="pl-send" disabled={blocked || text.trim() === ''}>
          {action.pending ? '发送中' : '发送'}
        </button>
      </form>
      {busy ? (
        <p className="pl-input-hint" id={hintId}>
          AI 正在规划，这一轮结束后就能发送
        </p>
      ) : null}
      {action.error ? (
        <p className="cx-error-text pl-input-error" role="alert">
          {action.error}
        </p>
      ) : null}
    </div>
  );
}
