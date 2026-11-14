// 手机画框（design.md 组件 1；需求 19.2、19.3）：窗口宽度超过 500px 时按 375×812 画框居中显示，
// 在手机上（≤ 500px）直接全屏。画框内的内容自己滚动。
// 画框设置了 transform，position: fixed 的子元素（整屏提醒、浮层）以画框为准定位，不会跑出画框。
// 样式见 global.css 的 .pf-*。
import type { ReactNode } from 'react';

export interface PhoneFrameProps {
  children: ReactNode;
  /** 读屏软件读出的画框名称，如 孝行子女端 */
  label: string;
  /** child：子女端配色；elder：长辈端高对比配色 */
  theme?: 'child' | 'elder';
}

export function PhoneFrame({ children, label, theme = 'child' }: PhoneFrameProps) {
  return (
    <div className="pf-stage">
      <div className={`pf-device theme-${theme}`} role="region" aria-label={label}>
        <div className="pf-screen">{children}</div>
      </div>
    </div>
  );
}
