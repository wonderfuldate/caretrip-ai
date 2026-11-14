// 本程结束时告诉长辈的话（需求 18.7）：progress.ts 在状态中写入 tripCard.endNotice（普通话原文，ready 为 false），
// 这里订阅状态，发现还没就绪的 endNotice 就在后台用 speakText 改写成长辈方言并合成语音，完成后写回（ready 为 true）。
// 长辈操作和演示控制条触发的会合、入住都会写 endNotice，所以放在状态订阅里统一处理，不依赖是哪个接口触发的。
// speakText 不抛错：改写失败保留原文，合成失败没有 audioUrl；写回时 endNotice 已经换了（如一键重置）就丢弃。
import type { DemoState, EndNotice } from '../../shared/types';
import type { StateStore } from '../state/store';
import { speakText, type SpeakDeps } from '../tripcard/dialect';
import { elderDialectOf } from './progress';

export interface EndNoticeDeps extends SpeakDeps {
  store: StateStore;
  logger: Pick<Console, 'warn' | 'error'>;
}

export interface EndNoticeSpeaker {
  /** 停止订阅（进行中的合成完成后仍会写回） */
  stop(): void;
  /** 等待进行中的合成全部完成（测试用） */
  idle(): Promise<void>;
}

/** 订阅状态，为还没就绪的 endNotice 改写方言并合成语音。启动时状态里已有未就绪的（如服务重启）也会处理 */
export function startEndNoticeSpeaker(ctx: EndNoticeDeps): EndNoticeSpeaker {
  const inflight = new Map<string, Promise<void>>();

  const speak = async (notice: EndNotice, dialect: string): Promise<void> => {
    let patch: Pick<EndNotice, 'dialect' | 'audioUrl'>;
    try {
      const r = await speakText(ctx, notice.mandarin, dialect);
      patch = { dialect: r.dialectText || notice.mandarin, ...(r.audioUrl ? { audioUrl: r.audioUrl } : {}) };
    } catch (err) {
      ctx.logger.warn(`[elder] 本程结束的方言播报生成失败，只用文字：${(err as Error).message}`);
      patch = { dialect: notice.mandarin };
    }
    if (ctx.store.get().tripCard?.endNotice?.id !== notice.id) return;
    ctx.store.update((d) => {
      const n = d.tripCard?.endNotice;
      if (n?.id !== notice.id) return;
      n.dialect = patch.dialect;
      if (patch.audioUrl) n.audioUrl = patch.audioUrl;
      n.ready = true;
    });
  };

  const check = (state: DemoState) => {
    const notice = state.tripCard?.endNotice;
    if (!notice || notice.ready || inflight.has(notice.id)) return;
    const job = speak(notice, elderDialectOf(state))
      .catch((err: unknown) => ctx.logger.error('[elder] 写回本程结束的方言播报出错', err))
      .finally(() => inflight.delete(notice.id));
    inflight.set(notice.id, job);
  };

  const off = ctx.store.subscribe(check);
  check(ctx.store.get());
  return {
    stop: off,
    idle: async () => {
      while (inflight.size > 0) await Promise.all([...inflight.values()]);
    },
  };
}
