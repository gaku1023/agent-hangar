import { liveSessionIds, type Store } from '../store/store.ts';
import type { Input, State, Step } from './types.ts';

/** サイドバーの折りたたみを残す localStorage の鍵。値は真偽値そのもの。 */
export const SIDEBAR_KEY = 'sidebar.collapsed';

/** サイドバーを細いバーに縮める・戻す。開閉のたびに保存し、再読み込みや再起動の後も同じ形で開く。 */
export function sidebarStep(state: State, input: Input): Step | null {
  if (input.kind !== 'action' || input.action.type !== 'sidebar.toggle') return null;
  const collapsed = !state.sidebarCollapsed;
  return { state: { ...state, sidebarCollapsed: collapsed }, effects: [{ kind: 'storage.save', key: SIDEBAR_KEY, value: collapsed }] };
}

/** サイドバーの「動いている」の並びを残す localStorage の鍵。値はセッションの id の配列。 */
export const SIDEBAR_ORDER_KEY = 'sidebar.order';

/** 並びを id の配列に整える。配列でなければ空にし、文字列でない要素と重なりは落とす。 */
export function cleanSidebarOrder(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === 'string' && x !== ''))];
}

/** 覚える id の上限。抜けたセッションの位置も覚えておくので、決めておかないと増え続ける。 */
export const SIDEBAR_ORDER_MAX = 200;

/**
 * 並べ替えた結果（いま動いている行の並び）を、覚えた並びに織り込む。
 * 動いている行が座っていた位置だけを新しい順で埋め直し、抜けているセッションの位置は動かさない。resume したときに元の場所へ戻すためである。
 * まだ覚えていない id が混じっていたら末尾に足す。
 */
export function mergeSidebarOrder(order: string[], moved: string[]): string[] {
  const known = new Set(order);
  const seats = moved.filter((id) => known.has(id));
  const taken = new Set(seats);
  let i = 0;
  return [...order.map((id) => (taken.has(id) ? seats[i++]! : id)), ...moved.filter((id) => !known.has(id))];
}

/** 上限を超えた分を、動いていないものの先頭の側から落とす。動いているものは落とさない。超えていなければ元のまま返す。 */
export function trimSidebarOrder(order: string[], live: string[]): string[] {
  let over = order.length - SIDEBAR_ORDER_MAX;
  if (over <= 0) return order;
  const on = new Set(live);
  return order.filter((id) => on.has(id) || over-- <= 0);
}

/** 「動いている」の行を並べ替えたとき。並びを覚え、保存する。ドラッグの途中は部品の中だけで動かし、ここへは離したときだけ来る。 */
export function sidebarOrderStep(state: State, input: Input): Step | null {
  if (input.kind !== 'action' || input.action.type !== 'sidebar.order') return null;
  const order = mergeSidebarOrder(state.sidebarOrder, cleanSidebarOrder(input.action.ids));
  return { state: { ...state, sidebarOrder: order }, effects: [{ kind: 'storage.save', key: SIDEBAR_ORDER_KEY, value: order }] };
}

/** サイドバーの「実行中」で折りたたんだグループを残す localStorage の鍵。値はプロジェクトの id の配列で、未分類は空の文字列。 */
export const SIDEBAR_FOLDED_KEY = 'sidebar.folded';

/** 折りたたんだグループの並びを整える。配列でなければ空にし、文字列でない要素と重なりは落とす。未分類を表す空の文字列は残す。 */
export function cleanSidebarFolded(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === 'string'))];
}

/** 「実行中」のグループを開く・折りたたむ。保存し、開き直しても同じ形で出す。形が変わらなければ何もしない。 */
export function sidebarFoldStep(state: State, input: Input): Step | null {
  if (input.kind !== 'action' || input.action.type !== 'sidebar.fold') return null;
  const { key, open } = input.action;
  if (state.sidebarFolded.includes(key) !== open) return { state, effects: [] };
  const folded = open ? state.sidebarFolded.filter((k) => k !== key) : [...state.sidebarFolded, key];
  return { state: { ...state, sidebarFolded: folded }, effects: [{ kind: 'storage.save', key: SIDEBAR_FOLDED_KEY, value: folded }] };
}

/** サイドバーの幅を残す localStorage の鍵。値は px の数。 */
export const SIDEBAR_WIDTH_KEY = 'sidebar.width';
/** 既定で最小の幅。境目のダブルクリックでここへ戻す。base.css の --sidebar-w の初期値と同じ。 */
export const SIDEBAR_WIDTH_DEFAULT = 208;
export const SIDEBAR_WIDTH_MAX = 400;
/** ウィンドウの幅に対する上限の割合。狭いウィンドウで本文を潰さないため。 */
export const SIDEBAR_WIDTH_VIEWPORT = 0.35;

/** 幅を範囲に収めて丸める。数でなければ既定にする。 */
export function cleanSidebarWidth(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.max(SIDEBAR_WIDTH_DEFAULT, Math.min(SIDEBAR_WIDTH_MAX, Math.round(v)));
}

/** --sidebar-w に書く値。ウィンドウの幅の 35% で頭打ちにするが、既定より狭くはしない。 */
export const sidebarWidthCss = (width: number): string => `clamp(${SIDEBAR_WIDTH_DEFAULT}px, ${SIDEBAR_WIDTH_VIEWPORT * 100}vw, ${width}px)`;

/** サイドバーの幅を変える。保存し、開き直しても同じ幅で出す。同じ幅なら何もしない。 */
export function sidebarWidthStep(state: State, input: Input): Step | null {
  if (input.kind !== 'action' || input.action.type !== 'sidebar.width') return null;
  const width = cleanSidebarWidth(input.action.width);
  if (width === state.sidebarWidth) return { state, effects: [] };
  return { state: { ...state, sidebarWidth: width }, effects: [{ kind: 'storage.save', key: SIDEBAR_WIDTH_KEY, value: width }] };
}

/**
 * 動いているセッションの顔ぶれを、ストアから読んで並びに合わせる（store.ts の liveSessionIds）。ストアが変わるたびに呼ばれる。
 * 初めて現れたものを、始めた順で並びの末尾に書き足す。場所はここで決まり、以後は利用者が動かすまで変わらない。
 * 減ったときは何もしない。抜けたセッションの位置を残しておき、戻ってきたら同じ場所に出す。
 * 書き足したものは並びに残るので、顔ぶれが同じ間は何度呼ばれても何もしない。
 */
export function sidebarLiveStep(state: State, store: Store): Step {
  const ids = liveSessionIds(store);
  const known = new Set(state.sidebarOrder);
  const fresh = ids.filter((id) => !known.has(id));
  if (fresh.length === 0) return { state, effects: [] };
  const order = trimSidebarOrder([...state.sidebarOrder, ...fresh], ids);
  return { state: { ...state, sidebarOrder: order }, effects: [{ kind: 'storage.save', key: SIDEBAR_ORDER_KEY, value: order }] };
}
