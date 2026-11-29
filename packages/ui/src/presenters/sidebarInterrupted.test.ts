import { describe, expect, it } from 'vitest';
import type { SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { initialStore, type Store } from '../store/store.ts';
import { presentShell } from './shell.ts';
import { sessionDto } from '../test/sessionDto.ts';

// 中断した会話（PC の再起動や tmux の停止で落ちたもの）を、サイドバーに元の席のまま残す。

const NOW = Date.parse('2026-11-30T12:00:00Z');
const cut = { at: NOW - 600_000, cause: 'restart' as const, was: 'busy' as const };
const session = (id: string, over: Partial<SessionDto> = {}): SessionDto => sessionDto({ id, providerSessionId: 'u' + id, projectId: 'p1', name: 'n-' + id, startedAt: NOW - 7_200_000 + Number(id.length), hasTranscript: true, ...over });
const storeOf = (list: SessionDto[]): Store => {
  const s = initialStore();
  s.bootstrapped = true;
  s.sessions = Object.fromEntries(list.map((x) => [x.id, x]));
  return s;
};
const live = (store: Store, order: string[] = []) => presentShell({ ...initialState(), sidebarOrder: order }, store, NOW).live;

describe('サイドバーの中断した会話', () => {
  it('元の席のまま残り、止まった点（live が null）と中断の語を持つ', () => {
    const store = storeOf([session('a', { live: 'busy' }), session('b', { interrupted: cut }), session('c', { live: 'idle' })]);
    const l = live(store, ['a', 'b', 'c']);
    expect(l.groups[0]!.rows.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    const b = l.rows.find((r) => r.id === 'b')!;
    expect(b.live).toBeNull();
    expect(b.interrupted?.label).toBe('中断');
    expect(l.rows.find((r) => r.id === 'a')!.interrupted).toBeUndefined();
  });
  it('席の記録が無いときは、そのグループの末尾に置く。数には入れない', () => {
    const store = storeOf([session('x', { projectId: 'p2', live: 'busy' }), session('b', { interrupted: cut }), session('a', { live: 'busy' })]);
    const l = live(store, ['a', 'x']);
    expect(l.groups.map((g) => [g.key, g.rows.map((r) => r.id)])).toEqual([['p1', ['a', 'b']], ['p2', ['x']]]);
    expect(l.count).toBe(2);
  });
  it('状態を付けた会話、再開して実行中の会話、プロジェクトの外の別の run が無い会話の扱い', () => {
    const store = storeOf([
      session('done', { interrupted: cut, state: { status: 'done' } as never }),
      session('paused', { interrupted: cut, state: { status: 'paused' } as never }),
      session('back', { interrupted: cut, live: 'busy' }),
      session('plain'),
    ]);
    expect(live(store, ['done', 'paused', 'back', 'plain']).rows.map((r) => r.id)).toEqual(['back']);
    expect(live(store).rows.find((r) => r.id === 'back')!.interrupted).toBeUndefined();
  });
});
