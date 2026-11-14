// 看护面板时间线的公共写法：编号、来源、长辈称呼（需求 18.1、18.2）。
import type { DemoState, TimelineEntry } from '../../shared/types';

export type TimelineSource = TimelineEntry['source'];

/**
 * 在 store.update 的修改函数中追加一条时间线并返回它。
 * 编号用“当前版本 + 本条序号”，版本号只增不减（重置也不归零），所以不会重复。
 */
export function appendTimeline(draft: DemoState, entry: Omit<TimelineEntry, 'id'>): TimelineEntry {
  const full: TimelineEntry = { id: `tl-${draft.version + 1}-${draft.timeline.length + 1}`, ...entry };
  draft.timeline.push(full);
  return full;
}

/** 主联系人的称呼（如 妈妈）；还没有出行信息或取不到时用“长辈” */
export function primaryElderTitle(state: Pick<DemoState, 'request' | 'tripCard'>): string {
  const elders = state.request?.elders ?? [];
  const primary =
    elders.find((e) => e.isPrimary) ??
    (state.tripCard ? elders.find((e) => e.id === state.tripCard?.primaryElderId) : undefined);
  return primary?.title.trim() || '长辈';
}
