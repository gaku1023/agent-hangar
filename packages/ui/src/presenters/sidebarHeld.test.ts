import { describe, expect, it } from 'vitest';
import type { HeldAskDto, SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { initialStore, type Store } from '../store/store.ts';
import { presentShell } from './shell.ts';
import { presentSessionRow } from './row.ts';
import { sessionDto } from '../test/sessionDto.ts';

// 仮に進んだ質問（held）を持つ会話は、サイドバーの行を紫で塗る。畳んだ起動元は、子が持つときに半分の濃さで塗る。

const NOW = new Date(2026, 11, 2, 12, 0, 0).getTime();
const session = (id: string, over: Partial<SessionDto> = {}): SessionDto => sessionDto({ id, providerSessionId: 'u' + id, projectId: 'p1', name: 'n-' + id, startedAt: NOW - 7_200_000 + id.length, hasTranscript: true, ...over });
const held = (sessionId: string, id = 'h-' + sessionId): HeldAskDto => ({ id, sessionId, deviceId: 'd1', questions: [], context: null, by: 'away', at: NOW - 60_000 });
const storeOf = (list: SessionDto[], asks: HeldAskDto[]): Store => {
  const s = initialStore();
  s.bootstrapped = true;
  s.sessions = Object.fromEntries(list.map((x) => [x.id, x]));
  s.heldAsks = asks;
  return s;
};

describe('サイドバーの仮に進んだ会話', () => {
  it('held を持つ会話の行だけが held: self を持つ', () => {
    const store = storeOf([session('a', { live: 'busy' }), session('b', { live: 'idle' })], [held('a')]);
    const rows = presentShell({ ...initialState(), sidebarOrder: ['a', 'b'] }, store, NOW).live.rows;
    expect(rows.find((r) => r.id === 'a')!.held).toBe('self');
    expect(rows.find((r) => r.id === 'b')!.held).toBeUndefined();
  });
  it('見た質問だけの会話と、開いている会話は持たない', () => {
    const store = storeOf([session('a', { live: 'busy' }), session('b', { live: 'idle' })], [held('a'), held('b')]);
    const rows = presentShell({ ...initialState(), sidebarOrder: ['a', 'b'], heldSeen: ['h-a'], screen: { name: 'session', id: 'b' } as never }, store, NOW).live.rows;
    expect(rows.find((r) => r.id === 'a')!.held).toBeUndefined();
    expect(rows.find((r) => r.id === 'b')!.held).toBeUndefined();
  });
  it('held が消えたら印も消える', () => {
    const store = storeOf([session('a', { live: 'busy' })], []);
    expect(presentShell(initialState(), store, NOW).live.rows[0]!.held).toBeUndefined();
  });
  it('畳んだ起動元は、子孫が held を持つと held: kid。開いているときは持たない', () => {
    const parent = session('p', { live: 'idle' });
    const kid = session('k', { live: 'busy', spawnedBy: 'p' } as Partial<SessionDto>);
    const store = storeOf([parent, kid], [held('k')]);
    const folded = presentShell({ ...initialState(), sidebarOrder: ['p', 'k'], sidebarFolded: ['spawn:p'] }, store, NOW).live.rows;
    const fp = folded.find((r) => r.id === 'p')!;
    expect(fp.nest?.open).toBe(false);
    expect(fp.held).toBe('kid');
    const open = presentShell({ ...initialState(), sidebarOrder: ['p', 'k'] }, store, NOW).live.rows;
    expect(open.find((r) => r.id === 'p')!.held).toBeUndefined();
    expect(open.find((r) => r.id === 'k')!.held).toBe('self');
  });
});

describe('一覧の仮に進んだ会話', () => {
  it('held を持つ会話の行は held: true、持たない行は持たない', () => {
    const a = session('a'); const b = session('b');
    const store = storeOf([a, b], [held('a')]);
    expect(presentSessionRow(a, store, NOW).held).toBe(true);
    expect(presentSessionRow(b, store, NOW).held).toBeUndefined();
  });
  it('見ていない会話の集合を渡すと、それに従う', () => {
    const a = session('a');
    const store = storeOf([a], [held('a')]);
    expect(presentSessionRow(a, store, NOW, undefined, new Set()).held).toBeUndefined();
    expect(presentSessionRow(a, store, NOW, undefined, new Set(['a'])).held).toBe(true);
  });
});
