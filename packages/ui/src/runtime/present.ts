import type { Screen, State } from '../mediator/types.ts';

/**
 * 状態の変化を画面へ出す（RuntimeDeps.present）。
 * 画面が替わるときと、⌘K パレットが閉じて何も上に残らないときだけ、View Transitions で包んで描き替える。
 * 一覧の行か Home の実行中のカードからセッションを開くと、その行がセッション画面の上段へ広がる（決めの動き）。
 * 名前と状態の点は、行の中の場所から上段の場所へそれぞれ動く。
 * 戻ると、上段が元の行へ縮んで帰る。
 * 出る画面と入る画面の重ね合わせは base.css の ::view-transition の規則が、入る画面の動きは .screen の enter が受け持つ。
 * 会話から会話への切り替えは包まない。中身をすぐ替え、動きはサイドバーの選択の背景の滑りが受け持つ（views/sidebarCurrentSlide.ts）。
 * 遷移の update が走る前に来た次の present は何もしない。
 * 1 回の切り替えで、クリックの dispatch と hash.changed の dispatch が数 ms 差で続けて来る。
 * 描いた状態（shown）は update が走るまで古いままなので、2 回目も画面が替わって見え、1 回目を捨てて中身の空の画面を古い側に撮ってしまう。
 * update が呼ぶ commit は、その時点の最後の状態に追いつくので、2 回目の中身も漏れない。
 * 遷移で描いた .screen には data-no-enter を付け、enter を止める（base.css）。root の重ねと同じ長さの enter が重なると、中ほどで全体がくすむため。
 * 遷移の後に enter が再生し直されないよう、印は root の一時の属性ではなく要素に付ける。
 * View Transitions が無い環境（macOS 13 と 14 の WKWebView）と reduced motion では、包まずにその場で描く（enter が唯一の動きになる）。
 * 遷移の間はコピーが画面を覆い、クリックが下の部品に到着しない。skip で遷移を終わらせ、clickThrough.ts がクリックを通す。
 */

/** 見た目の移り変わりに要る、ブラウザの受け口。試験が差し替える。 */
export type PresentEnv = {
  /** document.startViewTransition。無い環境では undefined。 */
  startViewTransition?: (update: () => void) => { ready: Promise<unknown>; finished: Promise<unknown>; skipTransition(): void };
  reducedMotion(): boolean;
  /** react-dom の flushSync。包んだ中で React の描画を同期させ、入る画面のコピーに間に合わせる。 */
  flushSync(fn: () => void): void;
  root: ParentNode;
  /** 直前に押された要素と、いまフォーカスのある要素。どの行から広げるかを決めるのに使う。 */
  pressed(): Element | null;
  focused(): Element | null;
  /** 要素が、ヘッダの下の見えている中身の範囲に掛かっているか。
   * コピーは祖先に切り取られないので、見えていない行に名前を付けると、一覧の外に影が描かれる。 */
  visible(el: Element): boolean;
};

/** 行とセッション画面の上段に、遷移の間だけ付ける名前。器、状態の点、名前の 3 組である。 */
export const SESSION_MORPH = 'session-morph';
export const SESSION_MORPH_DOT = 'session-morph-dot';
export const SESSION_MORPH_NAME = 'session-morph-name';
/** パレットと検索欄の錠剤（狭いヘッダでは虫眼鏡のボタン）に、閉じる遷移の間だけ付ける名前。 */
export const PALETTE_MORPH = 'palette-morph';

type Pair = { name: string; from: HTMLElement | null; to: () => HTMLElement | null };
/** 器と、その中の状態の点と名前。 */
type Parts = { box: HTMLElement; dot: HTMLElement | null; name: HTMLElement | null };
/** 行の種類。一覧の行と Home の実行中のカードを分ける。 */
type Kind = 'row' | 'card';

// 画面の同一性は名前と id で見る。Home の検索語（q）はハッシュに載るが、画面は替わっていない。
const screenKey = (s: Screen) => ('id' in s ? `${s.name}:${s.id}` : s.name);
/** 描かれている要素だけを返す。 */
const drawn = (el: HTMLElement | null): HTMLElement | null => (el && getComputedStyle(el).display !== 'none' ? el : null);
const rowOf = (id: string) => `[data-morph-id="${id.replace(/["\\]/g, '\\$&')}"]`;
const kindOf = (el: Element): Kind => (el.classList.contains('live-card') ? 'card' : 'row');
const rowParts = (el: HTMLElement): Parts => ({ box: el, dot: el.querySelector<HTMLElement>('.dot'), name: el.querySelector<HTMLElement>('.row-name, .live-name') });
const heroParts = (el: HTMLElement): Parts => ({ box: el, dot: el.querySelector<HTMLElement>('.dot'), name: el.querySelector<HTMLElement>('.session-name') });
// 器の組と、点の組と、名前の組。行き先は描き替えの後にしか無いので、関数で遅らせて探す。
const morph = (src: Parts, dst: () => Parts | null): Pair[] => [
  { name: SESSION_MORPH, from: src.box, to: () => dst()?.box ?? null },
  { name: SESSION_MORPH_DOT, from: src.dot, to: () => dst()?.dot ?? null },
  { name: SESSION_MORPH_NAME, from: src.name, to: () => dst()?.name ?? null },
];

/** 状態の変化を画面へ出す関数と、動いている遷移を終わらせる skip。skip は遷移があれば true を返す。 */
export type Present = ((commit: () => void, prev: State, next: State) => void) & { skip(): boolean };

export function createPresent(env: PresentEnv): Present {
  const q = (sel: string) => env.root.querySelector<HTMLElement>(sel);
  const shown = (el: HTMLElement | null | undefined) => (el && env.visible(el) ? el : null);
  // どの種類の行から開いたか。戻るときは同じ種類の行を好んで縮む。
  let origin: { id: string; kind: Kind } | null = null;
  // 開いた行。押した要素、フォーカスのあるカード、フォーカスのある一覧のカーソルの行の順に探す。
  // どれでもなければ（パレットやキーボードの近道から開いたとき）広げず、ふつうの画面遷移にする。
  // 同じセッションが実行中のカードと最近の行の両方にあっても、名前は 1 つにしか付けない。2 つあると遷移ごと捨てられる。
  const opened = (id: string): HTMLElement | null => {
    const sel = rowOf(id);
    const hit = env.pressed()?.closest<HTMLElement>(sel) ?? env.focused()?.closest<HTMLElement>(sel);
    if (hit) return shown(hit);
    return shown(env.focused()?.closest('.rows-host')?.querySelector<HTMLElement>(`${sel}[data-cursor="true"]`));
  };
  // 縮んで帰る行。見えている行だけを候補にし、開いたときと同じ種類の行を好む。
  // Home では実行中のカードが DOM の先に来るので、最近の行から開いたのにカードへ縮むことがある。
  const returnTo = (id: string): HTMLElement | null => {
    const all = [...env.root.querySelectorAll<HTMLElement>(rowOf(id))].filter((el) => env.visible(el));
    const kind = origin?.id === id ? origin.kind : null;
    return all.find((el) => kindOf(el) === kind) ?? all[0] ?? null;
  };
  // いま動いている遷移。終わるか、終わらせるか、次の遷移に替わると外す。
  let active: { skipTransition(): void } | null = null;
  // update がまだ走っていない遷移があるか。ある間に来た present は、その update の commit が最後の状態まで描くので何もしない。
  let pending = false;
  // 遷移の update が描いた .screen に印を付ける。印のある .screen は enter を再生しない（base.css）。
  // 遷移の間だけ root の属性で止める方式だと、遷移が終わって属性が外れた瞬間に animation の指定が戻り、enter が最初から再生される。
  // 印は要素に付けるので、遷移が終わっても外れず、再生は起きない。次の画面は新しい要素なので、包まない描き替えでは enter が働く。
  const markScreens = () => { for (const el of env.root.querySelectorAll('.screen')) el.setAttribute('data-no-enter', ''); };
  const present = (commit: () => void, prev: State, next: State): void => {
    if (pending) return;
    const bothSessions = prev.screen.name === 'session' && next.screen.name === 'session';
    const screenChanged = !bothSessions && prev.screen.name !== 'booting' && screenKey(prev.screen) !== screenKey(next.screen);
    // 錠剤へ戻るのは、パレットが閉じて何も上に残らないときだけにする。
    // 別のダイアログへ移るとき（パレットから新規セッションを開くときなど）は、そのダイアログが自分で現れる。
    const paletteClosed = prev.overlay.kind === 'palette' && next.overlay.kind === 'none';
    const start = env.startViewTransition;
    if ((!screenChanged && !paletteClosed) || !start || env.reducedMotion()) { commit(); return; }
    const pairs: Pair[] = [];
    const to = next.screen;
    const from = prev.screen;
    if (screenChanged && to.name === 'session' && from.name !== 'session') {
      const src = opened(to.id);
      origin = src ? { id: to.id, kind: kindOf(src) } : null;
      if (src) pairs.push(...morph(rowParts(src), () => { const el = q('[data-morph-hero]'); return el ? heroParts(el) : null; }));
    }
    if (screenChanged && from.name === 'session' && to.name !== 'session') {
      const src = q('[data-morph-hero]');
      if (src) pairs.push(...morph(heroParts(src), () => { const el = returnTo(from.id); return el ? rowParts(el) : null; }));
    }
    if (paletteClosed) {
      // ヘッダーの「移動・操作」の錠剤へ戻す。狭いときも錠剤は虫眼鏡だけになって残る。
      // 折りたたんだ（display: none の）要素はコピーの行き先にならず、名前だけ付けるとパレットのコピーがその場に残って薄れていくので、見えていなければ組を作らない。
      // 要素は描き替えの後に探す（描き替えで作り直されることがある）。
      if (drawn(q('#global-search'))) pairs.push({ name: PALETTE_MORPH, from: q('.palette'), to: () => q('#global-search') });
    }
    // 出る側に名前を付けてからコピーを取らせる。
    const froms = pairs.map((p) => p.from);
    froms.forEach((el, i) => { if (el) el.style.viewTransitionName = pairs[i]!.name; });
    const named: HTMLElement[] = [];
    pending = true;
    const t = start(() => {
      pending = false;
      // 同じ名前が 2 つあると遷移ごと捨てられるので、入る側に付ける前に出る側から外す。
      for (const el of froms) if (el) el.style.viewTransitionName = '';
      env.flushSync(commit);
      markScreens();
      // 出る側が無かった組は、入る側にも付けない。片方だけの組は、その場で唐突に現れて見えるからである。
      pairs.forEach((p, i) => {
        if (!froms[i]) return;
        const el = p.to();
        if (el) { el.style.viewTransitionName = p.name; named.push(el); }
      });
    });
    active = t;
    // 次の遷移に割り込まれると ready と finished は拒否される。描き替えは済んでいるので、拒否は捨てて名前だけ外す。
    t.ready.catch(() => {});
    t.finished.catch(() => {}).then(() => {
      for (const el of named) el.style.viewTransitionName = '';
      if (active === t) active = null;
    });
  };
  const skip = (): boolean => {
    if (!active) return false;
    active.skipTransition();
    active = null;
    // 終わらせた遷移の update は、いずれ呼ばれて最後の状態まで描く。次の遷移を止めるほどの理由にはならない。
    pending = false;
    return true;
  };
  return Object.assign(present, { skip });
}
