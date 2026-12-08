import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { exitMs } from '../presence.ts';
import { blocksSwipe, lockAxis, settleMs, shouldComplete, SWIPE, Velocity } from '../swipe.ts';

type Props = {
  /** 右から入るページ（会話の画面）。無ければ null。 */
  page: ReactNode;
  /** ページの開き方。drag は進むの指で入る（入りの動きを止め、指に合わせて動かす）。 */
  entry: 'tap' | 'drag';
  /** ページの裏の受信箱。払う間、指に合わせて左右にずらす。 */
  under: RefObject<HTMLElement | null>;
  /** 右端から左へ払って進めるか。 */
  forward: boolean;
  /** 増えるたびに、右端の目印を SWIPE.peekMs の間出す。0 なら出さない。 */
  peek: number;
  /** 指で戻りきった。ページはもう画面の外にあるので、すぐ外す。 */
  onBack: () => void;
  /** 右端から左へ払い始めた。ページを entry: 'drag' で開く。 */
  onForwardStart: () => void;
  /** 進みきった。 */
  onForwardDone: () => void;
  /** 進みきらずに離した。ページを外す。 */
  onForwardCancel: () => void;
};

type Gesture = { kind: 'back' | 'forward'; x0: number; y0: number; axis: 'x' | 'y' | null; dead: boolean; dx: number; vel: Velocity };

const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const widthOf = (): number => (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 390);
const at = (e: TouchEvent): [number, number] | null => {
  const t = e.touches[0] ?? e.changedTouches?.[0];
  return t ? [t.clientX, t.clientY] : null;
};

/**
 * 会話のページを指で払って戻る・進む（案 B）。
 * 戻る：ページのどこからでも右へ払う。指に合わせてページが右へ、裏の受信箱が左から戻る。
 * 進む：戻ったあと、右端から左へ払うと同じ会話が戻る。戻った直後は右端に目印を出す。
 * 動かすのは包みと受信箱の transform だけで、ページ（ChatScreen）の中には触らない。
 */
export function SwipeNav({ page, entry, under, forward, peek, onBack, onForwardStart, onForwardDone, onForwardCancel }: Props): ReactNode {
  const wrap = useRef<HTMLDivElement>(null);
  const g = useRef<Gesture | null>(null);
  // 進むの指で開いたページが置かれる前に動いた分。置かれたら合わせる。
  const pending = useRef<number | null>(null);
  const cb = useRef({ onBack, onForwardStart, onForwardDone, onForwardCancel });
  cb.current = { onBack, onForwardStart, onForwardDone, onForwardCancel };

  const style = (el: HTMLElement | null | undefined, tf: string, ms: number): void => {
    if (!el) return;
    el.style.transition = ms > 0 ? `transform ${ms}ms ${EASE}` : 'none';
    el.style.transform = tf;
  };
  const clear = (el: HTMLElement | null | undefined): void => {
    if (!el) return;
    el.style.transition = '';
    el.style.transform = '';
  };
  /** 戻る向きの進み p（0 はページが全部見える、1 は受信箱が全部見える）に合わせて並べる。 */
  const place = (p: number, ms = 0): void => {
    const w = widthOf();
    style(wrap.current, `translateX(${p * w}px)`, ms);
    style(under.current, `translateX(${-w * SWIPE.parallax * (1 - p)}px)`, ms);
  };
  const later = (ms: number, f: () => void): void => {
    if (ms <= 0) f();
    else setTimeout(f, ms);
  };

  // ページの上の指（戻る）
  useEffect(() => {
    const el = wrap.current;
    if (!page || !el) return;
    const start = (e: TouchEvent): void => {
      const p = at(e);
      if (!p || e.touches.length > 1 || blocksSwipe(e.target as Element | null, el.firstElementChild ?? el)) {
        g.current = null;
        return;
      }
      g.current = { kind: 'back', x0: p[0], y0: p[1], axis: null, dead: false, dx: 0, vel: new Velocity() };
    };
    el.addEventListener('touchstart', start, { passive: true });
    return () => el.removeEventListener('touchstart', start);
  }, [page]);

  // 受信箱の右端の指（進む）
  useEffect(() => {
    if (page || !forward) return;
    const start = (e: TouchEvent): void => {
      const p = at(e);
      if (!p || e.touches.length > 1 || p[0] < widthOf() - SWIPE.edge) return;
      g.current = { kind: 'forward', x0: p[0], y0: p[1], axis: null, dead: false, dx: 0, vel: new Velocity() };
    };
    document.addEventListener('touchstart', start, { passive: true });
    return () => document.removeEventListener('touchstart', start);
  }, [page, forward]);

  // 動きと離し（document で受ける。進むの途中でページが置かれても同じ指を追う）
  useEffect(() => {
    const move = (e: TouchEvent): void => {
      const s = g.current;
      const p = at(e);
      if (!s || s.dead || !p) return;
      const dx = p[0] - s.x0;
      const dy = p[1] - s.y0;
      if (!s.axis) {
        s.axis = lockAxis(dx, dy);
        if (!s.axis) return;
        if (s.axis === 'y' || (s.kind === 'back' ? dx < 0 : dx > 0)) {
          s.dead = true;
          return;
        }
        if (s.kind === 'forward') {
          pending.current = 1;
          cb.current.onForwardStart();
        }
      }
      if (e.cancelable) e.preventDefault();
      s.dx = dx;
      s.vel.add(performance.now(), p[0]);
      const w = widthOf();
      const prog = s.kind === 'back' ? Math.max(0, dx) / w : 1 - Math.min(w, Math.max(0, -dx)) / w;
      if (s.kind === 'forward' && !wrap.current) {
        pending.current = prog;
        return;
      }
      place(Math.min(1, prog));
    };
    const end = (): void => {
      const s = g.current;
      g.current = null;
      if (!s || s.dead || s.axis !== 'x') return;
      const w = widthOf();
      const base = exitMs() > 0 ? 300 : 0;
      if (s.kind === 'back') {
        const dist = Math.max(0, s.dx);
        if (shouldComplete(dist, s.vel.get(), w)) {
          const ms = settleMs(w - dist, w, base);
          place(1, ms);
          later(ms, () => {
            clear(under.current);
            cb.current.onBack();
          });
        } else {
          const ms = settleMs(dist, w, base);
          place(0, ms);
          later(ms, () => {
            clear(wrap.current);
            clear(under.current);
          });
        }
        return;
      }
      const dist = Math.max(0, -s.dx);
      pending.current = null;
      if (shouldComplete(dist, -s.vel.get(), w)) {
        const ms = settleMs(w - dist, w, base);
        place(0, ms);
        later(ms, () => {
          clear(wrap.current);
          clear(under.current);
          cb.current.onForwardDone();
        });
      } else {
        const ms = settleMs(dist, w, base);
        place(1, ms);
        later(ms, () => {
          clear(under.current);
          cb.current.onForwardCancel();
        });
      }
    };
    document.addEventListener('touchmove', move, { passive: false });
    document.addEventListener('touchend', end);
    document.addEventListener('touchcancel', end);
    return () => {
      document.removeEventListener('touchmove', move);
      document.removeEventListener('touchend', end);
      document.removeEventListener('touchcancel', end);
    };
    // place と later は ref と引数だけを使う。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 進むの指で開いたページは、置かれた時点で指の位置に合わせる（右からの入りの動きは使わない）。
  useLayoutEffect(() => {
    if (!page || entry !== 'drag') return;
    if (pending.current !== null) place(pending.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, entry]);

  // 右端の目印。戻るたびに出し、しばらくして消す。
  const [peekOn, setPeekOn] = useState(false);
  useEffect(() => {
    if (!peek || !forward || page) {
      setPeekOn(false);
      return;
    }
    setPeekOn(true);
    const t = setTimeout(() => setPeekOn(false), SWIPE.peekMs);
    return () => clearTimeout(t);
  }, [peek, forward, page]);

  return (
    <>
      {page && (
        <div ref={wrap} className={`swipe-page${entry === 'drag' ? ' drag' : ''}`}>
          {page}
        </div>
      )}
      {forward && !page && <i className={`swipe-peek${peekOn ? ' on' : ''}`} aria-hidden="true" />}
    </>
  );
}
