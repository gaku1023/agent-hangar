import { LAYOUT_REFLOW, beginLayoutMotion, endLayoutMotion } from './layoutMotion.ts';
import { motionEase, motionMs, motionValue } from './motion.ts';

/**
 * 右の欄の開閉の動き（設計書 ②、案 A「下へ潜る」）。セッション画面の目次の列と、プロジェクト画面の右パネルが使う。
 * 列の幅は minmax と px の間では補間されないので、前の形と今の形の計算値（px の並び）を測り、Web Animations で埋める。
 * 前の形は、インラインの値を一瞬だけ当てて測り、元に戻す。同じ描画の中なので、戻した形は画面に出ない。
 * 欄の中身（inner）は、動きの間だけ開いたときの幅に留め、列が狭まっても折り返さずに列の端に切られる。
 * 端末は、動かす前に最終の幅で 1 度組み直し（LAYOUT_REFLOW）、動いている間は data-layout-moving で寸法を合わせず、止まったとき最終の幅を確かめる。
 * 長さは fold の入りと出（--dur-fold-in、--dur-fold-out）、曲線は --ease-enter と --ease-leave。
 */
export type PaneShape = { cols: string; gap: string };

export const PANE_SHAPE = {
  /** セッション画面の本体（.c-body）。右は目次だけの 240px で、実行中も終わった後も同じである。 */
  toc: { open: { cols: 'minmax(0, 1fr) 240px', gap: 'calc(var(--u) * 2)' }, closed: { cols: 'minmax(0, 1fr) 0px', gap: '0px' } },
  /** プロジェクト画面（.project-screen）。右パネルはウィンドウが狭いと細くし、左の一覧に幅を残す。閉じても列の数は変えない。 */
  rail: { open: { cols: 'minmax(0, 1fr) clamp(220px, 30%, 280px)', gap: 'calc(var(--u) * 4)' }, closed: { cols: 'minmax(0, 1fr) 0px', gap: '0px' } },
} as const satisfies Record<string, { open: PaneShape; closed: PaneShape }>;

const ID = 'pane-motion';

/** 箱ごとの動きの世代。 */
const generation = new WeakMap<HTMLElement, number>();

/** 計算済みの列（px の並び）の右端の列だけを残し、左の列は残りの幅を取る形にする。 */
const fluid = (cols: string): string => `minmax(0, 1fr) ${cols.trim().split(/\s+/).pop() ?? '0px'}`;

function measure(box: HTMLElement, inner: HTMLElement | null) {
  const cs = getComputedStyle(box);
  return { cols: cs.gridTemplateColumns, gap: cs.columnGap, innerW: inner?.getBoundingClientRect().width ?? 0 };
}

export function playPaneMotion(box: HTMLElement, from: PaneShape, inner: HTMLElement | null, opening: boolean): Promise<void> | null {
  const dur = motionMs(opening ? '--dur-fold-in' : '--dur-fold-out', box);
  if (!dur || typeof box.animate !== 'function') return null;
  // 開閉し直したら、前の動きを捨ててから測る。残すと、途中の形を前の形として測ってしまう。
  for (const a of box.getAnimations?.({ subtree: true }) ?? []) if (a.id === ID) a.cancel();
  // 案 A2。呼ばれた時点で DOM は最終の形なので、動かす前に端末へ組み直させる（動きの間は組み直さない）。
  window.dispatchEvent(new CustomEvent(LAYOUT_REFLOW, { detail: box }));
  const to = measure(box, inner);
  const saved = { cols: box.style.gridTemplateColumns, gap: box.style.columnGap };
  box.style.gridTemplateColumns = from.cols;
  box.style.columnGap = from.gap;
  const before = measure(box, inner);
  box.style.gridTemplateColumns = saved.cols;
  box.style.columnGap = saved.gap;

  beginLayoutMotion(box);
  // 中身は開いたときの幅に留める。閉じるときは前の形、開くときは今の形がその幅である。
  const width = opening ? to.innerW : before.innerW;
  // 縦の伸び（flex）には触れない。縦に伸びる中身の高さを奪うと、目次のスクロールが先頭へ戻る。幅は min-width も留め、横に並ぶ箱（終わった画面の欄）でも縮まないようにする。
  if (inner && width > 0) { inner.style.width = `${width}px`; inner.style.minWidth = `${width}px`; }
  const easing = motionEase(opening ? '--ease-enter' : '--ease-leave', box);
  // 動かすのは右の列の幅（と隙間）だけで、左の列は minmax(0, 1fr) のままにする。
  // 左の列まで px に固めると、動きの間に箱の幅が変わるとき（統括のパネルの開閉と同時に走るとき）に右の欄が置き去りになり、終わりに右へ跳ぶ。
  const cols = box.animate([{ gridTemplateColumns: fluid(before.cols), columnGap: before.gap }, { gridTemplateColumns: fluid(to.cols), columnGap: to.gap }], { duration: dur, easing, id: ID });
  if (inner) {
    if (opening) inner.animate([{ opacity: 0 }, { opacity: 1 }], { duration: dur, easing, id: ID });
    else inner.animate([{ opacity: 1 }, { opacity: 0 }], { duration: dur, easing, fill: 'forwards', id: ID });
  }
  // 幅の固定を外すのは、いちばん新しい動きの後始末だけにする。捨てた動きの後始末（非同期に来る）が、新しい動きの幅を外さないようにする。
  // 動きの数は、取り消された分も含めて必ず 1 つずつ返す（layoutMotion が数えている）。
  const gen = (generation.get(box) ?? 0) + 1;
  generation.set(box, gen);
  const done = () => {
    if (generation.get(box) === gen && inner) { inner.style.width = ''; inner.style.minWidth = ''; }
    endLayoutMotion(box);
  };
  // 取り消されたときも後始末する。
  return cols.finished.then(done, done);
}
