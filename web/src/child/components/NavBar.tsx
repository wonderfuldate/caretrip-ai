// 子女端顶部导航栏：返回按钮（有返回目标时）和标题。
export interface NavBarProps {
  title: string;
  /** 点返回；不给时不显示返回按钮 */
  onBack?: (() => void) | undefined;
  /** 返回按钮读屏文字，默认“返回” */
  backLabel?: string;
}

export function NavBar({ title, onBack, backLabel = '返回' }: NavBarProps) {
  return (
    <header className="cx-nav">
      {onBack ? (
        <button type="button" className="cx-nav-back" onClick={onBack}>
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="sr-only">{backLabel}</span>
        </button>
      ) : null}
      <h1 className="cx-nav-title">{title}</h1>
    </header>
  );
}
