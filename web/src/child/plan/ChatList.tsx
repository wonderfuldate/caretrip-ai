// 对话列表：子女的话在右侧气泡，AI 的回复在左侧气泡（合计和预算的句子高亮，需求 6.7），
// 进度类消息居中显示；出错提示旁边有“重试”按钮（POST /api/planner/retry，design.md Error Handling），
// 出错后又有新消息时（如答完了追问，回答要等重试成功后才交给 AI）重试按钮放在对话末尾。
// 模型输出只按纯文本渲染。
import type { ReactNode } from 'react';
import type { ChatMessage } from '../../../../shared/types';
import { api } from '../../common';
import { highlightSegments, lastErrorIndex } from './logic';
import { useAction } from './useAction';

export function AiAvatar() {
  return (
    <span className="pl-avatar" aria-hidden="true">
      AI
    </span>
  );
}

/** AI 回复的正文：合计和预算的句子高亮 */
export function ReplyText({ text }: { text: string }) {
  return (
    <>
      {highlightSegments(text).map((s, i) =>
        s.mark ? (
          <mark key={i} className={`pl-mark is-${s.mark}`}>
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </>
  );
}

function RetryBox({ reason, note }: { reason: string | undefined; note?: string | undefined }) {
  const retry = useAction();
  return (
    <div className="pl-retry">
      {note ? <p className="pl-retry-note">{note}</p> : null}
      {reason ? <p className="pl-retry-reason">原因：{reason}</p> : null}
      <button
        type="button"
        className="cx-btn cx-btn-sm"
        disabled={retry.pending}
        onClick={() => void retry.run(() => api.post('/api/planner/retry'))}
      >
        {retry.pending ? '正在重试…' : '重试'}
      </button>
      {retry.error ? (
        <p className="cx-error-text" role="alert">
          {retry.error}
        </p>
      ) : null}
    </div>
  );
}

export interface ChatListProps {
  chat: readonly ChatMessage[];
  /** 上一轮出错且没有在规划中时为出错原因（显示重试按钮）；否则为 undefined */
  retryReason: string | undefined;
  canRetry: boolean;
  /** 已回答、还没交给 AI 的追问条数（上一轮出错时要等重试成功后才会交给 AI） */
  heldAnswers?: number;
  /** 列表末尾的内容（规划进度、推荐目的地、追问等），放在同一个对话流里 */
  children?: ReactNode;
}

export function ChatList({ chat, retryReason, canRetry, heldAnswers = 0, children }: ChatListProps) {
  const lastError = canRetry ? lastErrorIndex(chat) : -1;
  // 出错提示之后又有了新消息（如出错后回答了追问）时，重试按钮挪到对话末尾，免得被新消息顶上去看不到
  const retryAtEnd = canRetry && (lastError < 0 || lastError < chat.length - 1);
  const errorAt = retryAtEnd ? -1 : lastError;
  const endText = lastError >= 0 ? '上一轮 AI 没有响应，请点重试' : 'AI 暂时没有响应，请点重试';
  const heldNote = heldAnswers > 0 ? '你的回答已记下，重试完成后 AI 会根据回答一起调整方案。' : undefined;
  return (
    <div className="pl-chat" role="log" aria-label="和 AI 的对话">
      <ol className="pl-msgs">
        {chat.map((m, i) => {
          const key = `${i}-${m.at}`;
          if (m.role === 'progress') {
            return (
              <li key={key} className="pl-msg is-note">
                {m.text}
              </li>
            );
          }
          if (m.role === 'child') {
            return (
              <li key={key} className="pl-msg is-child">
                <div className="pl-bubble">
                  <span className="sr-only">我说：</span>
                  {m.text}
                </div>
              </li>
            );
          }
          return (
            <li key={key} className={`pl-msg is-ai${m.error ? ' is-error' : ''}`}>
              <AiAvatar />
              <div className="pl-bubble">
                <span className="sr-only">AI：</span>
                <ReplyText text={m.text} />
                {i === errorAt ? <RetryBox reason={retryReason} note={heldNote} /> : null}
              </div>
            </li>
          );
        })}
        {retryAtEnd ? (
          <li className="pl-msg is-ai is-error">
            <AiAvatar />
            <div className="pl-bubble">
              <span className="sr-only">AI：</span>
              {endText}
              <RetryBox reason={retryReason} note={heldNote} />
            </div>
          </li>
        ) : null}
        {children}
      </ol>
    </div>
  );
}
