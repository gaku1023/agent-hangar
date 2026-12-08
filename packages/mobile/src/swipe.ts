/**
 * 画面を指で払って戻る・進むの判定（SwipeNav.tsx が使う。DOM の動かし方はここに持たない）。
 * history は使わない。ホーム画面のアプリでは履歴が無いと iOS の端の戻るが効かず、
 * 履歴を積むとその戻ると自前の戻るが二重に動くため。
 */
export const SWIPE = {
  /** 向きを決めるまでの遊び（px）。 */
  slop: 10,
  /** 進むを受ける右端の幅（px）。受信箱の左右の余白と同じ。 */
  edge: 16,
  /** 離したとき、幅のこの割合を超えて動いていれば戻りきる。 */
  distance: 0.35,
  /** 離したとき、この速さ（px/ms）より速ければ、短くても戻りきる。 */
  speed: 0.45,
  /** 会話のページの裏で、受信箱が左へずれる割合（styles.css の .under.pushed と同じ）。 */
  parallax: 0.28,
  /** 戻ったあと、右端の目印を出す長さ。 */
  peekMs: 5000,
} as const;

/** 指の動きが横か縦か。遊びの内なら null。同じ量なら縦に譲る（読む操作を優先する）。 */
export function lockAxis(dx: number, dy: number, slop: number = SWIPE.slop): 'x' | 'y' | null {
  if (Math.abs(dx) < slop && Math.abs(dy) < slop) return null;
  return Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
}

/** 離したときに戻りきるか。dist と velocity は払う向きを正にした値。最後に逆向きへはじいたら、やめる。 */
export function shouldComplete(dist: number, velocity: number, width: number): boolean {
  if (dist <= 0 || velocity < -SWIPE.speed) return false;
  return dist > width * SWIPE.distance || velocity > SWIPE.speed;
}

/** 直近の指の速さ（px/ms）。古い点は捨てる。 */
export class Velocity {
  private pts: [number, number][] = [];
  constructor(private readonly windowMs = 100) {}
  add(t: number, x: number): void {
    this.pts.push([t, x]);
    while (this.pts.length > 2 && t - this.pts[0]![0] > this.windowMs) this.pts.shift();
  }
  get(): number {
    if (this.pts.length < 2) return 0;
    const [t0, x0] = this.pts[0]!;
    const [t1, x1] = this.pts[this.pts.length - 1]!;
    return (x1 - x0) / Math.max(1, t1 - t0);
  }
}

/** 離したあと、残りを動く長さ。残りが短いほど短い。base が 0（動きを減らす設定、試験）なら 0。 */
export function settleMs(remaining: number, width: number, base: number): number {
  if (base <= 0) return 0;
  const r = Math.min(1, Math.max(0, remaining / Math.max(1, width)));
  return Math.round(base * (0.4 + 0.6 * r));
}

/** 払う操作に使わない所。入力欄（文字の選択とカーソル）、ページの中のシートと幕。 */
const KEEP = 'textarea, input, select, [contenteditable=""], [contenteditable="true"], .scrim, .bsheet, .cm-sheet, .chat-pop';

/**
 * target から始めた指を、払う操作にしないか。
 * 入力欄、ページの中のシート、左へ戻せる横スクロールの枠（コードや表）の中では、その場の操作に譲る。
 * 左端までスクロールしてある枠は、右へ払っても枠が動かないので、払う操作にする。
 */
export function blocksSwipe(target: Element | null, root: Element): boolean {
  if (!target) return true;
  for (let n: Element | null = target; n && n !== root; n = n.parentElement) {
    if (n.matches(KEEP)) return true;
    if (n.getAttribute('role') === 'dialog') return true;
    if (n.scrollLeft > 0) return true;
  }
  return false;
}
