// 看护面板用到的小图标（内联 SVG，aria-hidden；旁边总有文字说明，不只靠图标或颜色区分）。
import type { ReactNode } from 'react';
import type { CareNoticeKind, TimelineSource } from './logic';

const svg = (children: ReactNode) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);

export const SOURCE_ICONS: Readonly<Record<TimelineSource, ReactNode>> = {
  // 定位针
  location: svg(
    <>
      <path d="M12 21s-6.5-6.1-6.5-11a6.5 6.5 0 0 1 13 0c0 4.9-6.5 11-6.5 11z" />
      <circle cx="12" cy="10" r="2.3" />
    </>,
  ),
  // 手指点按
  elder: svg(
    <>
      <path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V11" />
      <path d="M12 10.5a1.5 1.5 0 0 1 3 0V12a1.5 1.5 0 0 1 3 0v3.5A5.5 5.5 0 0 1 12.5 21h-.8a5 5 0 0 1-4-2L5 15.3a1.6 1.6 0 0 1 2.4-2.1L9 14.5" />
    </>,
  ),
  // 滑杆
  demo: svg(
    <>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>,
  ),
};

export const KIND_ICONS: Readonly<Record<CareNoticeKind, ReactNode>> = {
  delay: svg(
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>,
  ),
  help: svg(
    <>
      <path d="M4 5.5h16v10H10l-4 3.5v-3.5H4z" />
      <path d="M10.2 9a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1M12 13.4v.1" />
    </>,
  ),
  safe: svg(
    <>
      <path d="M12 3.5l7 2.8V11c0 4.4-3 8-7 9.5C8 19 5 15.4 5 11V6.3z" />
      <path d="M8.8 11.8l2.2 2.2 4.2-4.4" />
    </>,
  ),
  call: svg(<path d="M6.6 3.8l2.6.6 1.2 3.6-1.8 1.4a11 11 0 0 0 6 6l1.4-1.8 3.6 1.2.6 2.6a2 2 0 0 1-2 2.3A16.5 16.5 0 0 1 4.3 5.8a2 2 0 0 1 2.3-2z" />),
  reminder: svg(
    <>
      <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z" />
      <path d="M10 20.5a2 2 0 0 0 4 0" />
    </>,
  ),
  other: svg(
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 8v.1" />
    </>,
  ),
};

/** 对勾（已完成）和空心圆（未完成） */
export const CHECK_ICON = svg(<path d="M5 12.5l4.2 4.2L19 7" />);
