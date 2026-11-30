/**
 * ヘッダーの右の列を、ウィンドウの幅に合わせて折りたたむ仕組み。
 * 決め打ちの幅で折りたたむと、同期の文や件数のように長さの変わる中身に追いつかず、隣の部品に重なって描かれる。
 * そこで、段ごとに実際に要る幅を測り、収まる最初の段を選ぶ。
 * ここには、どこまで折りたたむかを決める純関数と、段に応じて部品に印を付ける関数を置く。
 * 測ってこの 2 つを呼ぶのは useHeaderFold.ts である。
 */

/**
 * 折りたたむ部品の組を、優先度の低い順に並べたもの。
 * 段 n では、先頭から n 組を折りたたむ。
 * 部品は data-fold-at に、ここでの位置（foldAt）を持つ。
 */
export const FOLD_STEPS = [
  // 索引の進みは一時的な表示で、同じものが設定の画面にもある。
  'progress',
  // 未送信の件数は、同期の文の title に残す。送信に失敗したトランスクリプトは誤りなので折りたたまない。
  'sync-counts',
  // 「任せる」は手の絵だけになる。名前は aria-label に残す。
  'away-label',
  // 錠剤は虫眼鏡だけになる。名前は読み上げに残す。
  'search-label',
  // 同期の文は状態の点だけになる。点はリンクの中にあり、押せば設定の同期の群へ行ける。
  'sync-label',
  // 新しいセッションは「＋」だけになる。名前は aria-label に残す。
  'new-session-label',
  // 棒を折りたたんでも、見出しと数字で割合は読める。
  // 使用量はヘッダーでいちばん見られるので、文字の部品を全部縮めてから縮める（2026-11-30。以前は 3 番目で、「任せる」が増えて棒が先に消えていた）。
  'gauge-bars',
  // ゲージは見出しと数字ごと折りたたむ。見出しの無い数字は、何の割合か読めないからである。
  'gauges',
] as const;

export type FoldStep = (typeof FOLD_STEPS)[number];

/** いちばん奥の段。すべての組を折りたたんだ段である。 */
export const FOLD_LEVELS = FOLD_STEPS.length;

/** 部品の data-fold-at に書く値。 */
export function foldAt(step: FoldStep): number {
  return FOLD_STEPS.indexOf(step);
}

/**
 * どこまで折りたたむかを決める。
 * need(段) はその段で右の列に要る幅で、段が進むほど小さくなる。
 * 収まる最初の段が今の段より奥なら、そこまで進む。
 * 今の段より手前で収まるなら、slack の分のゆとりを持って収まる段までだけ戻す。
 * ちょうどの幅で戻すと、1px の揺れで進んだり戻ったりして、見た目がぴくぴくするからである。
 * need は測るたびにレイアウトを再構成するので、答えを決めるのに要る段だけを呼ぶ。
 * 使える幅が 0 以下のとき（隠れている間や、配置を測れない環境）は、今の段を保つ。
 */
export function chooseFoldLevel(input: { need: (level: number) => number; levels: number; available: number; current: number; slack: number }): number {
  const { need, levels, available, current, slack } = input;
  if (!(available > 0)) return current;
  let fit = levels;
  for (let level = 0; level < levels; level++) {
    if (need(level) <= available) { fit = level; break; }
  }
  if (fit >= current) return fit;
  for (let level = fit; level < current; level++) {
    if (need(level) + slack <= available) return level;
  }
  return current;
}

/**
 * 段に応じて、root の中の部品に折りたたんだ印（data-folded）を付け外しする。
 * 見た目は base.css が印を見て決める。
 */
export function applyFold(root: HTMLElement, level: number): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-fold-at]')) {
    if (Number(el.dataset.foldAt) < level) el.setAttribute('data-folded', '');
    else el.removeAttribute('data-folded');
  }
}
