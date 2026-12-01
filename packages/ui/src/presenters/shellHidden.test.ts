import { describe, expect, it } from 'vitest';
import type { SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { presentSessionMenu, sessionMenuEntries } from './sessionMenu.ts';
import { presentShell } from './shell.ts';
import { translatorOf } from './i18n.ts';
import { hiddenOpenAction, HIDDEN_OPEN_KEY } from './sidebarHidden.ts';
import { initialStore, type Store } from '../store/store.ts';

const NOW = 1_800_000_000_000;
const session = (id: string, over: Partial<SessionDto> = {}): SessionDto => ({ id, provider: 'claude-code', projectId: null, name: `name-${id}`, cwd: '/w', live: 'busy', startedAt: NOW - 1000, lastActivityAt: NOW, unread: null, state: null, ...over }) as SessionDto;
const storeWith = (list: SessionDto[]): Store => ({ ...initialStore(), bootstrapped: true, sessions: Object.fromEntries(list.map((s) => [s.id, s])) });
type St = ReturnType<typeof initialState>;
const liveOf = (store: Store, over: Partial<St> = {}, screen: St['screen'] = { name: 'projects' }) => presentShell({ ...initialState(), screen, ...over }, store, NOW).live;

describe('サイドバーの非表示の欄（presentShell）', () => {
  it('非表示の会話を主の一覧から外し、count と ids にも入れず、欄へ移す', () => {
    const live = liveOf(storeWith([session('a'), session('b', { hiddenAt: 10 })]), { sidebarFolded: [HIDDEN_OPEN_KEY] });
    expect(live.rows.map((r) => r.id)).toEqual(['a']);
    expect(live.ids).toEqual(['a']);
    expect(live.count).toBe(1);
    expect(live.hidden).toMatchObject({ count: 1, open: true });
    expect(live.hidden!.rows.map((r) => r.id)).toEqual(['b']);
  });
  it('非表示が無ければ件数 0 で行も無い', () => {
    expect(liveOf(storeWith([session('a')])).hidden).toMatchObject({ count: 0, rows: [] });
  });
  it('既定は畳む。入力待ちと今開いている会話の行だけを欄に残す', () => {
    const store = storeWith([session('a', { hiddenAt: 1 }), session('w', { hiddenAt: 2, live: 'waiting' }), session('c', { hiddenAt: 3 })]);
    const closed = liveOf(store, {}, { name: 'session', id: 'c' } as never);
    expect(closed.hidden).toMatchObject({ count: 3, open: false });
    expect(closed.hidden!.rows.map((r) => r.id)).toEqual(['w', 'c']);
    const opened = liveOf(store, { sidebarFolded: [HIDDEN_OPEN_KEY] });
    expect(opened.hidden!.rows.map((r) => r.id)).toEqual(['a', 'w', 'c']);
  });
  it('欄の並びは hiddenAt の古い順（平らな列）', () => {
    const live = liveOf(storeWith([session('a', { hiddenAt: 30, projectId: 'p1' }), session('b', { hiddenAt: 10, projectId: 'p2' }), session('c', { hiddenAt: 20 })]), { sidebarFolded: [HIDDEN_OPEN_KEY] });
    expect(live.hidden!.rows.map((r) => r.id)).toEqual(['b', 'c', 'a']);
  });
  it('親を非表示にすると子孫も欄に入り、入れ子になる。子の側に印は要らない', () => {
    const live = liveOf(storeWith([session('p', { hiddenAt: 5 }), session('k', { spawnedBy: 'p' }), session('g', { spawnedBy: 'k' }), session('z')]), { sidebarFolded: [HIDDEN_OPEN_KEY] });
    expect(live.rows.map((r) => r.id)).toEqual(['z']);
    expect(live.hidden!.rows.map((r) => [r.id, r.depth ?? 0])).toEqual([['p', 0], ['k', 1], ['g', 2]]);
    expect(live.hidden!.count).toBe(3);
  });
  it('子だけ非表示なら、親の折りたたみの点から子を除く', () => {
    const live = liveOf(storeWith([session('p'), session('k', { spawnedBy: 'p', hiddenAt: 5 }), session('k2', { spawnedBy: 'p' })]), { sidebarFolded: [HIDDEN_OPEN_KEY] });
    const p = live.rows.find((r) => r.id === 'p')!;
    expect(live.rows.map((r) => r.id)).toEqual(['p', 'k2']);
    expect(p.nest!.dots).toHaveLength(1);
    expect(live.hidden!.rows.map((r) => [r.id, r.depth ?? 0])).toEqual([['k', 0]]);
  });
  it('非表示の親は、子が動いていても主の一覧へ薄い行で戻らない', () => {
    const live = liveOf(storeWith([session('p', { hiddenAt: 5, live: null, state: { status: 'paused' } as never }), session('k', { spawnedBy: 'p' })]), { sidebarFolded: [HIDDEN_OPEN_KEY] });
    expect(live.rows).toEqual([]);
    expect(live.hidden!.rows.map((r) => [r.id, r.depth ?? 0, r.dim ?? false])).toEqual([['p', 0, true], ['k', 1, false]]);
  });
  it('ピン留めと両方の印が立ったときは、新しい方が勝つ', () => {
    const pinWins = liveOf(storeWith([session('a', { pinnedAt: 20, hiddenAt: 10 })]));
    expect(pinWins.pins.map((r) => r.id)).toEqual(['a']);
    expect(pinWins.hidden!.count).toBe(0);
    const hideWins = liveOf(storeWith([session('a', { pinnedAt: 10, hiddenAt: 20 })]));
    expect(hideWins.pins).toEqual([]);
    expect(hideWins.hidden!.count).toBe(1);
  });
  it('非表示の会話の席は覚えた並びに残り、解除すると元の席へ戻る', () => {
    const hid = liveOf(storeWith([session('a'), session('b', { hiddenAt: 9 }), session('c')]), { sidebarOrder: ['a', 'b', 'c'] });
    expect(hid.rows.map((r) => r.id)).toEqual(['a', 'c']);
    expect(hid.groups[0]!.seats).toEqual(['a', 'b', 'c']);
  });
  it('開閉の操作は鍵を逆に持つ（既定が畳むため、開いたときだけ鍵が残る）', () => {
    expect(hiddenOpenAction(true)).toEqual({ type: 'sidebar.fold', key: HIDDEN_OPEN_KEY, open: false });
    expect(hiddenOpenAction(false)).toEqual({ type: 'sidebar.fold', key: HIDDEN_OPEN_KEY, open: true });
  });
});

describe('メニューの非表示の項目', () => {
  const t = translatorOf(initialStore());
  const entries = (s: SessionDto) => sessionMenuEntries(t, presentSessionMenu(storeWith([s]), s, t));
  it('ピン留めの隣に「サイドバーで非表示にする」を出す', () => {
    const list = entries(session('s'));
    const at = list.findIndex((e) => e.key === 'pin');
    expect(list[at + 1]).toMatchObject({ key: 'hide', label: 'サイドバーで非表示にする', send: { type: 'session.hide', id: 's', hidden: true } });
  });
  it('非表示中は解除の項目になる', () => {
    expect(entries(session('s', { hiddenAt: 3 })).find((e) => e.key === 'hide')).toMatchObject({ label: 'サイドバーの非表示を解除する', send: { type: 'session.hide', id: 's', hidden: false } });
  });
  it('非表示の親の子では、親の印を外す解除の項目になる', () => {
    const p = session('p', { hiddenAt: 3 });
    const k = session('k', { spawnedBy: 'p' });
    const list = sessionMenuEntries(t, presentSessionMenu(storeWith([p, k]), k, t));
    expect(list.find((e) => e.key === 'hide')).toMatchObject({ label: 'サイドバーの非表示を解除する', send: { type: 'session.hide', id: 'p', hidden: false } });
  });
  it('両方の印が立っていれば、新しい方の項目だけが効く', () => {
    const pin = entries(session('s', { pinnedAt: 9, hiddenAt: 3 }));
    expect(pin.find((e) => e.key === 'pin')).toMatchObject({ label: 'ピン留めを解除する' });
    expect(pin.find((e) => e.key === 'hide')).toMatchObject({ label: 'サイドバーで非表示にする' });
  });
});
