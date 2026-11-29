import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import type { TranscriptItem } from '../presenters/session.ts';
import { toolItem } from '../test/items.ts';
import { Transcript, rowWindow } from './Transcript.tsx';

const items: TranscriptItem[] = [
  { kind: 'user', seq: 0, text: 'hi', when: '10:00' },
  { kind: 'assistant', seq: 1, text: 'bye', when: '10:01' },
];

// jsdom はレイアウトを持たないので、寸法とスクロール位置を定義して流し込む。
function setup(follow: boolean, live = true) {
  const onAction = vi.fn();
  const { container } = render(<ActionRoot onAction={onAction}><Transcript sessionId="s1" items={items} hasMore={false} loading={false} follow={follow} live={live} remaining={0} /></ActionRoot>);
  const el = container.querySelector('.tr') as HTMLDivElement;
  Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: 200, configurable: true });
  const scrollTo = (top: number) => { Object.defineProperty(el, 'scrollTop', { value: top, configurable: true, writable: true }); fireEvent.scroll(el); };
  return { onAction, scrollTo };
}

describe('Transcript の空', () => {
  it('行が無くても「トランスクリプトがありません」と言い直さない', () => {
    const { container } = render(<ActionRoot onAction={vi.fn()}><Transcript sessionId="s1" items={[]} hasMore={false} loading={false} follow live={false} remaining={0} /></ActionRoot>);
    expect(container.querySelector('.empty')).toBeNull();
    expect(container.textContent).not.toContain('トランスクリプトがありません');
    cleanup();
  });
});

describe('Transcript の追従', () => {
  it('下へ向かう途中のスクロールでは追従を切らない', () => {
    // 追従中の自動スクロールは上から下へ進むので、scrollTop は増え続ける。
    const { onAction, scrollTo } = setup(true);
    scrollTo(100); scrollTo(300); scrollTo(600);
    expect(onAction).not.toHaveBeenCalled();
  });
  it('上へ戻ったら追従を切る', () => {
    const { onAction, scrollTo } = setup(true);
    scrollTo(600); scrollTo(500);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.follow', sessionId: 's1', follow: false });
  });
  it('追従を切った状態で末尾に着いたら追従に戻す', () => {
    const { onAction, scrollTo } = setup(false);
    scrollTo(400);
    expect(onAction).not.toHaveBeenCalled();
    scrollTo(790);
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.follow', sessionId: 's1', follow: true });
  });
  it('終了したセッションでも上へ戻ったら追従を切る', () => {
    // live が null のセッションこそ読み返す対象である。追うのをやめられないと遡れない。
    const { onAction, scrollTo } = setup(true, false);
    scrollTo(600); scrollTo(500);
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.follow', sessionId: 's1', follow: false });
  });
  it('終了したセッションでは末尾に着いても追従に戻さない', () => {
    // 新着が到着しないので、末尾に貼り付け直す意味がない。
    const { onAction, scrollTo } = setup(false, false);
    scrollTo(790);
    expect(onAction).not.toHaveBeenCalled();
  });
});

const many = (n: number, from = 0): TranscriptItem[] => Array.from({ length: n }, (_, i) => ({ kind: i % 2 === 0 ? 'user' as const : 'assistant' as const, seq: from + i, text: `行 ${from + i}`, when: '10:00' }));

type Over = Partial<Parameters<typeof Transcript>[0]>;
function draw(over: Over) {
  const onAction = vi.fn();
  const props = { sessionId: 's1', items: [], hasMore: false, loading: false, follow: true, live: true, remaining: 0, ...over };
  const r = render(<ActionRoot onAction={onAction}><Transcript {...props} /></ActionRoot>);
  const el = r.container.querySelector('.tr') as HTMLDivElement;
  Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { value: 1_000_000, configurable: true });
  const scrollTo = (top: number) => { Object.defineProperty(el, 'scrollTop', { value: top, configurable: true, writable: true }); fireEvent.scroll(el); };
  const seqs = () => [...r.container.querySelectorAll('.tr-row')].map((x) => Number(x.getAttribute('data-seq')));
  const redraw = (next: Over) => r.rerender(<ActionRoot onAction={onAction}><Transcript {...props} {...next} /></ActionRoot>);
  return { ...r, el, scrollTo, seqs, redraw, onAction };
}

describe('Transcript の追従のスクロール', () => {
  // WebKit の滑らかなスクロール（scrollIntoView の smooth）は、途中で scrollTop を書き換えても止まらず、書き換えを古い位置で上書きする。
  // 追従は測り直しのたびに下端へ跳び直すので、任せると上へ引き戻され、それを利用者が戻したと読んで追従が切れていた。
  it('新着を追うのに、ブラウザの滑らかなスクロールを使わない', () => {
    const spy = vi.fn();
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = spy;
    try {
      const t = draw({ items: [], follow: true });
      t.redraw({ items: many(20) });
      t.redraw({ items: many(21) });
      expect(spy.mock.calls.filter(([o]) => (o as ScrollIntoViewOptions | undefined)?.behavior === 'smooth')).toEqual([]);
    } finally { Element.prototype.scrollIntoView = orig; }
  });
  it('末尾のすぐ近くに新着が到着したら、下端へスクロールする', () => {
    const t = draw({ items: many(20), follow: true });
    Object.defineProperty(t.el, 'scrollHeight', { value: 1500, configurable: true });
    Object.defineProperty(t.el, 'scrollTop', { value: 800, configurable: true, writable: true });
    t.redraw({ items: many(21) });
    expect(t.el.scrollTop).toBe(900);
  });
});

describe('Transcript の仮想スクロール', () => {
  it('500 行でも 5,000 行でも、DOM に載る行の数は変わらない', () => {
    const a = draw({ items: many(500), follow: false });
    a.scrollTo(0);
    const small = a.seqs().length;
    cleanup();
    const b = draw({ items: many(5000), follow: false });
    b.scrollTo(0);
    const big = b.seqs().length;
    expect(small).toBe(big);
    expect(big).toBeGreaterThan(0);
    expect(big).toBeLessThan(80);
  });
  // 箱の高さはウィンドウの残りで決まる。
  // バナーが出入りしたり右欄を開け閉めしたりすると、ウィンドウの大きさが変わらなくても箱が変わる。
  it('箱の大きさが変わったら測り直して、見える分の行を描く', () => {
    const observers: { cb: () => void; el: Element | null }[] = [];
    vi.stubGlobal('ResizeObserver', class { o: { cb: () => void; el: Element | null }; constructor(cb: () => void) { this.o = { cb, el: null }; observers.push(this.o); } observe(el: Element) { this.o.el = el; } disconnect() {} });
    try {
      const t = draw({ items: many(5000), follow: false });
      t.scrollTo(0);
      const before = t.seqs().length;
      const box = observers.find((o) => o.el === t.el);
      expect(box).toBeDefined();
      Object.defineProperty(t.el, 'clientHeight', { value: 3000, configurable: true });
      act(() => box!.cb());
      expect(t.seqs().length).toBeGreaterThan(before);
    } finally { vi.unstubAllGlobals(); }
  });
  it('追っている間は末尾の行だけを描く', () => {
    const t = draw({ items: many(5000), follow: true });
    t.scrollTo(999_000);
    const seqs = t.seqs();
    expect(seqs.at(-1)).toBe(4999);
    expect(seqs[0]).toBeGreaterThan(4900);
    expect(seqs.length).toBeLessThan(80);
  });
  it('追うのをやめたら、スクロールした位置の行を描く', () => {
    const t = draw({ items: many(5000), follow: false });
    t.scrollTo(0);
    const head = t.seqs();
    expect(head[0]).toBe(0);
    t.scrollTo(10_000);
    const mid = t.seqs();
    expect(mid[0]).toBeGreaterThan(head.at(-1)!);
    expect(mid.length).toBeLessThan(80);
    t.scrollTo(100_000);
    expect(t.seqs()[0]).toBeGreaterThan(mid.at(-1)!);
  });
  it('続きを読み込んで行が増えても、見ている行とスクロール位置は動かない', () => {
    const t = draw({ items: many(500), follow: false, hasMore: true, remaining: 300 });
    t.scrollTo(10_000);
    const before = t.seqs();
    expect(before.length).toBeGreaterThan(0);
    t.redraw({ items: [...many(500), ...many(300, 500)] });
    expect(t.seqs()).toEqual(before);
    expect(t.el.scrollTop).toBe(10_000);
  });
  it('描いた行の高さを測り、次の表示範囲はその高さで決める', () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    // 行の器だけが 200px の高さを持つ jsdom を作る。見積もり（1 行 56px）より十分に高い。
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('tr-row') ? 200 : 0; } });
    try {
      const t = draw({ items: many(5000), follow: false });
      t.scrollTo(0);
      // 表示範囲は 600px と前後 600px ずつ、合わせて 1800px 分。200px の行なら 10 行前後に収まる。
      expect(t.seqs().length).toBeLessThanOrEqual(12);
      expect(t.seqs().length).toBeGreaterThanOrEqual(6);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', desc);
    }
  });
  it('表示範囲の外に居る行は本文ごと DOM から外れる', () => {
    const t = draw({ items: many(5000), follow: false });
    t.scrollTo(200_000);
    expect(t.container.textContent).not.toContain('行 0');
    expect(t.container.querySelectorAll('.msg').length).toBe(t.seqs().length);
  });
  it('表示範囲に入っているサブエージェントのボタンは今までどおり効く', () => {
    const tail: TranscriptItem[] = [...many(4999), toolItem(4999, 'Agent', { description: 'x' }, null, { subagent: { agentId: 'abc', label: 'Agent x' } })];
    const t = draw({ items: tail, follow: true });
    t.scrollTo(999_000);
    fireEvent.click(t.getByText('サブエージェント abc を表示'));
    expect(t.onAction).toHaveBeenCalledWith({ type: 'transcript.selectAgent', sessionId: 's1', agentId: 'abc' });
  });
  it('古い行を読み込むボタンと新着の知らせは仮想化の外に残る', () => {
    const t = draw({ items: many(5000), follow: false, hasMore: true, remaining: 12 });
    t.scrollTo(200_000);
    expect(t.getByText('古い行を読み込む（残り 12 件）')).toBeInTheDocument();
    t.redraw({ items: many(5010), hasMore: true, remaining: 12 });
    expect(t.getByText('新着 10 件')).toBeInTheDocument();
  });
  it('古い行を読み込むボタンは行の上に出る', () => {
    // 押すと過去が前に入るので、ボタンは一覧の上でなければ向きが噛み合わない。
    const t = draw({ items: many(100), follow: false, hasMore: true, remaining: 42 });
    const btn = t.getByText('古い行を読み込む（残り 42 件）');
    const rows = t.container.querySelector('.tr-rows')!;
    expect(btn.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it('古い行を前に足しても、見ている行はその場に留まる', () => {
    const t = draw({ items: many(500, 500), follow: false });
    t.scrollTo(10_000);
    const before = t.seqs();
    t.redraw({ items: [...many(500, 0), ...many(500, 500)] });
    // 1 行 56px の見積もりで 500 行が前に入るので、その分だけ位置を送る。
    expect(t.el.scrollTop).toBe(10_000 + 500 * 56);
    expect(t.seqs()).toEqual(before);
  });
  it('古い行を前に足しても、高さを測り直しても、見ていた行は 1px も動かない', () => {
    // 行の器だけが 200px の世界を作る。前に入る 500 行の見積もり（56px）は実寸と食い違う。
    // 表示範囲の外の行は描かれないので測れない。それでも見ていた行は動いてはならない。
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('tr-row') ? 200 : 0; } });
    try {
      const t = draw({ items: many(500, 500), follow: false, hasMore: true, remaining: 500 });
      t.scrollTo(10_000);
      // 表示範囲の真ん中の行が、器の上端から何 px のところに見えているか。
      const at = (seq: number) => {
        const rows = t.container.querySelector('.tr-rows') as HTMLElement;
        let y = parseFloat(rows.style.paddingTop || '0');
        for (const el of t.container.querySelectorAll('.tr-row')) {
          if (Number(el.getAttribute('data-seq')) === seq) return y - t.el.scrollTop;
          y += (el as HTMLElement).offsetHeight || 56;
        }
        return null;
      };
      const seqs = t.seqs();
      const target = seqs[Math.floor(seqs.length / 2)]!;
      const before = at(target);
      expect(before).not.toBeNull();
      t.redraw({ items: [...many(500, 0), ...many(500, 500)] });
      const after = at(target);
      expect(after).not.toBeNull();
      expect(Math.abs(after! - before!)).toBeLessThan(1);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', desc);
    }
  });
  it('過去へ遡って行が増えても新着の数は動かない', () => {
    const t = draw({ items: many(500, 500), follow: false, live: true, hasMore: true, remaining: 500 });
    t.redraw({ items: [...many(500, 500), ...many(3, 1000)] });
    expect(t.getByText('新着 3 件')).toBeInTheDocument();
    // 古い行を 500 件読み込んでも、新着は 3 件のままである。
    t.redraw({ items: [...many(500, 0), ...many(500, 500), ...many(3, 1000)] });
    expect(t.getByText('新着 3 件')).toBeInTheDocument();
  });
});

describe('終了したセッションのトランスクリプト', () => {
  it('終了したセッションでも遡れて、遡った位置が保たれる', () => {
    const t = draw({ items: many(5000), follow: true, live: false });
    t.scrollTo(999_000);
    t.scrollTo(100_000);
    expect(t.onAction).toHaveBeenCalledWith({ type: 'transcript.follow', sessionId: 's1', follow: false });
    // 親が追うのをやめた状態を返したら、その位置の行が出て、末尾へ引き戻されない。
    t.redraw({ follow: false });
    const seqs = t.seqs();
    expect(seqs[0]).toBeGreaterThan(0);
    expect(seqs.at(-1)).toBeLessThan(4999);
    expect(t.el.scrollTop).toBe(100_000);
  });
  it('高さを測り直しても、見ている行はその場に留まる', () => {
    // 1 行の見積もりは 56px なので、scrollTop 10,000 は 178 行目の 32px 目にあたる。
    // 測り直しで表示範囲の中の行が 200px になると、178 行目より上では 167 から 177 までの 11 行が 56 から 200 へ変わる。
    // 上に増えた 11 * (200 - 56) = 1,584px だけ scrollTop を足せば、178 行目の 32px 目に留まる。
    const t = draw({ items: many(5000), follow: false, live: false });
    t.scrollTo(10_000);
    const topSeq = () => {
      const rows = t.container.querySelector('.tr-rows') as HTMLElement;
      let y = parseFloat(rows.style.paddingTop || '0');
      for (const el of t.container.querySelectorAll('.tr-row')) {
        const h = (el as HTMLElement).offsetHeight || 56;
        if (y + h > t.el.scrollTop) return Number(el.getAttribute('data-seq'));
        y += h;
      }
      return -1;
    };
    expect(topSeq()).toBe(178);
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('tr-row') ? 200 : 0; } });
    try {
      t.redraw({});
      expect(t.el.scrollTop).toBe(11_584);
      expect(topSeq()).toBe(178);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', desc);
    }
  });
});

describe('止まったセッションの本文は最新の末尾から開く', () => {
  const withRowHeight = (h: number, fn: () => void) => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('tr-row') ? h : 0; } });
    try { fn(); } finally { if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', desc); else delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight; }
  };
  it('最初のページが到着して描き終わったら、末尾へ送る（到着する前の仮の高さのままにしない）', () => {
    const t = draw({ items: [], follow: true, live: false });
    withRowHeight(200, () => {
      Object.defineProperty(t.el, 'scrollHeight', { value: 5000, configurable: true });
      t.redraw({ items: many(40) });
      // 測り直した後の全体の高さ（scrollHeight）の底（器の高さ 600 を引いた位置）へ着く。
      expect(t.el.scrollTop).toBeGreaterThanOrEqual(5000 - 600);
      expect(t.seqs().at(-1)).toBe(39);
    });
  });
  it('最初のページを描いたあとに全体の高さが変わっても、末尾に居る', () => {
    const t = draw({ items: many(40), follow: true, live: false });
    withRowHeight(120, () => {
      Object.defineProperty(t.el, 'scrollHeight', { value: 7000, configurable: true });
      t.redraw({});
      expect(t.el.scrollTop).toBeGreaterThanOrEqual(7000 - 600);
    });
  });
  it('冒頭の 1 枚（head）が後から伸びて本文が下へ押されても、末尾に居る', () => {
    // 要約やファイルの一覧は後から到着する。本文の位置は 1 枚の高さの分だけ下がる。
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');
    let top = 100;
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get(this: HTMLElement) { return this.classList.contains('tr-rows') ? top : 0; } });
    try {
      const t = draw({ items: many(40), follow: true, live: false, head: <div>カード</div> });
      top = 400;
      Object.defineProperty(t.el, 'scrollHeight', { value: 9000, configurable: true });
      t.redraw({ head: <div>伸びたカード</div> });
      expect(t.el.scrollTop).toBeGreaterThanOrEqual(9000 - 600);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetTop', desc); else delete (HTMLElement.prototype as { offsetTop?: number }).offsetTop;
    }
  });
  it('跳び先があって追っていないときは、末尾へ送らず跳び先の行へ送る', () => {
    const t = draw({ items: many(40), follow: false, live: false });
    t.redraw({ jump: { seq: 10, query: '', n: 1 } });
    // 見積もり 56px の 10 行目の上端から、器の 3 分の 1（200px）手前。
    expect(t.el.scrollTop).toBe(10 * 56 - 200);
  });
  it('利用者がスクロールして追うのをやめたら、行が増えても末尾へ送らない', () => {
    const t = draw({ items: many(500), follow: true, live: false });
    t.scrollTo(20_000);
    t.scrollTo(10_000);
    expect(t.onAction).toHaveBeenCalledWith({ type: 'transcript.follow', sessionId: 's1', follow: false });
    t.redraw({ follow: false });
    t.redraw({ follow: false, items: many(501) });
    expect(t.el.scrollTop).toBe(10_000);
  });
  it('古い行を読み込むボタンは、追っている最中なら追うのをやめてから読み込む', () => {
    const t = draw({ items: many(40, 100), follow: true, live: false, hasMore: true, remaining: 100 });
    fireEvent.click(t.getByText('古い行を読み込む（残り 100 件）'));
    expect(t.onAction.mock.calls.map(([a]) => (a as { type: string }).type)).toEqual(['transcript.follow', 'transcript.loadMore']);
    expect(t.onAction.mock.calls[0]![0]).toMatchObject({ follow: false });
  });
  it('古い行を読み込んで前に足しても、見ていた位置を保つ', () => {
    const t = draw({ items: many(40, 100), follow: true, live: false, hasMore: true, remaining: 100 });
    t.scrollTo(0);
    fireEvent.click(t.getByText('古い行を読み込む（残り 100 件）'));
    t.redraw({ follow: false });
    t.redraw({ follow: false, items: [...many(100, 0), ...many(40, 100)] });
    expect(t.el.scrollTop).toBe(100 * 56);
  });
});

describe('rowWindow', () => {
  const offsets = [0, 100, 200, 300, 400, 500];
  it('範囲に重なる行だけを返す', () => {
    expect(rowWindow(offsets, 0, 250)).toEqual({ first: 0, last: 2 });
    expect(rowWindow(offsets, 150, 250)).toEqual({ first: 1, last: 2 });
    expect(rowWindow(offsets, 480, 900)).toEqual({ first: 4, last: 4 });
  });
  it('行が無いときは空の範囲', () => {
    expect(rowWindow([0], 0, 100)).toEqual({ first: 0, last: -1 });
  });
});

describe('Transcript のツールの行', () => {
  const long = 'cd /Users/me/.claude/projects/-Users-me-workspace-agent-hangar/memory && grep -n "Dock" notes-on-building-before-returning.md';
  const tool = toolItem(0, 'Bash', { command: long }, null);
  it('要約は 1 行に収める器に入れ、全文は title で読めるようにする', () => {
    const { container } = render(<ActionRoot onAction={vi.fn()}><Transcript sessionId="s1" items={[tool]} hasMore={false} loading={false} follow={true} live={true} remaining={0} /></ActionRoot>);
    const summary = container.querySelector('.tool-sum');
    expect(summary?.textContent).toBe(long);
    expect(container.querySelector('.trow')?.getAttribute('title')).toBe(long);
    cleanup();
  });
  it('開いたツールは、表示範囲の外へ出て戻っても開いたまま', () => {
    const t = draw({ items: [toolItem(0, 'Bash', { command: 'npm test' }, { text: 'PASS', isError: false }), ...many(3000, 1)], follow: false });
    t.scrollTo(0);
    fireEvent.click(t.container.querySelector('.tr-row[data-seq="0"] .trow')!);
    expect(t.container.querySelector('.tr-row[data-seq="0"] .bash')).not.toBeNull();
    t.scrollTo(100_000);
    expect(t.container.querySelector('.tr-row[data-seq="0"]')).toBeNull();
    t.scrollTo(0);
    expect(t.container.querySelector('.tr-row[data-seq="0"] .bash')).not.toBeNull();
  });
});

describe('Transcript の本文', () => {
  it('アシスタントの本文は Markdown として描く', () => {
    const md: TranscriptItem[] = [{ kind: 'assistant', seq: 0, text: '**太字** と `code`', when: '10:00' }];
    const { container } = render(<ActionRoot onAction={vi.fn()}><Transcript sessionId="s1" items={md} hasMore={false} loading={false} follow={true} live={true} remaining={0} /></ActionRoot>);
    expect(container.querySelector('.msg-assistant strong')?.textContent).toBe('太字');
    expect(container.querySelector('.msg-assistant code')?.textContent).toBe('code');
    cleanup();
  });
  it('Claude の返答は吹き出しにも入れ子のスクロールにもしない', () => {
    const md: TranscriptItem[] = [{ kind: 'assistant', seq: 0, text: '返答', when: '10:00' }];
    const { container } = render(<ActionRoot onAction={vi.fn()}><Transcript sessionId="s1" items={md} hasMore={false} loading={false} follow={true} live={true} remaining={0} /></ActionRoot>);
    const el = container.querySelector('.msg-assistant') as HTMLElement;
    expect(el.style.maxHeight).toBe('');
    expect(el.style.overflow).toBe('');
    expect(el.querySelector('.md')).not.toBeNull();
    cleanup();
  });
  it('長い返答は高さで切り、「全文を表示（残り N 行）」で開く', () => {
    const text = Array.from({ length: 64 }, (_, i) => `段落 ${i + 1}`).join('\n');
    // いちばん新しい返答は折りたたまないので、後ろにもう 1 つ返答を置く。
    const md: TranscriptItem[] = [{ kind: 'assistant', seq: 0, text, when: '10:00' }, { kind: 'assistant', seq: 1, text: '続き', when: '10:01' }];
    const { container, getByRole } = render(<ActionRoot onAction={vi.fn()}><Transcript sessionId="s1" items={md} hasMore={false} loading={false} follow={true} live={true} remaining={0} /></ActionRoot>);
    expect(container.querySelector('.msg-assistant .clamp[data-clamped="true"]')).not.toBeNull();
    fireEvent.click(getByRole('button', { name: '全文を表示（残り 49 行）' }));
    expect(container.querySelector('.msg-assistant .clamp[data-clamped="true"]')).toBeNull();
    expect(getByRole('button', { name: '折りたたむ' })).toBeInTheDocument();
    cleanup();
  });
  describe('いちばん新しい返答は折りたたまずに開く', () => {
    const long = Array.from({ length: 64 }, (_, i) => `段落 ${i + 1}`).join('\n');
    const two: TranscriptItem[] = [
      { kind: 'user', seq: 0, text: '一つ目', when: '10:00' },
      { kind: 'assistant', seq: 1, text: long, when: '10:01' },
      { kind: 'user', seq: 2, text: '二つ目', when: '10:02' },
      { kind: 'assistant', seq: 3, text: long, when: '10:03' },
    ];
    const clamped = (c: HTMLElement, seq: number) => c.querySelector(`[data-seq="${seq}"] .clamp[data-clamped="true"]`) !== null;
    const view = (items: TranscriptItem[], hasNewer = false, live = false) => <ActionRoot onAction={vi.fn()}><Transcript sessionId="s1" items={items} hasMore={false} loading={false} follow={true} live={live} remaining={0} hasNewer={hasNewer} /></ActionRoot>;
    it('終わったセッションでは、返答をどれも折りたたまず全文で出し、開閉のボタンも置かない', () => {
      const { container } = render(view(two));
      expect(clamped(container, 1)).toBe(false);
      expect(clamped(container, 3)).toBe(false);
      expect(container.querySelector('.msg-assistant .clamp-more')).toBeNull();
      expect(container.querySelector('[data-seq="1"] .md')?.textContent).toContain('段落 64');
      cleanup();
    });
    it('終わったセッションでも、利用者の長い指示は折りたたむ', () => {
      const { container } = render(view([{ kind: 'user', seq: 0, text: long, when: '10:00' }, ...two.slice(1)]));
      expect(clamped(container, 0)).toBe(true);
      cleanup();
    });
    it('最後の行がツールでも、最後の返答を開く', () => {
      const { container } = render(view([...two, toolItem(4, 'Bash', { command: 'ls' }, { text: 'a', isError: false })]));
      expect(clamped(container, 3)).toBe(false);
      cleanup();
    });
    it('後ろをまだ読んでいない（hasNewer）ときは、この PC の最後の返答を最新とみなさない（返答を折りたたむのは動いているセッションだけ）', () => {
      const { container } = render(view(two, true, true));
      expect(clamped(container, 3)).toBe(true);
      cleanup();
    });
    it('新しい返答が到着しても、前に開いた返答は折りたたみ直さない', () => {
      const { container, rerender } = render(view(two));
      rerender(view([...two, { kind: 'assistant', seq: 5, text: long, when: '10:05' }]));
      expect(clamped(container, 3)).toBe(false);
      expect(clamped(container, 5)).toBe(false);
      cleanup();
    });
  });
  it('利用者の本文は打ったとおりに出す', () => {
    const md: TranscriptItem[] = [{ kind: 'user', seq: 0, text: '**そのまま**', when: '10:00' }];
    const { container } = render(<ActionRoot onAction={vi.fn()}><Transcript sessionId="s1" items={md} hasMore={false} loading={false} follow={true} live={true} remaining={0} /></ActionRoot>);
    expect(container.querySelector('.msg-user')?.textContent).toBe('**そのまま**');
    cleanup();
  });
  it('貼り付けのタグを出さず、貼り付けはブロックに、本人の文はその下に描く', () => {
    const text = '\n\n<pasted_content id="bf73">\nTOB の比例配分\n</pasted_content id="bf73">\n\n対応することある？';
    const its: TranscriptItem[] = [{ kind: 'user', seq: 0, text, when: '10:00' }];
    const { container } = render(<ActionRoot onAction={vi.fn()}><Transcript sessionId="s1" items={its} hasMore={false} loading={false} follow={false} live={false} remaining={0} /></ActionRoot>);
    const msg = container.querySelector('.msg-user')!;
    expect(msg.textContent).not.toContain('pasted_content');
    expect(msg.querySelector('.paste')?.textContent).toBe('TOB の比例配分');
    expect(msg.textContent).toBe('TOB の比例配分対応することある？');
    cleanup();
  });
});
