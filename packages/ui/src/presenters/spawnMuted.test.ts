import { describe, expect, it } from 'vitest';
import type { SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { initialStore, type Store } from '../store/store.ts';
import { presentSessionList } from './sessions.ts';
import { spawnFoldKey, spawnMutedKey } from './spawnTree.ts';
import { sessionDto } from '../test/sessionDto.ts';

const NOW = Date.parse('2026-10-07T12:00:00Z');
const session = (id: string, over: Partial<SessionDto> = {}): SessionDto => (sessionDto({ id, providerSessionId: 'u' + id, name: 'name-' + id, cwd: '/w', firstPrompt: 'first', startedAt: NOW - 7_200_000, lastActivityAt: NOW - 180_000, hasTranscript: true, stats: { turns: 2, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: null }, ...over }));
const storeOf = (list: SessionDto[]): Store => {
  const s = initialStore();
  s.bootstrapped = true;
  s.sessions = Object.fromEntries(list.map((x) => [x.id, x]));
  return s;
};
const rowsOf = (store: Store, folded: string[] = []) => presentSessionList({ ...initialState(), sidebarFolded: folded }, store, NOW).rows;
const muted = { mutedAt: NOW - 1000 };

describe('ミュートの子のまとめ（一覧）', () => {
  it('ミュートの子は親の行の数と丸にまとまり、既定では子の行を並べない', () => {
    const store = storeOf([session('p', { lastActivityAt: NOW - 10 }), session('a', { spawnedBy: 'p', live: 'busy', ...muted }), session('b', { spawnedBy: 'p', live: null, ...muted })]);
    const rows = rowsOf(store);
    expect(rows.map((r) => r.id)).toEqual(['p']);
    expect(rows[0]!.nest!.muted).toMatchObject({ open: false, count: 2 });
    expect(rows[0]!.nest!.muted!.dots.map((d) => d.live)).toEqual(['busy', null]);
    expect(rows[0]!.nest!.toggle).toBeNull();
  });
  it('開いたときだけ、ミュートの子の行が親の下に並ぶ', () => {
    const store = storeOf([session('p', { lastActivityAt: NOW - 10 }), session('a', { spawnedBy: 'p', ...muted })]);
    const rows = rowsOf(store, [spawnMutedKey('p')]);
    expect(rows.map((r) => [r.id, r.nest?.depth ?? 0])).toEqual([['p', 0], ['a', 1]]);
    expect(rows[0]!.nest!.muted).toMatchObject({ open: true, count: 1 });
  });
  it('ミュートでない子は今までどおり。ミュートの子とは別の鍵で開閉する', () => {
    const store = storeOf([session('p', { lastActivityAt: NOW - 10 }), session('c', { spawnedBy: 'p', lastActivityAt: NOW - 20 }), session('m', { spawnedBy: 'p', lastActivityAt: NOW - 30, ...muted })]);
    const rows = rowsOf(store);
    expect(rows.map((r) => [r.id, r.nest?.depth ?? 0])).toEqual([['p', 0], ['c', 1]]);
    expect(rows[0]!.nest!.toggle).toMatchObject({ open: true });
    expect(rows[0]!.nest!.muted).toMatchObject({ open: false, count: 1 });
    expect(rowsOf(store, [spawnFoldKey('p')]).map((r) => r.id)).toEqual(['p']);
    expect(rowsOf(store, [spawnMutedKey('p')]).map((r) => r.id)).toEqual(['p', 'c', 'm']);
  });
  it('親の分からないミュートの会話は普通の行のまま残る', () => {
    const store = storeOf([session('o', { spawnedBy: 'gone', ...muted }), session('q', muted)]);
    const rows = rowsOf(store);
    expect(rows.map((r) => r.id).sort()).toEqual(['o', 'q']);
    expect(rows.every((r) => !r.nest?.muted)).toBe(true);
    expect(rows.every((r) => r.muted)).toBe(true);
  });
  it('ミュートの子の子は、親を開いたときに通常の入れ子で並ぶ', () => {
    const store = storeOf([session('p', { lastActivityAt: NOW - 10 }), session('a', { spawnedBy: 'p', lastActivityAt: NOW - 20, ...muted }), session('g', { spawnedBy: 'a', lastActivityAt: NOW - 30 })]);
    expect(rowsOf(store, [spawnMutedKey('p')]).map((r) => [r.id, r.nest?.depth ?? 0])).toEqual([['p', 0], ['a', 1], ['g', 2]]);
    expect(rowsOf(store).map((r) => r.id)).toEqual(['p']);
  });
});
