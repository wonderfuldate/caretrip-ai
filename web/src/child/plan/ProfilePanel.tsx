// 长辈出行画像抽屉（需求 7.1～7.4）：按出行长辈分别列出、按关怀维度分组，每条标明来源（子女填写、子女回答、AI 推断）；
// 可以修改（PATCH /api/profile/:id { text }）或删除（DELETE /api/profile/:id，先二次确认）。
// 修改或删除后服务端让 AI 重新评估方案（返回 202，对话里会出现进度和说明）；规划进行中时不能修改（服务端返回 409）。
import { useCallback, useEffect, useId, useState } from 'react';
import { eldersTitle } from '../../../../shared/trip-request';
import type { Elder, PlanningState, ProfileItem } from '../../../../shared/types';
import { api } from '../../common';
import { groupProfile, PROFILE_SAVED_LABEL, PROFILE_SOURCE_NAMES, profileStatusOf, type ProfileNotice as Notice } from './logic';
import { Sheet } from './Sheet';
import { useAction } from './useAction';

const TEXT_MAX = 200;

/** 202 响应：开始了一轮重新评估 */
interface Accepted {
  turnId?: string;
}

function ProfileRow({ item, busy, onDone }: { item: ProfileItem; busy: boolean; onDone: (n: Notice) => void }) {
  const [mode, setMode] = useState<'view' | 'edit' | 'delete'>('view');
  const [text, setText] = useState(item.text);
  const action = useAction();
  const uid = useId();
  const path = `/api/profile/${encodeURIComponent(item.id)}`;
  const locked = busy || action.pending;

  const save = async () => {
    const t = text.trim();
    if (t === '' || t === item.text) {
      setMode('view');
      return;
    }
    let turnId: string | undefined;
    const ok = await action.run(async () => {
      turnId = (await api.patch<Accepted>(path, { text: t })).turnId;
    });
    if (ok) {
      setMode('view');
      onDone({ text: '已保存，AI 正在根据修改重新评估方案…', turnId });
    }
  };

  const remove = async () => {
    let turnId: string | undefined;
    const ok = await action.run(async () => {
      turnId = (await api.delete<Accepted>(path)).turnId;
    });
    if (ok) onDone({ text: '已删除，AI 正在重新评估方案…', turnId });
  };

  return (
    <li className={`pl-prof${mode !== 'view' ? ' is-active' : ''}`}>
      {mode === 'edit' ? (
        <form
          className="pl-prof-edit"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="sr-only" htmlFor={`${uid}-edit`}>
            修改画像内容
          </label>
          <textarea
            id={`${uid}-edit`}
            className="cx-textarea"
            value={text}
            maxLength={TEXT_MAX}
            rows={2}
            autoFocus
            onChange={(e) => setText(e.target.value)}
          />
          <div className="pl-prof-btns">
            <button type="submit" className="cx-btn cx-btn-sm" disabled={locked || text.trim() === ''}>
              {action.pending ? '正在保存…' : '保存'}
            </button>
            <button
              type="button"
              className="cx-btn cx-btn-sm cx-btn-ghost"
              disabled={action.pending}
              onClick={() => {
                setText(item.text);
                setMode('view');
                action.clearError();
              }}
            >
              取消
            </button>
          </div>
        </form>
      ) : (
        <div className="pl-prof-view">
          <p className="pl-prof-text">{item.text}</p>
          <span className={`pl-src is-${item.source}`}>
            <span className="sr-only">来源：</span>
            {PROFILE_SOURCE_NAMES[item.source] ?? item.source}
          </span>
          {item.saved ? <span className="pl-src is-saved">{PROFILE_SAVED_LABEL}</span> : null}
          {mode === 'view' ? (
            <div className="pl-prof-tools">
              <button
                type="button"
                className="cx-link"
                disabled={locked}
                aria-label={`修改：${item.text}`}
                onClick={() => {
                  setText(item.text);
                  setMode('edit');
                }}
              >
                修改
              </button>
              <button
                type="button"
                className="cx-link pl-danger"
                disabled={locked}
                aria-label={`删除：${item.text}`}
                onClick={() => setMode('delete')}
              >
                删除
              </button>
            </div>
          ) : null}
        </div>
      )}
      {mode === 'delete' ? (
        <div className="pl-prof-confirm" role="group" aria-label="确认删除">
          <p>删除这条画像？AI 会据此重新评估方案。</p>
          <div className="pl-prof-btns">
            <button type="button" className="cx-btn cx-btn-sm pl-btn-danger" disabled={locked} onClick={() => void remove()}>
              {action.pending ? '正在删除…' : '确认删除'}
            </button>
            <button
              type="button"
              className="cx-btn cx-btn-sm cx-btn-ghost"
              disabled={action.pending}
              autoFocus
              onClick={() => {
                setMode('view');
                action.clearError();
              }}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}
      {action.error ? (
        <p className="cx-error-text" role="alert">
          {action.error}
        </p>
      ) : null}
    </li>
  );
}

export interface ProfilePanelProps {
  profile: readonly ProfileItem[];
  elders: readonly Elder[];
  /** 规划助手的运行状态（DemoState.planning） */
  planning: PlanningState | undefined;
  onClose: () => void;
}

export function ProfilePanel({ profile, elders, planning, onClose }: ProfilePanelProps) {
  const busy = planning?.busy === true;
  /** 刚保存或删除后的提示（按服务端返回的那一轮显示进行中、出错或已完成，见 profileStatusOf） */
  const [notice, setNotice] = useState<Notice>();
  const [seen, setSeen] = useState(false);
  const turnId = planning?.turnId;
  useEffect(() => {
    if (notice?.turnId !== undefined && turnId === notice.turnId) setSeen(true);
  }, [notice, turnId]);
  const onDone = useCallback((n: Notice) => {
    setNotice(n);
    setSeen(false);
  }, []);
  const status = profileStatusOf(notice, seen, planning);
  const groups = groupProfile(profile, elders);
  return (
    <Sheet id="pl-profile-sheet" title={`${eldersTitle(elders)}的出行画像`} onClose={onClose}>
      <p className="pl-prof-intro">
        AI 根据你填写的信息和对话整理出的情况。说得不对可以修改或删除，AI 会重新评估方案。
      </p>
      <p className={`pl-prof-notice${status ? ` is-${status.tone}` : ''}`} role="status">
        {status?.text ?? ''}
      </p>
      {groups.map((g) => (
        <section key={g.elderId || 'other'} className="pl-sec pl-prof-elder" aria-labelledby={`pl-prof-${g.elderId || 'other'}`}>
          <h3 className="pl-sec-title" id={`pl-prof-${g.elderId || 'other'}`}>
            {g.title}
            <span className="cx-card-sub">{g.count} 条</span>
          </h3>
          {g.groups.length === 0 ? (
            <p className="cx-muted">还没有记录。回答 AI 的追问后，这里会整理出{g.title}的情况。</p>
          ) : (
            g.groups.map((d) => (
              <div key={d.dimension} className="pl-prof-dim">
                <h4 className="pl-prof-dim-name">{d.name}</h4>
                <ul className="pl-prof-list">
                  {d.items.map((item) => (
                    <ProfileRow key={item.id} item={item} busy={busy} onDone={onDone} />
                  ))}
                </ul>
              </div>
            ))
          )}
        </section>
      ))}
    </Sheet>
  );
}
