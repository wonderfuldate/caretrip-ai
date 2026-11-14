// 子女端固定底栏：套餐、行程、看护。
import type { ReactNode } from 'react';
import { activeTabOf, type ChildTab, type ChildView } from '../view';

const ICONS: Partial<Record<ChildView, ReactNode>> = {
  package: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 10h16v11H4zM3 6h18v4H3zM12 6v15M12 6C5 8 5 1 8 2c3 0 4 4 4 4Zm0 0c7 2 7-5 4-4-3 0-4 4-4 4Z" />
    </svg>
  ),
  trip: (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="4" y="3" width="16" height="18" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 8h8M8 12h8M8 16h5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  ),
  care: (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  ),
};

export interface TabBarProps {
  tabs: ChildTab[];
  current: ChildView;
  onSelect: (view: ChildView) => void;
}

export function TabBar({ tabs, current, onSelect }: TabBarProps) {
  if (tabs.length === 0) return null;
  const active = activeTabOf(current);
  return (
    <nav className="cx-tabbar" aria-label="页面切换">
      {tabs.map((t) => (
        <button
          key={t.view}
          type="button"
          className="cx-tab"
          aria-current={t.view === active ? 'page' : undefined}
          onClick={() => onSelect(t.view)}
        >
          {ICONS[t.view] ?? null}
          <span>{t.label}</span>
        </button>
      ))}
    </nav>
  );
}
