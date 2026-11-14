// 关怀追问卡片（需求 4.3、4.4、4.6）：抬头是“称呼 · 关怀维度”，下面是问题、快捷选项、“自己说”和“不清楚，跳过”。
// 回答或跳过都发 POST /api/care-answer；这一批都处理完后服务端自动开始一轮（返回 202），进度见对话末尾。
// 规划进行中也可以回答，回答会在这一轮结束后一起交给 AI。
import { useId, useState } from 'react';
import type { CareQuestion, Elder } from '../../../../shared/types';
import { api } from '../../common';
import { AiAvatar } from './ChatList';
import { questionLabel } from './logic';
import { useAction } from './useAction';

const ANSWER_MAX = 200;

function QuestionCard({ q, elders }: { q: CareQuestion; elders: readonly Elder[] }) {
  const action = useAction();
  const [custom, setCustom] = useState(false);
  const [text, setText] = useState('');
  const uid = useId();
  const titleId = `${uid}-q`;
  const inputId = `${uid}-in`;

  const answer = (value: string | null) =>
    void action.run(() => api.post('/api/care-answer', { questionId: q.id, answer: value }));

  return (
    <li className="pl-qcard">
      <p className="pl-qcard-tag">{questionLabel(q, elders)}</p>
      <p className="pl-qcard-text" id={titleId}>
        {q.text}
      </p>
      {q.options.length > 0 ? (
        <div className="pl-options" role="group" aria-labelledby={titleId}>
          {q.options.map((o) => (
            <button key={o} type="button" className="pl-option" disabled={action.pending} onClick={() => answer(o)}>
              {o}
            </button>
          ))}
        </div>
      ) : null}
      {custom ? (
        <form
          className="pl-qcard-form"
          onSubmit={(e) => {
            e.preventDefault();
            const t = text.trim();
            if (t !== '') answer(t);
          }}
        >
          <label className="sr-only" htmlFor={inputId}>
            自己说：{q.text}
          </label>
          <input
            id={inputId}
            className="pl-qcard-input"
            type="text"
            value={text}
            maxLength={ANSWER_MAX}
            placeholder="说说具体情况"
            enterKeyHint="send"
            autoComplete="off"
            autoFocus
            onChange={(e) => setText(e.target.value)}
          />
          <button type="submit" className="cx-btn cx-btn-sm" disabled={action.pending || text.trim() === ''}>
            发送
          </button>
        </form>
      ) : null}
      <div className="pl-qcard-actions">
        {custom ? (
          <button type="button" className="cx-link" disabled={action.pending} onClick={() => setCustom(false)}>
            收起
          </button>
        ) : (
          <button type="button" className="cx-link" disabled={action.pending} onClick={() => setCustom(true)}>
            自己说
          </button>
        )}
        <button type="button" className="cx-link pl-skip" disabled={action.pending} onClick={() => answer(null)}>
          不清楚，跳过
        </button>
      </div>
      {action.pending ? (
        <p className="cx-muted" role="status">
          正在提交…
        </p>
      ) : null}
      {action.error ? (
        <p className="cx-error-text" role="alert">
          {action.error}
        </p>
      ) : null}
    </li>
  );
}

export interface CareQuestionsProps {
  questions: readonly CareQuestion[];
  elders: readonly Elder[];
  busy: boolean;
  /** 上一轮出错、等待重试：答完的回答要等重试成功后才交给 AI */
  retryPending?: boolean;
}

export function CareQuestions({ questions, elders, busy, retryPending = false }: CareQuestionsProps) {
  if (questions.length === 0) return null;
  const hint = busy
    ? '可以先答，这一轮结束后 AI 会一起调整方案'
    : retryPending
      ? '上一轮 AI 没有响应，可以先答，点“重试”后 AI 会一起调整方案'
      : '都答完后，AI 会一起调整方案';
  return (
    <li className="pl-msg is-ai pl-questions">
      <AiAvatar />
      <section className="pl-bubble pl-questions-body" aria-label="AI 的关怀追问">
        <p className="pl-questions-head">
          想再了解 {questions.length} 件事
          <span className="cx-muted">{hint}</span>
        </p>
        <ul className="pl-qlist">
          {questions.map((q) => (
            <QuestionCard key={q.id} q={q} elders={elders} />
          ))}
        </ul>
      </section>
    </li>
  );
}
