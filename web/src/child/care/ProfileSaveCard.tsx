// 询问是否保存这次的长辈出行画像（需求 24.1，默认不保存）：行程卡送出后显示在看护面板顶部。
// 选择后（state.profileSave.asked）不再询问；保存了的改为一行小字，可以打开“已保存的画像”管理。
import '../plan/plan.css';
import { useState } from 'react';
import { eldersTitle } from '../../../../shared/trip-request';
import type { DemoState } from '../../../../shared/types';
import { api } from '../../common';
import { SavedProfilesSheet } from '../plan/SavedProfiles';
import { useAction } from '../plan/useAction';

export function ProfileSaveCard({ state }: { state: DemoState }) {
  const action = useAction();
  const [open, setOpen] = useState(false);
  if (!state.order || !state.request || !state.tripCard?.delivered) return null;
  const who = eldersTitle(state.request.elders);
  const asked = state.profileSave?.asked === true;

  if (asked) {
    if (!state.profileSave?.saved) return null;
    return (
      <>
        <p className="cc-profile-saved" role="status">
          已保存{who}的出行画像，可在“已保存的画像”里管理。
          <button type="button" className="cx-link" aria-haspopup="dialog" onClick={() => setOpen(true)}>
            查看
          </button>
        </p>
        {open ? <SavedProfilesSheet onClose={() => setOpen(false)} /> : null}
      </>
    );
  }

  return (
    <section className="cx-card cc-profile-save" aria-labelledby="cc-profile-save-title">
      <h2 className="cx-card-title" id="cc-profile-save-title">
        保存{who}这次的出行画像？
      </h2>
      <p className="cx-muted">下次下单时 AI 会记得，不用再回答一遍。</p>
      <div className="pl-prof-btns">
        <button
          type="button"
          className="cx-btn cx-btn-sm"
          disabled={action.pending}
          onClick={() => void action.run(() => api.post('/api/profiles/save', {}))}
        >
          保存
        </button>
        <button
          type="button"
          className="cx-btn cx-btn-sm cx-btn-ghost"
          disabled={action.pending}
          onClick={() => void action.run(() => api.post('/api/profiles/decline'))}
        >
          不用了
        </button>
      </div>
      {action.error ? (
        <p className="cx-error-text" role="alert">
          {action.error}
        </p>
      ) : null}
    </section>
  );
}
