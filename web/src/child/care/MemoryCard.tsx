// 看护面板上的“回忆短片”卡片（任务 13.2；需求 23.1～23.3）：
// 没有短片 → “生成回忆短片”；生成中 → 进度；已生成 → 封面（第一张照片）、“播放”“下载”；失败 → 原因和“重试”。
// 下载在浏览器里录成 webm（common/memoryRecord.ts），按短片实际时长实时录制；浏览器不支持时隐藏按钮并说明原因。
import { useEffect, useRef, useState } from 'react';
import type { DemoState, MemoryResponse } from '../../../../shared/types';
import { api } from '../../common';
import { MemoryPlayer } from '../../common/MemoryPlayer';
import { MEMORY_TEXT, memoryCardViewOf, memoryFileNameOf } from '../../common/memory';
import { recordMemoryReel, recordUnsupportedReason, saveBlob } from '../../common/memoryRecord';
import { speechLangOf } from '../../elder/view';
import { useAction } from '../plan/useAction';

/** 生成可能要等模型和配音，最多 90 秒 */
const GENERATE_TIMEOUT_MS = 90_000;

export function MemoryCard({ state }: { state: DemoState }) {
  const action = useAction();
  const [playing, setPlaying] = useState(false);
  const [recording, setRecording] = useState<number | undefined>(undefined);
  const [recordError, setRecordError] = useState<string>();
  const abortRef = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => abortRef.current?.abort(), []);
  if (!state.tripCard?.delivered) return null;
  const view = memoryCardViewOf(state);
  const generate = () => void action.run(() => api.post<MemoryResponse>('/api/memory/generate', {}, { timeoutMs: GENERATE_TIMEOUT_MS }));
  const unsupported = recordUnsupportedReason();

  const download = async () => {
    if (view.kind !== 'ready' || recording !== undefined) return;
    const ac = new AbortController();
    abortRef.current = ac;
    setRecordError(undefined);
    setRecording(view.seconds);
    try {
      const blob = await recordMemoryReel(view.reel, (p) => setRecording(p.remainingSec), ac.signal);
      saveBlob(blob, memoryFileNameOf(view.reel));
    } catch (err) {
      if (!ac.signal.aborted) setRecordError(`视频文件没有生成成功：${(err as Error).message}`);
    } finally {
      if (abortRef.current === ac) abortRef.current = undefined;
      setRecording(undefined);
    }
  };

  return (
    <section className="cx-card cc-memory" aria-labelledby="cc-memory-title">
      <h2 className="cx-card-title" id="cc-memory-title">
        回忆短片
      </h2>
      {view.kind === 'none' ? (
        <>
          <p className="cx-muted">{view.hint}</p>
          <button type="button" className="cx-btn cx-btn-sm" disabled={!view.canGenerate || action.pending} onClick={generate}>
            {action.pending ? '正在生成…' : MEMORY_TEXT.generate}
          </button>
        </>
      ) : view.kind === 'generating' ? (
        <p className="cx-muted" role="status">
          {view.text}
        </p>
      ) : view.kind === 'failed' ? (
        <>
          <p className="cx-error-text" role="alert">
            {view.error}
          </p>
          <button type="button" className="cx-btn cx-btn-sm" disabled={action.pending} onClick={generate}>
            {action.pending ? '正在生成…' : MEMORY_TEXT.retry}
          </button>
        </>
      ) : (
        <>
          <button type="button" className="cc-memory-cover" aria-label={`播放回忆短片：${view.reel.title}`} onClick={() => setPlaying(true)}>
            <img src={view.reel.scenes[0]!.photoUrl} alt="" />
            <span className="cc-memory-meta">
              {view.reel.title} · {view.reel.scenes.length} 个场景 · 约 {view.seconds} 秒
            </span>
          </button>
          <div className="pl-prof-btns">
            <button type="button" className="cx-btn cx-btn-sm" onClick={() => setPlaying(true)}>
              {MEMORY_TEXT.play}
            </button>
            {unsupported ? null : (
              <button type="button" className="cx-btn cx-btn-sm cx-btn-ghost" disabled={recording !== undefined} onClick={() => void download()}>
                {MEMORY_TEXT.download}
              </button>
            )}
            <button type="button" className="cx-btn cx-btn-sm cx-btn-ghost" disabled={action.pending || recording !== undefined} onClick={generate}>
              {action.pending ? '正在生成…' : '重新生成'}
            </button>
          </div>
          {recording !== undefined ? (
            <p className="cx-muted" role="status">
              正在生成视频文件，约 {recording} 秒
            </p>
          ) : null}
          {unsupported ? <p className="cx-muted">{unsupported}</p> : null}
          {recordError ? (
            <p className="cx-error-text" role="alert">
              {recordError}
            </p>
          ) : null}
        </>
      )}
      {action.error ? (
        <p className="cx-error-text" role="alert">
          {action.error}
        </p>
      ) : null}
      {playing && view.kind === 'ready' ? (
        <MemoryPlayer reel={view.reel} side="child" lang={speechLangOf(state)} onClose={() => setPlaying(false)} />
      ) : null}
    </section>
  );
}
