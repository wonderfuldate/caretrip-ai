// 按住说话用的录音 Hook：按下时 start()，松开时 stop() 拿到 16kHz WAV。
import { useCallback, useEffect, useRef, useState } from 'react';
import { checkRecordingEnv, currentRecordingEnv, Recorder, RecorderError, recorderErrorFrom, MAX_RECORD_SEC } from './recorder';

export interface UseRecorderOptions {
  /** 最长秒数，默认 30 */
  maxSec?: number;
  /** 达到最长时长、自动停止收音时回调（随后调用 stop() 拿到录音） */
  onLimit?: () => void;
}

export interface UseRecorder {
  /** 正在录音（按下后立即为 true，便于界面马上显示“正在听”） */
  recording: boolean;
  /** 当前音量 0～1，用于“正在听”动画 */
  level: number;
  /** 已录秒数 */
  durationSec: number;
  /** 最近一次录音的错误（没有权限、不是 https 页面等） */
  error?: RecorderError;
  /** 当前环境不能录音的原因；能录时为 undefined */
  unsupported?: RecorderError;
  /** 开始录音（在按下的事件里调用）；失败时不抛出，返回 false，原因在 error 里 */
  start: () => Promise<boolean>;
  /** 结束录音，返回 WAV Blob；录音没开始成功时抛出 RecorderError */
  stop: () => Promise<Blob>;
  /** 放弃本次录音 */
  cancel: () => void;
}

export function useRecorder(options: UseRecorderOptions = {}): UseRecorder {
  const [recording, setRecording] = useState(false);
  const [level, setLevel] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [error, setError] = useState<RecorderError | undefined>(undefined);
  const [unsupported] = useState(() => checkRecordingEnv(currentRecordingEnv()));
  const recorderRef = useRef<Recorder | undefined>(undefined);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const start = useCallback(async () => {
    recorderRef.current?.cancel();
    setError(undefined);
    setLevel(0);
    setDurationSec(0);
    setRecording(true);
    const rec = new Recorder({
      maxSec: optionsRef.current.maxSec ?? MAX_RECORD_SEC,
      onLevel: (l, d) => {
        if (recorderRef.current !== rec) return;
        setLevel(l);
        setDurationSec(Math.round(d * 10) / 10);
      },
      onLimit: () => {
        if (recorderRef.current !== rec) return;
        setRecording(false);
        setLevel(0);
        optionsRef.current.onLimit?.();
      },
    });
    recorderRef.current = rec;
    try {
      await rec.start();
      return true;
    } catch (err) {
      if (recorderRef.current === rec) {
        setRecording(false);
        setError(recorderErrorFrom(err));
      }
      return false;
    }
  }, []);

  const stop = useCallback(async () => {
    const rec = recorderRef.current;
    setRecording(false);
    setLevel(0);
    if (!rec) throw new RecorderError('failed', '还没有开始录音');
    try {
      return await rec.stop();
    } catch (err) {
      const e = recorderErrorFrom(err);
      if (recorderRef.current === rec) setError(e);
      throw e;
    } finally {
      if (recorderRef.current === rec) recorderRef.current = undefined;
    }
  }, []);

  const cancel = useCallback(() => {
    recorderRef.current?.cancel();
    recorderRef.current = undefined;
    setRecording(false);
    setLevel(0);
  }, []);

  // 页面卸载时释放麦克风
  useEffect(() => () => recorderRef.current?.cancel(), []);

  return { recording, level, durationSec, error, unsupported, start, stop, cancel };
}
