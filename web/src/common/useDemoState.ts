// 页面共用的状态同步（单例）和 React Hook：useDemoState() 返回当前快照、连接状态和演示时间。
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { IsoStr } from '../../../shared/time';
import { api } from './api';
import { StateSync, wsUrlFor, type SocketLike, type StateResponse, type SyncView } from './sync';

let sync: StateSync | undefined;

/** 页面共用的同步客户端；第一次调用时开始同步 */
export function getStateSync(): StateSync {
  if (!sync) {
    const s = new StateSync({
      wsUrl: wsUrlFor(window.location),
      createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      fetchSnapshot: () => api.get<StateResponse>('/api/state'),
    });
    sync = s;
    s.start();
    // 页面重新可见、网络恢复、从往返缓存恢复时：断开就立即重连，并补拉一次快照（手机后台时连接可能已失效）
    const wake = () => {
      s.reconnectNow();
      void s.refresh();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') wake();
    });
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) wake();
    });
  }
  return sync;
}

export interface DemoStateHook extends SyncView {
  /** 当前演示时间（北京时间 ISO，精确到秒） */
  demoNow: () => IsoStr;
  /** 当前演示时间（毫秒） */
  demoNowMs: () => number;
  /** 断开时立即重连 */
  reconnect: () => void;
}

/** 当前演示状态：{ state, version, connected, serverOffsetMs, demoNow() … }；state 在拿到第一份快照前为 undefined */
export function useDemoState(): DemoStateHook {
  const s = getStateSync();
  const view = useSyncExternalStore(s.subscribe, s.getView, s.getView);
  return useMemo(
    () => ({
      ...view,
      demoNow: () => s.demoNow(),
      demoNowMs: () => s.demoNowMs(),
      reconnect: () => s.reconnectNow(),
    }),
    [view, s],
  );
}

/** 每隔 intervalMs 刷新一次的演示时间（时钟跳转、改倍速时随快照立即更新） */
export function useDemoNow(intervalMs = 1000): IsoStr {
  const s = getStateSync();
  // 订阅快照：时钟被跳转时不必等下一次定时刷新
  useSyncExternalStore(s.subscribe, s.getView, s.getView);
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => (t + 1) % 1_000_000), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return s.demoNow();
}
