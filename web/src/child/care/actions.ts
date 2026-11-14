// 看护面板的操作请求：通知标记为已处理、处理晚点。结果以随后推送的快照为准，这里只负责发请求。
import { api } from '../../common';
import type { Notification } from '../../../../shared/types';
import type { DelayActionKey } from './logic';

export interface HandledResponse {
  ok: true;
  version: number;
  changed: boolean;
  notification: Notification;
}

/** 子女点“知道了 / 已查看”：POST /api/care/notifications/:id/handled */
export function markHandled(id: string): Promise<HandledResponse> {
  return api.post<HandledResponse>(`/api/care/notifications/${encodeURIComponent(id)}/handled`);
}

/** 把几条通知都标记为已处理（如连续几次呼叫）；有一条失败时抛出第一个错误 */
export async function markAllHandled(ids: readonly string[]): Promise<void> {
  const results = await Promise.allSettled(ids.map((id) => markHandled(id)));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}

export interface DelayActionResponse {
  ok: true;
  version: number;
  action: DelayActionKey;
  changed: boolean;
  plan?: string;
}

/** 子女处理晚点：POST /api/care/delay-action */
export function runDelayAction(notificationId: string, action: DelayActionKey): Promise<DelayActionResponse> {
  return api.post<DelayActionResponse>('/api/care/delay-action', { notificationId, action });
}
