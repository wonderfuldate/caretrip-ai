// 已保存的长辈画像（需求 24.3、24.4）：按长辈列出上次保存的条目，可以修改、删除（先二次确认），也可以删除整位长辈的画像。
// 接口见 server/routes/profiles.ts；修改和删除立即写盘，下次提交出行信息时不再带出删除的内容。
import { useCallback, useEffect, useId, useState } from 'react';
import { CARE_DIMENSION_NAMES, type CareDimension } from '../../../../shared/types';
import { api, errorMessage } from '../../common';
import { PROFILE_SOURCE_NAMES } from './logic';
import { Sheet } from './Sheet';
import { useAction } from './useAction';

const TEXT_MAX = 200;

export interface SavedProfileItemView {
  dimension: CareDimension;
  text: string;
  source: 'answer' | 'inferred';
  savedAt: string;
}

export interface SavedElderView {
  key: string;
  title: string;
  name: string;
  phone?: string;
  items: SavedProfileItemView[];
  savedAt: string;
  updatedAt: string;
}

interface ListResponse {
  elders: SavedElderView[];
}

/** 已保存的画像列表（GET /api/profiles）；elders 为 undefined 表示还在加载 */
export function useSavedProfiles() {
  const [elders, setElders] = useState<SavedElderView[]>();
  const [error, setError] = useState<string>();
  const reload = useCallback(async () => {
    try {
      setElders((await api.get<ListResponse>('/api/profiles')).elders);
      setError(undefined);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { elders, error, reload, setElders };
}

const itemPath = (key: string, index: number) => `/api/profiles/${encodeURIComponent(key)}/items/${index}`;

function SavedRow({
  entryKey,
  index,
  item,
  onChange,
}: {
  entryKey: string;
  index: number;
  item: SavedProfileItemView;
  onChange: (elders: SavedElderView[]) => void;
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'delete'>('view');
  const [text, setText] = useState(item.text);
  const action = useAction();
  const uid = useId();

  const save = async () => {
    const t = text.trim();
    if (t === '' || t === item.text) {
      setMode('view');
      return;
    }
    const ok = await action.run(async () => onChange((await api.patch<ListResponse>(itemPath(entryKey, index), { text: t })).elders));
    if (ok) setMode('view');
  };
  const remove = () => action.run(async () => onChange((await api.delete<ListResponse>(itemPath(entryKey, index))).elders));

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
            <button type="submit" className="cx-btn cx-btn-sm" disabled={action.pending || text.trim() === ''}>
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
          <span className="pl-src is-dim">{CARE_DIMENSION_NAMES[item.dimension] ?? item.dimension}</span>
          <span className={`pl-src is-${item.source}`}>
            <span className="sr-only">来源：</span>
            {PROFILE_SOURCE_NAMES[item.source] ?? item.source}
          </span>
          {mode === 'view' ? (
            <div className="pl-prof-tools">
              <button
                type="button"
                className="cx-link"
                disabled={action.pending}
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
                disabled={action.pending}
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
          <p>删除这条画像？下次下单时不再带出。</p>
          <div className="pl-prof-btns">
            <button type="button" className="cx-btn cx-btn-sm pl-btn-danger" disabled={action.pending} onClick={() => void remove()}>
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

function SavedElder({ entry, onChange }: { entry: SavedElderView; onChange: (elders: SavedElderView[]) => void }) {
  const [confirming, setConfirming] = useState(false);
  const action = useAction();
  const headingId = useId();
  const removeAll = () =>
    action.run(async () => onChange((await api.delete<ListResponse>(`/api/profiles/${encodeURIComponent(entry.key)}`)).elders));
  return (
    <section className="pl-sec pl-prof-elder" aria-labelledby={headingId}>
      <h3 className="pl-sec-title" id={headingId}>
        {entry.title} {entry.name}
        <span className="cx-card-sub">{entry.items.length} 条</span>
      </h3>
      <ul className="pl-prof-list">
        {entry.items.map((item, i) => (
          <SavedRow key={`${entry.key}-${i}-${item.text}`} entryKey={entry.key} index={i} item={item} onChange={onChange} />
        ))}
      </ul>
      {confirming ? (
        <div className="pl-prof-confirm" role="group" aria-label={`确认删除${entry.title}的画像`}>
          <p>删除{entry.title}已保存的全部画像？下次下单时不再带出。</p>
          <div className="pl-prof-btns">
            <button type="button" className="cx-btn cx-btn-sm pl-btn-danger" disabled={action.pending} onClick={() => void removeAll()}>
              {action.pending ? '正在删除…' : '确认删除'}
            </button>
            <button
              type="button"
              className="cx-btn cx-btn-sm cx-btn-ghost"
              disabled={action.pending}
              autoFocus
              onClick={() => {
                setConfirming(false);
                action.clearError();
              }}
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="cx-link pl-danger pl-saved-remove" onClick={() => setConfirming(true)}>
          删除{entry.title}的全部画像
        </button>
      )}
      {action.error ? (
        <p className="cx-error-text" role="alert">
          {action.error}
        </p>
      ) : null}
    </section>
  );
}

export interface SavedProfilesSheetProps {
  onClose: () => void;
  /** 列表变化后（修改、删除）通知外面，如更新入口上的人数 */
  onChange?: (elders: SavedElderView[]) => void;
}

/** 已保存的长辈画像抽屉：打开时拉取列表 */
export function SavedProfilesSheet({ onClose, onChange }: SavedProfilesSheetProps) {
  const { elders, error, reload, setElders } = useSavedProfiles();
  const update = useCallback(
    (next: SavedElderView[]) => {
      setElders(next);
      onChange?.(next);
    },
    [setElders, onChange],
  );
  return (
    <Sheet id="pl-saved-sheet" title="已保存的长辈画像" onClose={onClose}>
      <p className="pl-prof-intro">下次给同一位长辈下单时，AI 会自动带出这些情况，不用再回答一遍。说得不对可以修改或删除。</p>
      {elders === undefined ? (
        error ? (
          <div role="alert">
            <p className="cx-error-text">加载失败：{error}</p>
            <button type="button" className="cx-link" onClick={() => void reload()}>
              重新加载
            </button>
          </div>
        ) : (
          <p className="cx-muted" role="status">
            正在加载…
          </p>
        )
      ) : elders.length === 0 ? (
        <p className="cx-muted">还没有保存的画像。订单完成后可以在看护面板保存。</p>
      ) : (
        elders.map((e) => <SavedElder key={e.key} entry={e} onChange={update} />)
      )}
    </Sheet>
  );
}
