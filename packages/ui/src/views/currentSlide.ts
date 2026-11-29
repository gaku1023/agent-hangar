import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { motionEase, motionMs } from './primitives/motion.ts';

/**
 * サイドバーの選択の背景（.side-live-row[aria-current='page']::before）を、前の行から次の行へ滑らせる。
 * 会話から会話への切り替えは中身をすぐ替えるので、動きはここだけが受け持つ（runtime/present.ts）。
 * 滑らせるのは、サイドバーの行を押して替えたときで、前の行も次の行も見えているときだけにする。
 * ⌘K やホームなど、別の場所から開いたときと、前の行が畳まれていて見えないときは、即時に替える。
 * 長さは --dur-swap、曲線は --ease-enter（動きの役割のトークン）。
 */

/** 押してから切り替えまでに許す時間。hashchange は押してすぐ届くので、これより長い間は別の場所からの切り替えとみなす。 */
export const PRESS_FRESH_MS = 1000;

type Box = { top: number; bottom: number; height: number };

/** 行が見えているか。畳まれた（高さ 0）か、消えゆく（inert）か、一覧のスクロールの外にあれば、見えていない。 */
export function rowVisible(el: HTMLElement, box: Box = el.getBoundingClientRect()): boolean {
  if (box.height <= 0 || el.closest('[inert]')) return false;
  const scroller = el.closest('.side-live-scroll');
  if (!scroller) return true;
  const s = scroller.getBoundingClientRect();
  return box.bottom > s.top && box.top < s.bottom;
}

/** 見えている行のうち、from に最も近いもの。 */
const nearest = (els: readonly HTMLElement[], top: number): { el: HTMLElement; box: DOMRect } | null => {
  let best: { el: HTMLElement; box: DOMRect } | null = null;
  for (const el of els) {
    const box = el.getBoundingClientRect();
    if (!rowVisible(el, box)) continue;
    if (!best || Math.abs(box.top - top) < Math.abs(best.box.top - top)) best = { el, box };
  }
  return best;
};

/** 次の行の背景を、前の行の位置から今の位置へ滑らせる。滑らせたら true。 */
export function slideCurrent(section: HTMLElement, prevId: string, nextId: string): boolean {
  const sel = (id: string) => `.side-live-row[data-id="${CSS.escape(id)}"]`;
  const next = nearest([...section.querySelectorAll<HTMLElement>(`${sel(nextId)}[aria-current='page']`)], 0);
  if (!next) return false;
  const prev = nearest([...section.querySelectorAll<HTMLElement>(sel(prevId))], next.box.top);
  if (!prev) return false;
  const dy = prev.box.top - next.box.top;
  const ms = motionMs('--dur-swap', next.el);
  if (Math.abs(dy) < 1 || ms <= 0 || typeof next.el.animate !== 'function') return false;
  next.el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: ms, easing: motionEase('--ease-enter', next.el), pseudoElement: '::before' });
  return true;
}

/**
 * 選択の行が替わったら、サイドバーの行を押した直後に限って、背景を滑らせる。
 * 押した時刻は、section の中の行への pointerdown と、行にフォーカスがあるときの Enter で記録する。
 */
export function useCurrentSlide(section: RefObject<HTMLElement | null>, currentId: string | null): void {
  const pressedAt = useRef(-Infinity);
  const prev = useRef<string | null>(null);
  // section は行が 1 つも無い間は描かれず、あとから現れる。要素に付けると取り逃すので、document で受けて section の中かを見る。
  useEffect(() => {
    const onPress = (e: Event) => {
      const row = (e.target as Element | null)?.closest?.('.side-live-row');
      if (row && section.current?.contains(row)) pressedAt.current = performance.now();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') onPress(e); };
    document.addEventListener('pointerdown', onPress, true);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', onPress, true); document.removeEventListener('keydown', onKey, true); };
  }, [section]);
  useLayoutEffect(() => {
    const before = prev.current;
    prev.current = currentId;
    if (before === null || currentId === null || before === currentId) return;
    if (performance.now() - pressedAt.current > PRESS_FRESH_MS) return;
    if (section.current) slideCurrent(section.current, before, currentId);
  }, [section, currentId]);
}
