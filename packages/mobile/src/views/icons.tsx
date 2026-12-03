import type { ReactNode } from 'react';

/**
 * 線のアイコン。形は PC の画面と同じ Lucide（Image、Camera）を写し、線の太さは設定の歯車（1.8）にそろえる。
 * 色は currentColor で、置いた所の文字の色に従う。絵文字は機種ごとに絵が違うため使わない。
 */
function Line({ size, children }: { size: number; children: ReactNode }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

export function ImageIcon({ size = 19 }: { size?: number }): ReactNode {
  return (
    <Line size={size}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </Line>
  );
}

export function CameraIcon({ size = 19 }: { size?: number }): ReactNode {
  return (
    <Line size={size}>
      <path d="M13.997 4a2 2 0 0 1 1.76 1.051l.486.898A2 2 0 0 0 18.003 7H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h1.997a2 2 0 0 0 1.759-1.048l.489-.904A2 2 0 0 1 10.004 4z" />
      <circle cx="12" cy="13" r="3" />
    </Line>
  );
}
