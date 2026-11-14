// 发一个请求并记录进行中和出错状态；成功后补拉一次快照（WebSocket 推送稍慢或断开时页面也能及时更新）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage, getStateSync } from '../../common';

export interface Action {
  pending: boolean;
  error: string | undefined;
  /** 执行请求；成功返回 true，出错时记下错误文字并返回 false。进行中再次调用直接返回 false */
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
  clearError: () => void;
}

export function useAction(): Action {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const mounted = useRef(true);
  const busy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async (fn: () => Promise<unknown>): Promise<boolean> => {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    setError(undefined);
    try {
      await fn();
      void getStateSync().refresh();
      return true;
    } catch (err) {
      if (mounted.current) setError(errorMessage(err));
      return false;
    } finally {
      busy.current = false;
      if (mounted.current) setPending(false);
    }
  }, []);

  const clearError = useCallback(() => setError(undefined), []);

  return { pending, error, run, clearError };
}
