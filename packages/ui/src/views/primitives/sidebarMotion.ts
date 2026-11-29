import { motionEase, motionMs } from './motion.ts';
import { beginLayoutMotion, endLayoutMotion, LAYOUT_SETTLED } from './layoutMotion.ts';

/**
 * サイドバーの開閉の動き（M4「なめらかな受け渡し」と「ハンガーの揺れ」）。
 * 開閉で .shell の data-sidebar が替わった直後に呼ぶ。
 * 大きさは最初の 1 回で決める。列の幅は今の形のまま動かさず、端末の寸法合わせ（fit）も、その形になったときの 1 回だけである。
 * そのあと、前の形と今の形の配置を同じ描画の中で測り（前の形は印を一瞬戻して測る）、差を transform と Web Animations で埋めて見た目の移動を作る。
 * 本文、バナー、ヘッダの右の行（面）は前の左端から今の左端へ滑り、サイドバーの箱、項目の箱、アイコン、項目名、開閉のボタンも同じ長さと曲線で動く。
 * ロゴはヘッダにあって開閉では動かないが、図のハンガーはサイドバーの動きに引かれて、起動画面と同じ振り子で揺れて止まる。
 * reduced motion では --dur-slide が 0 になり、動かさない。
 */

/** 動いている間 .shell に付ける印。サイドバーの CSS（吹き出しを消すなど）が使う。端末への知らせは data-layout-moving。 */
export const MOVING_ATTR = 'data-sidebar-moving';
/** 動きが止まったことを知らせる window の出来事（layoutMotion と同じもの）。 */
export { LAYOUT_SETTLED };
/** この動きが作った Animation の印。途中で開閉し直したら、前の動きをこれで探して捨てる。 */
const ID = 'sidebar-motion';

// 振り子。角速度と減衰は起動画面と同じ（設計書「起動画面」）。振れ幅は図が小さいぶん控えめにする。
const SWING_DEG = 7;
const OMEGA = 6.3;
const DAMPING = 2.4;
/** 振れ幅がこれを下回ったら止まったとみなす。 */
const REST_DEG = 0.1;
const SWING_STEPS = 40;

/** 揺れが止まるまでの長さ。振れ幅が REST_DEG まで減衰する時刻である。 */
export function swingMs(): number {
  return (Math.log(SWING_DEG / REST_DEG) / DAMPING) * 1000;
}

/** 減衰する振り子の角度の並び。dir は引かれた向き（閉じると右、開くと左）。 */
export function swingKeyframes(dir: 1 | -1): Keyframe[] {
  const total = swingMs() / 1000;
  const out: Keyframe[] = [];
  for (let i = 0; i <= SWING_STEPS; i++) {
    const t = (i / SWING_STEPS) * total;
    const a = dir * SWING_DEG * Math.exp(-DAMPING * t) * Math.sin(OMEGA * t);
    out.push({ transform: `rotate(${a.toFixed(2)}deg)`, offset: i / SWING_STEPS });
  }
  return out;
}

type Box = { x: number; y: number; w: number; h: number };
/** 位置はサイドバーの左上から測る。サイドバーの動きと中身の動きを分けて数えるためである。 */
const boxIn = (el: Element, side: DOMRect | undefined): Box => {
  const r = el.getBoundingClientRect();
  return { x: r.left - (side?.left ?? 0), y: r.top - (side?.top ?? 0), w: r.width, h: r.height };
};
/** b の中での a の位置の、前の形と今の形の差。 */
const shift = (a: Box, ab: Box, b: Box, bb: Box) => `translate(${(a.x - ab.x) - (b.x - bb.x)}px, ${(a.y - ab.y) - (b.y - bb.y)}px)`;

/** 測る要素。項目ごとに箱とアイコンと項目名を持つ。 */
type Parts = { side: HTMLElement | null; mark: HTMLElement | null; surfaces: HTMLElement[]; items: { box: HTMLElement; icon: Element | null; label: HTMLElement | null; edge: boolean }[] };
type Snap = { sideW: number; lefts: number[]; items: { box: Box; radius: string; icon: Box | null; label: Box | null }[] };

function parts(shell: HTMLElement): Parts {
  return {
    side: shell.querySelector<HTMLElement>('.sidebar'),
    mark: shell.querySelector<HTMLElement>('.header .brand-mark'),
    // 面：端末を含む本文と、その上のバナー、ヘッダの右の行。いずれも格子の 2 列目から始まる。
    surfaces: [...shell.querySelectorAll<HTMLElement>(':scope > .main, :scope > .banners, :scope > .header > .header-row')],
    // 開閉のボタンも、項目と同じく箱とアイコンを移す（ホームの行の右端からサイドバーの一番上へ）。項目の後ろに並べる。
    // ボタンはサイドバーの右端に揃えて置く（edge）。横はサイドバーの右端に付いて動かし、ホームの項目名の上を横切らないようにする。
    items: [
      ...[...shell.querySelectorAll<HTMLElement>('.sidebar .nav-item')].map((el) => ({ box: el, icon: el.querySelector('svg'), label: el.querySelector<HTMLElement>('.nav-label'), edge: false })),
      ...[...shell.querySelectorAll<HTMLElement>('.sidebar .sidebar-toggle')].map((el) => ({ box: el, icon: el.querySelector('svg'), label: null, edge: true })),
      // 戻る・進むも開閉のボタンと同じく、ホームの行の右端からサイドバーの上のほうへ移す。
      ...[...shell.querySelectorAll<HTMLElement>('.sidebar .nav-history-btn')].map((el) => ({ box: el, icon: el.querySelector('svg'), label: null, edge: true })),
    ],
  };
}

function snap(shell: HTMLElement, p: Parts): Snap {
  const side = p.side?.getBoundingClientRect();
  return {
    sideW: side?.width ?? 0,
    lefts: p.surfaces.map((el) => el.getBoundingClientRect().left),
    items: p.items.map((it) => ({ box: boxIn(it.box, side), radius: getComputedStyle(it.box).borderRadius, icon: it.icon && boxIn(it.icon, side), label: it.label && boxIn(it.label, side) })),
  };
}

/** 動いた世代。取り消された動きの後始末（遅れて来る）が、新しい動きの印を外さないために数える。 */
const generation = new WeakMap<HTMLElement, number>();

function settle(shell: HTMLElement): void {
  shell.removeAttribute(MOVING_ATTR);
}

/** 動かさないときも、止まったことは知らせる。数えるので、begin と対にして呼ぶ。 */
function settleNow(shell: HTMLElement): void {
  beginLayoutMotion(shell);
  settle(shell);
  endLayoutMotion(shell);
}

export function playSidebarMotion(shell: HTMLElement): void {
  const dur = motionMs('--dur-slide', shell);
  if (!dur || typeof shell.animate !== 'function') { settleNow(shell); return; }
  const easing = motionEase('--ease-enter', shell);
  // 開閉し直したら、前の動きを捨ててから測る。残したままだと、途中の形を前の形として測ってしまう。
  for (const a of shell.getAnimations({ subtree: true })) if (a.id === ID) a.cancel();
  const collapsed = shell.dataset.sidebar === 'collapsed';
  const p = parts(shell);
  // 前の形：印を一瞬だけ戻して測る。同じ描画の中なので、戻した形は画面に出ない。
  if (collapsed) delete shell.dataset.sidebar; else shell.dataset.sidebar = 'collapsed';
  const F = snap(shell, p);
  if (collapsed) shell.dataset.sidebar = 'collapsed'; else delete shell.dataset.sidebar;
  const L = snap(shell, p);

  const opts: KeyframeAnimationOptions = { duration: dur, easing, id: ID };
  shell.setAttribute(MOVING_ATTR, '');
  const gen = (generation.get(shell) ?? 0) + 1;
  generation.set(shell, gen);
  const done = () => { if (generation.get(shell) === gen) settle(shell); };
  // 面は、格子の列が今の形になった位置から、前の左端の分だけずらして始め、元の位置へ滑る。幅は補間しない。
  // 右の端は、開くときは本文が狭まった分だけ空き、閉じるときはシェルの外へ出て切られる。
  p.surfaces.forEach((el, i) => el.animate([{ transform: `translateX(${F.lefts[i]! - L.lefts[i]!}px)` }, { transform: 'none' }], opts));
  // サイドバーの箱は、前の幅から今の幅まで動かす。端末は中に無いので、幅を補間してよい。
  const side = p.side?.animate([{ width: `${F.sideW}px` }, { width: `${L.sideW}px` }], opts);
  // 取り消された動き（開閉し直した）の後始末は、世代が古いので印を外さない。すぐ後に始まる新しい動きのものだからである。
  if (side) side.finished.then(done, done); else done();

  // 項目の箱は位置と大きさと角の丸みを移し、中のアイコンは、箱の動きを打ち消したうえで自分の場所の差を移す。
  const shown = { visibility: 'visible' } as const;
  p.items.forEach((it, i) => {
    const a = F.items[i]!, b = L.items[i]!;
    // 右端に揃えた箱は、サイドバーの幅に付いて横へ動くので、サイドバーの右端からの位置の差だけを埋める。
    const dx = it.edge ? (a.box.x + a.box.w - F.sideW) - (b.box.x + b.box.w - L.sideW) : a.box.x - b.box.x;
    it.box.animate([
      { transform: `translate(${dx}px, ${a.box.y - b.box.y}px)`, width: `${a.box.w}px`, height: `${a.box.h}px`, borderRadius: a.radius },
      { transform: 'none', width: `${b.box.w}px`, height: `${b.box.h}px`, borderRadius: b.radius },
    ], opts);
    if (it.icon && a.icon && b.icon) it.icon.animate([{ transform: shift(a.icon, a.box, b.icon, b.box) }, { transform: 'none' }], opts);
    // 項目名は、閉じるときはその場で早めに薄れてサイドバーに切られ、開くときはサイドバーが広がってから現れる。閉じたサイドバーでは吹き出しとして隠れている。
    if (it.label && a.label && b.label) {
      if (collapsed) {
        const t = shift(a.label, a.box, b.label, b.box);
        it.label.animate([{ transform: t, opacity: 1, ...shown }, { transform: t, opacity: 0, offset: 0.35, ...shown }, { transform: t, opacity: 0, ...shown }], opts);
      } else {
        it.label.animate([{ opacity: 0, transform: 'translateX(-6px)' }, { opacity: 0, offset: 0.35 }, { opacity: 1, transform: 'none' }], opts);
      }
    }
  });

  // 図のハンガーは、サイドバーの動きに引かれて振り子で揺れて止まる。閉じると右へ、開くと左へ引かれる（composite: add、回転の中心はフックの辺り）。
  p.mark?.animate(swingKeyframes(collapsed ? 1 : -1), { duration: swingMs(), composite: 'add', id: ID });
}

const WIDTH_ID = 'sidebar-width';

/**
 * 幅の変わり目の動き（矢印、ダブルクリックで戻す）。from は前の --sidebar-w の値。
 * 開閉と同じく、前の値を一瞬だけ書き戻して列の幅を測り、今の幅まで列と --col1 を動かす。
 */
export function playSidebarWidth(shell: HTMLElement, from: string): void {
  const dur = motionMs('--dur', shell);
  if (!dur || typeof shell.animate !== 'function') { settleNow(shell); return; }
  for (const a of shell.getAnimations()) if (a.id === WIDTH_ID) a.cancel();
  const now = shell.style.getPropertyValue('--sidebar-w');
  shell.style.setProperty('--sidebar-w', from);
  const F = { cols: getComputedStyle(shell).gridTemplateColumns, col1: getComputedStyle(shell).getPropertyValue('--col1').trim() };
  shell.style.setProperty('--sidebar-w', now);
  const L = { cols: getComputedStyle(shell).gridTemplateColumns, col1: getComputedStyle(shell).getPropertyValue('--col1').trim() };
  if (F.cols === L.cols && F.col1 === L.col1) { settleNow(shell); return; }
  beginLayoutMotion(shell);
  const a = shell.animate([{ gridTemplateColumns: F.cols, '--col1': F.col1 }, { gridTemplateColumns: L.cols, '--col1': L.col1 }], { duration: dur, easing: motionEase('--ease-out', shell), id: WIDTH_ID });
  a.finished.then(() => endLayoutMotion(shell), () => endLayoutMotion(shell));
}
