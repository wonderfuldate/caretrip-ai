import type { ReactNode } from 'react';

export function ShopIcon({ name, className = '' }: { name: 'gift' | 'route' | 'heart' | 'arrow' | 'user' | 'shield' | 'luggage'; className?: string }) {
  const paths: Record<typeof name, ReactNode> = {
    gift: <path d="M4 10h16v11H4zM3 6h18v4H3zM12 6v15M12 6C5 8 5 1 8 2c3 0 4 4 4 4Zm0 0c7 2 7-5 4-4-3 0-4 4-4 4Z" />,
    route: <><rect x="5" y="3" width="14" height="18" rx="3" /><path d="M9 8h6M9 12h6M9 16h3" /></>,
    heart: <path d="M20.5 5.8c-2.6-3.1-6.1-1.5-8.5.9C9.6 4.3 6.1 2.7 3.5 5.8.2 9.7 5.8 16.2 12 20c6.2-3.8 11.8-10.3 8.5-14.2Z" />,
    arrow: <path d="M5 12h14m-5-5 5 5-5 5" />,
    user: <><circle cx="12" cy="8" r="4" /><path d="M4 21v-2a8 8 0 0 1 16 0v2" /></>,
    shield: <path d="m12 2 8 3v6c0 5-8 10-8 10S4 16 4 11V5zM8 11l3 3 5-6" />,
    luggage: <><rect x="5" y="6" width="14" height="14" rx="3" /><path d="M9 6V3h6v3M9 10v6m6-6v6M8 20v2m8-2v2" /></>,
  };
  return <svg className={`cx-shop-icon ${className}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{paths[name]}</svg>;
}

function Rays({ x, y, radius, color, count = 12, width = 4 }: { x: number; y: number; radius: number; color: string; count?: number; width?: number }) {
  return <g stroke={color} strokeWidth={width} strokeLinecap="round">{Array.from({ length: count }, (_, i) => {
    const a = (i / count) * Math.PI * 2 + 0.12;
    return <path key={i} d={`M${x + Math.cos(a) * radius * 0.48} ${y + Math.sin(a) * radius * 0.48}L${x + Math.cos(a) * radius} ${y + Math.sin(a) * radius}`} />;
  })}</g>;
}

export function CelebrationArt() {
  return (
    <svg className="cx-shop-fireworks" viewBox="0 0 350 230" fill="none" aria-hidden="true" focusable="false">
      <Rays x={309} y={167} radius={65} color="var(--shop-art-purple)" count={14} width={5} />
      <Rays x={304} y={35} radius={24} color="var(--shop-art-orange)" count={8} width={3} />
      <path d="m225 193 4 13 13 4-13 4-4 13-4-13-13-4 13-4Z" fill="var(--shop-art-yellow)" />
      <path d="m330 84 3 8 8 3-8 3-3 8-3-8-8-3 8-3Z" fill="var(--shop-art-red)" />
      <path d="m43 186 2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="var(--shop-art-green)" />
      <path d="M276 228q-31-22-16-44M329 209l-7 9" stroke="var(--shop-art-green)" strokeWidth="3" strokeLinecap="round" />
      <path d="m170 213 9 3m148-155 8-4" stroke="var(--shop-art-purple)" strokeWidth="4" strokeLinecap="round" />
      <circle cx="244" cy="35" r="3" fill="var(--shop-art-green)" />
      <circle cx="310" cy="226" r="4" fill="var(--shop-art-yellow)" />
    </svg>
  );
}

export function GiftArt() {
  return (
    <svg className="cx-shop-gift-art" viewBox="0 0 100 100" fill="none" aria-hidden="true" focusable="false">
      <rect x="17" y="42" width="66" height="45" rx="8" fill="var(--shop-art-yellow-soft)" />
      <path d="M17 52h66v-7a5 5 0 0 0-5-5H22a5 5 0 0 0-5 5Z" fill="var(--shop-art-yellow)" />
      <path d="M43 42v45h14V42" fill="var(--shop-art-green)" />
      <path d="M50 40C7 40 22 4 41 20c6 5 8 18 9 20Zm0 0c43 0 28-36 9-20-6 5-8 18-9 20Z" fill="var(--shop-art-green)" />
      <path d="M50 40c-19-1-23-14-15-15 7-1 12 8 15 15Zm0 0c19-1 23-14 15-15-7-1-12 8-15 15Z" fill="var(--shop-art-mint)" />
      <path d="m85 12 3 7 7 2-7 2-3 7-2-7-7-2 7-2Z" fill="var(--shop-art-purple)" />
      <path d="m14 8 2 5 5 2-5 2-2 5-2-5-5-2 5-2Z" fill="var(--shop-art-orange)" />
    </svg>
  );
}
