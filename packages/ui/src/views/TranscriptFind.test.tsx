import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import type { FindState } from '../presenters/find.ts';
import type { TranscriptItem } from '../presenters/session.ts';
import { toolItem } from '../test/items.ts';
import { translator } from '@agent-hangar/shared';
import { createFindStore, FindRoot } from './findStore.tsx';
import { LanguageRoot } from './primitives/language.tsx';
import { Transcript } from './Transcript.tsx';
import { setClientUserAgent, WINDOWS_UA } from '../test/client.ts';

afterEach(cleanup);

const many = (n: number, from = 0): TranscriptItem[] => Array.from({ length: n }, (_, i) => ({ kind: i % 2 === 0 ? 'user' as const : 'assistant' as const, seq: from + i, text: `行 ${from + i}`, when: '10:00' }));

/** 欄の状態。 */
function findOf(_items: TranscriptItem[], query: string, step = 0, n = 1): FindState {
  return { query, caseSensitive: false, from: null, step, n };
}

type TranscriptProps = Parameters<typeof Transcript>[0];

/**
 * 検索の状態は View の側のストア（FindRoot）に持つ。
 * 試験ではストアを作って渡し、find を変えるときはストアを書き換える。
 */
function draw(items: TranscriptItem[], find: FindState | null, follow = false, extra: Partial<TranscriptProps> = {}) {
  const onAction = vi.fn();
  const finds = createFindStore();
  const put = (f: FindState | null) => {
    if (!f) { finds.close('s1'); return; }
    while ((finds.get('s1')?.n ?? 0) < f.n) finds.open('s1');
    finds.query('s1', f.query, f.caseSensitive, f.from);
    if (f.step !== 0) finds.step('s1', f.step);
  };
  put(find);
  const props: TranscriptProps = { sessionId: 's1', items, hasMore: false, loading: false, follow, live: false, remaining: 0, ...extra };
  const ui = (p: TranscriptProps) => <ActionRoot onAction={onAction}><FindRoot store={finds}><Transcript {...p} /></FindRoot></ActionRoot>;
  const r = render(ui(props));
  const el = r.container.querySelector('.tr') as HTMLDivElement;
  Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { value: 1_000_000, configurable: true });
  Object.defineProperty(el, 'scrollTop', { value: 0, configurable: true, writable: true });
  const redraw = (next: Partial<TranscriptProps> & { find?: FindState | null }) => {
    const { find: f, ...rest } = next;
    if (f !== undefined) act(() => put(f));
    r.rerender(ui({ ...props, ...rest }));
  };
  const seqs = () => [...r.container.querySelectorAll('.tr-row')].map((x) => Number(x.getAttribute('data-seq')));
  return { ...r, el, onAction, redraw, seqs, finds };
}

const items: TranscriptItem[] = [
  { kind: 'user', seq: 0, text: 'バリデーションを足して', when: '' },
  { kind: 'assistant', seq: 1, text: '入力の**バリデーション**を足します', when: '' },
  toolItem(2, 'Bash', { command: 'npm test' }, { text: 'バリデーション ok\nバリデーション ok', isError: false }),
  { kind: 'assistant', seq: 3, text: 'バリデーションは済みました', when: '' },
];

describe('本文の中の検索の欄（S1）', () => {
  it('Windows では、前へ次への打鍵を Shift+Enter と Enter で見せる', () => {
    setClientUserAgent(WINDOWS_UA);
    draw(items, findOf(items, 'バリデーション', 1));
    expect(screen.getByRole('button', { name: '前の一致（Shift+Enter）' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '次の一致（Enter）' })).toBeInTheDocument();
  });
  it('右上に浮く欄に、件数と前へ次へと大文字小文字と閉じるを並べる', () => {
    draw(items, findOf(items, 'バリデーション', 1));
    const box = screen.getByRole('searchbox', { name: 'トランスクリプト内を検索' });
    expect(box).toHaveValue('バリデーション');
    expect(box.closest('.tr-find')).not.toBeNull();
    expect(screen.getByText('2 / 5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '前の一致（⇧⏎）' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '次の一致（⏎）' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '大文字と小文字を区別' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '閉じる（Esc）' })).toBeInTheDocument();
  });
  it('打つと語と見ていた行を覚え、⏎ で次、⇧⏎ で前、esc で閉じる。Mediator には検索のことを送らない', () => {
    const t = draw(items, findOf(items, ''));
    const box = screen.getByRole('searchbox', { name: 'トランスクリプト内を検索' });
    fireEvent.change(box, { target: { value: 'バリ' } });
    expect(t.finds.get('s1')).toEqual({ query: 'バリ', caseSensitive: false, from: 0, step: 0, n: 1 });
    expect(screen.getByText('1 / 5')).toBeInTheDocument();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(t.finds.get('s1')?.step).toBe(1);
    expect(screen.getByText('2 / 5')).toBeInTheDocument();
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(t.finds.get('s1')?.step).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: '大文字と小文字を区別' }));
    expect(t.finds.get('s1')).toMatchObject({ query: 'バリ', caseSensitive: true });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(t.finds.get('s1')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(t.onAction.mock.calls.filter(([i]) => String(i.type).startsWith('transcript.find'))).toEqual([]);
  });
  it('画面を離れて戻っても、欄と語と今の一致が残り、欄へフォーカスする', () => {
    const t = draw(items, findOf(items, 'バリデーション', 1));
    t.unmount();
    render(<ActionRoot onAction={vi.fn()}><FindRoot store={t.finds}><Transcript sessionId="s1" items={items} hasMore={false} loading={false} follow={false} live={false} remaining={0} /></FindRoot></ActionRoot>);
    const box = screen.getByRole('searchbox', { name: 'トランスクリプト内を検索' });
    expect(box).toHaveValue('バリデーション');
    expect(box).toHaveFocus();
    expect(screen.getByText('2 / 5')).toBeInTheDocument();
  });
  it('一致が無ければ 0 件、語が空なら件数を出さない', () => {
    draw(items, findOf(items, 'ない語'));
    expect(screen.getByText('0 件')).toBeInTheDocument();
    cleanup();
    const t = draw(items, findOf(items, ''));
    expect(t.container.querySelector('.tr-find-count')?.textContent).toBe('');
  });
  it('開くたびに欄へフォーカスする', () => {
    const t = draw(items, findOf(items, 'x', 0, 1));
    const box = screen.getByRole('searchbox', { name: 'トランスクリプト内を検索' });
    expect(box).toHaveFocus();
    box.blur();
    t.redraw({ find: findOf(items, 'x', 0, 2) });
    expect(box).toHaveFocus();
  });
});

describe('一致の印', () => {
  it('描いた一致に淡い印を付け、今の一致だけ濃くする', () => {
    const t = draw(items, findOf(items, 'バリデーション', 1));
    const marks = [...t.container.querySelectorAll('mark.hit')];
    expect(marks.length).toBeGreaterThanOrEqual(3);
    const cur = t.container.querySelectorAll('mark.cur');
    expect(cur).toHaveLength(1);
    expect(cur[0]!.closest('.tr-row')?.getAttribute('data-seq')).toBe('1');
  });
  it('折りたたんだツールの中の一致は、行に数を出す', () => {
    const t = draw(items, findOf(items, 'バリデーション', 0));
    expect(t.container.querySelector('.tr-row[data-seq="2"] .hitcount')?.textContent).toBe('一致 2');
    expect(t.container.querySelector('.tr-row[data-seq="2"] .bash')).toBeNull();
  });
  it('今の一致が折りたたんだツールの中にあれば、そのツールを開いて見せる', () => {
    const t = draw(items, findOf(items, 'バリデーション', 3));
    expect(t.container.querySelector('.tr-row[data-seq="2"] .bash')).not.toBeNull();
    expect(t.container.querySelector('.tr-row[data-seq="2"] mark.cur')?.textContent).toBe('バリデーション');
  });
  it('スクロールバーの脇に、一致のある行の印を並べ、今の一致の印を分ける', () => {
    const t = draw(items, findOf(items, 'バリデーション', 3));
    const ticks = [...t.container.querySelectorAll('.tr-ticks i')];
    expect(ticks).toHaveLength(4);
    expect(ticks.filter((x) => x.getAttribute('data-cur') === 'true')).toHaveLength(1);
  });
  it('閉じると印も消える', () => {
    const t = draw(items, findOf(items, 'バリデーション'));
    t.redraw({ find: null });
    expect(t.container.querySelector('mark')).toBeNull();
    expect(t.container.querySelector('.tr-ticks')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
  });
});

describe('一致へ跳ぶ', () => {
  it('今の一致が表示範囲の外なら、その行まで送り、追うのをやめる', () => {
    const list: TranscriptItem[] = [{ kind: 'assistant', seq: 0, text: 'ここに目印', when: '' }, ...many(3000, 1)];
    const t = draw(list, null, true);
    expect(t.seqs()).not.toContain(0);
    act(() => t.redraw({ find: findOf(list, '目印') }));
    expect(t.onAction).toHaveBeenCalledWith({ type: 'transcript.follow', sessionId: 's1', follow: false });
    // 親が追うのをやめた状態を返したら、送った位置の行が出る。
    act(() => t.redraw({ find: findOf(list, '目印'), follow: false }));
    expect(t.seqs()).toContain(0);
    expect(t.container.querySelector('.tr-row[data-seq="0"] mark.cur')).not.toBeNull();
  });
});

describe('検索の結果から開いたとき（J1）', () => {
  it('跳び先の行へ送り、その行だけに語の印を付け、地を一度だけ光らせる', () => {
    const list: TranscriptItem[] = [...many(3000), { kind: 'assistant', seq: 3000, text: 'パスワードの条件は 8 文字以上', when: '' }, { kind: 'user', seq: 3001, text: 'パスワードの条件を変える', when: '' }];
    const t = draw(list, null);
    act(() => t.redraw({ jump: { seq: 3000, query: 'パスワードの条件', n: 1 } }));
    const row = t.container.querySelector('.tr-row[data-seq="3000"]')!;
    expect(row).not.toBeNull();
    expect(row.classList.contains('tr-flash')).toBe(true);
    expect(row.querySelector('mark.hit')?.textContent).toBe('パスワードの条件');
    expect(t.container.querySelector('.tr-row[data-seq="3001"] mark')).toBeNull();
    // 消し終えたら外す。外さないと、表示範囲の外から戻るたびに光り直す。
    fireEvent.animationEnd(row);
    expect(row.classList.contains('tr-flash')).toBe(false);
  });
  it('抜粋の seq が描く行に無ければ、その後ろの最初の行へ跳ぶ', () => {
    const list: TranscriptItem[] = [{ kind: 'user', seq: 0, text: 'a', when: '' }, { kind: 'assistant', seq: 5, text: 'b', when: '' }];
    const t = draw(list, null);
    act(() => t.redraw({ jump: { seq: 3, query: 'b', n: 1 } }));
    expect(t.container.querySelector('.tr-row[data-seq="5"]')?.classList.contains('tr-flash')).toBe(true);
  });
  it('真ん中のページから開いたときは、下に「新しい行を読み込む」を置く', () => {
    const t = draw(many(3), null);
    act(() => t.redraw({ hasNewer: true }));
    fireEvent.click(screen.getByRole('button', { name: '新しい行を読み込む' }));
    expect(t.onAction).toHaveBeenCalledWith({ type: 'transcript.loadNewer', sessionId: 's1' });
  });
});

describe('まとめたツールの中の一致（T1）', () => {
  const grouped: TranscriptItem[] = [
    { kind: 'user', seq: 0, text: '色を調べて', when: '' },
    toolItem(1, 'Bash', { command: 'ls', description: '一覧' }, { text: 'a', isError: false }),
    toolItem(2, 'Bash', { command: 'grep band', description: '探す' }, { text: 'turn-band はバー', isError: false }),
    toolItem(3, 'Bash', { command: 'cat x', description: '読む' }, { text: 'b', isError: false }),
    { kind: 'assistant', seq: 4, text: 'おわり', when: '' },
  ];
  it('今の一致がまとめの中の呼び出しにあれば、まとめもその呼び出しも開き、その呼び出しの印を濃くする', () => {
    const t = draw(grouped, findOf(grouped, 'turn-band'), false, { groupTools: true });
    const row = t.container.querySelector('.tr-row[data-seq="1"]')!;
    expect(row.querySelector('.tg-list')).not.toBeNull();
    const item = row.querySelector('[data-item="2"]')!;
    expect(item.querySelector('.bash')).not.toBeNull();
    expect(item.querySelector('mark.cur')?.textContent).toBe('turn-band');
    expect(row.querySelector('[data-item="1"] .bash')).toBeNull();
  });
  it('今の一致が外にあれば、まとめは折りたたんだまま、中の一致の数を添える', () => {
    const list: TranscriptItem[] = [...grouped, { kind: 'user', seq: 5, text: 'バーの色', when: '' }];
    const t = draw(list, { query: 'バー', caseSensitive: false, from: 5, step: 0, n: 1 }, false, { groupTools: true });
    expect(t.container.querySelector('.tr-row[data-seq="1"] .tg-list')).toBeNull();
    expect(t.container.querySelector('.tr-row[data-seq="1"] .hitcount')?.textContent).toBe('一致 1');
  });
  it('検索の結果からまとめの中の呼び出しへ跳ぶと、まとめを開いて、その行を光らせる', () => {
    const t = draw(grouped, null, false, { groupTools: true });
    act(() => t.redraw({ jump: { seq: 3, query: 'cat', n: 1 } }));
    const row = t.container.querySelector('.tr-row[data-seq="1"]')!;
    expect(row.classList.contains('tr-flash')).toBe(true);
    expect(row.querySelector('.tg-list')).not.toBeNull();
    expect(row.querySelector('[data-item="3"] mark.hit')?.textContent).toBe('cat');
  });
});

describe('本文の中の検索の欄（英語）', () => {
  it('欄の名前、ボタン、件数が英語で出る', () => {
    const finds = createFindStore();
    finds.open('s1');
    finds.query('s1', 'nothing', false, null);
    render(<ActionRoot onAction={vi.fn()}><LanguageRoot language="en"><FindRoot store={finds}><Transcript sessionId="s1" items={many(2)} hasMore hasNewer loading={false} follow={false} live remaining={3} /></FindRoot></LanguageRoot></ActionRoot>);
    expect(screen.getByRole('searchbox', { name: 'Find in transcript' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Match case' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous match (⇧⏎)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next match (⏎)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close (esc)' })).toBeInTheDocument();
    expect(screen.getByText('0 matches')).toBeInTheDocument();
    expect(screen.getByText('Load older lines (3 left)')).toBeInTheDocument();
    expect(screen.getByText('Load newer lines')).toBeInTheDocument();
    expect(translator('en')('transcript.more.unseen', { n: 1 })).toBe('1 new line');
    expect(translator('en')('transcript.more.unseen', { n: 2 })).toBe('2 new lines');
  });
});
