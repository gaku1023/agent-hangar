import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

// ホームの動き（設計書「Home のバナーと引き出し」「Home の一覧」「見た目と動き」）のうち、CSS が持つもの。長さと曲線はトークンを通す。
const read = (f: string) => fs.readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** 選択子に当たる宣言の塊。 */
const block = (css: string, selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1]!.trim() === selector)?.[2] ?? '';

describe('ホームの動きの CSS', () => {
  it('始める前の確認の進みの棒は、幅を --dur で伸ばす', () => {
    expect(block(read('./home.css'), '.home-band .band-prog > span')).toMatch(/transition: width var\(--dur\) var\(--ease-out\)/);
  });
  it('一覧の行は並び替えで滑らせない（⑤ の c。並びはいきなり替え、印は markHit の [data-hit] が持つ）', () => {
    const base = read('./base.css');
    expect(base).not.toContain('data-glide');
    expect(block(base, '[data-hit]')).toMatch(/animation: hit var\(--dur-flash\)/);
  });
  it('選んだタブとページの塗りは、1 コマ置いてから位置と大きさを --dur-press で滑らせる', () => {
    const rows = read('./rows.css');
    for (const sel of [".sessions-tabs[data-ready='true'] .sessions-tab-thumb", ".pager-nums[data-ready='true'] .pager-thumb"]) {
      expect(block(rows, sel), sel).toMatch(/left var\(--dur-press\) var\(--ease-enter\)/);
      expect(block(rows, sel), sel).toMatch(/width var\(--dur-press\) var\(--ease-enter\)/);
    }
    // 塗りは敷いた 1 つだけが持ち、選んだボタン自身は地を持たない。
    expect(block(rows, ".sessions-tab[aria-pressed='true']")).not.toMatch(/box-shadow/);
    expect(block(rows, ".pager-btn[aria-current='page']")).not.toMatch(/background: var/);
  });
  it('右下の通知カードの間は gap ではなく通知カードごとの上の余白で空ける（出る通知カードが余白ごと折りたたまれ、外れた瞬間に間が跳ばない）', () => {
    const base = read('./base.css');
    expect(block(base, '.toasts')).not.toMatch(/gap:/);
    expect(block(base, '.toast-waiting-list')).not.toMatch(/gap:/);
    expect(block(base, '.toasts > .toast, .toast-waiting-list > .toast')).toMatch(/margin-top: calc\(var\(--u\) \* 2\)/);
  });
  it('統括のパネルが開いている間、右下の通知カードはパネルの左に出る。パネルと同じ --dur と --ease-out で動き、幅のつまみを掴んでいる間は付いて動く', () => {
    const base = read('./base.css');
    const open = block(base, ':root:has(.orch[data-open]) .toasts');
    expect(open).toMatch(/right: calc\(var\(--float-gap\) \+ min\(var\(--orch-w\), 44vw\) \+ var\(--u\) \* 4\)/);
    expect(block(base, '.toasts')).toMatch(/transition: right var\(--dur\) var\(--ease-out\)/);
    expect(block(base, ':root:has(.shell[data-orch-drag]) .toasts')).toMatch(/transition: none/);
  });
});
