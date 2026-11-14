// 底部抽屉（方案、画像共用）：遮罩 + 从底部升起的面板。
// 无障碍：role="dialog"、aria-modal；打开时焦点移到面板，Tab 在面板内循环，Esc 或点遮罩关闭，关闭后焦点回到打开前的元素。
// 画框（.pf-device）设置了 transform，position: fixed 以画框为准，不会跑出手机画框。
import { useEffect, useRef, type ReactNode } from 'react';

export interface SheetProps {
  /** 标题元素的 id 前缀，同一页面内唯一 */
  id: string;
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  /** 固定在底部的操作区（如“确认方案，去下单”） */
  footer?: ReactNode;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

export function Sheet({ id, title, onClose, children, footer }: SheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (items.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      } else if (!panel.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  return (
    <div className="pl-sheet-layer">
      <div className="pl-sheet-backdrop" aria-hidden="true" onClick={() => onCloseRef.current()} />
      <div className="pl-sheet" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} tabIndex={-1} ref={panelRef}>
        <header className="pl-sheet-head">
          <h2 className="pl-sheet-title" id={`${id}-title`}>
            {title}
          </h2>
          <button type="button" className="pl-sheet-close" aria-label="关闭" onClick={() => onCloseRef.current()}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </header>
        <div className="pl-sheet-body">{children}</div>
        {footer ? <div className="pl-sheet-foot">{footer}</div> : null}
      </div>
    </div>
  );
}
