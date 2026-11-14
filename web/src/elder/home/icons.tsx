// 首页用到的图标（装饰用，旁边都有文字，对读屏软件隐藏；写法同 parts.tsx）。
const svgProps = {
  'aria-hidden': true,
  focusable: false,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2.2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  viewBox: '0 0 24 24',
} as const;

export function PhoneIcon({ className = 'e-icon' }: { className?: string }) {
  return (
    <svg className={className} {...svgProps}>
      <path d="M6.6 3.5h2.6l1.4 4.2-2 1.4a12 12 0 0 0 6.3 6.3l1.4-2 4.2 1.4v2.6a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2z" />
    </svg>
  );
}

export function HelpIcon() {
  return (
    <svg className="e-icon" {...svgProps}>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.8" />
      <circle cx="12" cy="17.2" r="0.6" fill="currentColor" />
    </svg>
  );
}

export function HomeIcon() {
  return (
    <svg className="e-icon" {...svgProps}>
      <path d="M3.5 11 12 4l8.5 7" />
      <path d="M6 9.5V20h12V9.5" />
    </svg>
  );
}

export function AlertIcon() {
  return (
    <svg className="e-icon" {...svgProps}>
      <path d="M12 3.5 21.5 20h-19z" />
      <path d="M12 10v4.5" />
      <circle cx="12" cy="17.2" r="0.6" fill="currentColor" />
    </svg>
  );
}

export function ArrowIcon({ dir }: { dir: 'left' | 'right' }) {
  return (
    <svg className="e-icon" {...svgProps} strokeWidth={3}>
      <path d={dir === 'left' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} />
    </svg>
  );
}
