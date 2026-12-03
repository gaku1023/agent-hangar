import { useEffect, useState } from 'react';

/** inset はキーボードが画面の下から占める高さ、height はその上に見える高さ（どちらも px）。 */
export type Viewport = { inset: number; height: number };

/**
 * visualViewport が縮んだ分を、キーボードの高さとみなす。
 * iOS はキーボードを出しても dvh も fixed の下端も変えないため、ここで測って位置に使う。
 * visualViewport の無いブラウザでは inset を 0 にする（画面の下に置く）。
 */
export function readViewport(): Viewport {
  const vv = typeof window === 'undefined' ? undefined : window.visualViewport;
  if (!vv) return { inset: 0, height: typeof window === 'undefined' ? 0 : window.innerHeight };
  return { inset: Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)), height: Math.round(vv.height) };
}

export function useViewport(): Viewport {
  const [v, setV] = useState(readViewport);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = (): void => {
      const next = readViewport();
      setV((p) => (p.inset === next.inset && p.height === next.height ? p : next));
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
  return v;
}

/** 候補のシート（.cm-sheet）の高さの上限。CSS の min(232px, 45dvh) と同じ。 */
export const suggestSheetMax = (): number => Math.min(232, Math.round(window.innerHeight * 0.45));
