// “打给{子女称呼}”（需求 11.4）：模拟呼叫，整屏显示“正在呼叫女儿…”和一个“挂断”。
// 呼叫请求由首页在点击时发出（POST /api/elder/action { action: 'call' }），子女端据此显示“{称呼}正在呼叫你”。
import { ElderScreen } from '../parts';
import { PhoneIcon } from './icons';

export type CallStatus = 'calling' | 'failed';

export interface CallScreenProps {
  childTitle: string;
  status: CallStatus;
  onHangUp: () => void;
  onRetry: () => void;
}

export function CallScreen({ childTitle, status, onHangUp, onRetry }: CallScreenProps) {
  if (status === 'failed') {
    return (
      <ElderScreen
        label={`打给${childTitle}`}
        className="e-call"
        brand
        actions={
          <>
            <button type="button" className="e-btn e-btn-primary" aria-label={`再打给${childTitle}`} onClick={onRetry}>
              <PhoneIcon />
              再打一次
            </button>
            <button type="button" className="e-btn e-btn-secondary" aria-label="回到首页" onClick={onHangUp}>
              回到首页
            </button>
          </>
        }
      >
        <PhoneIcon className="e-hero-icon e-muted-icon" />
        <h1 className="e-hero" role="alert">
          没有打通
        </h1>
        <p className="e-sub">请再打一次</p>
      </ElderScreen>
    );
  }
  return (
    <ElderScreen
      label={`正在呼叫${childTitle}`}
      className="e-call"
      brand
      actions={
        <button type="button" className="e-btn e-call-hangup" aria-label="挂断" onClick={onHangUp}>
          <PhoneIcon />
          挂断
        </button>
      }
    >
      <PhoneIcon className="e-hero-icon e-ring" />
      <h1 className="e-hero" role="status">
        正在呼叫{childTitle}…
      </h1>
      <p className="e-sub">（模拟呼叫）</p>
    </ElderScreen>
  );
}
