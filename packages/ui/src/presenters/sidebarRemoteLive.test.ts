import { describe, expect, it } from 'vitest';
import type { SessionDto, SessionLockDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { aliveAnywhere, initialStore, runningSessionIds, waitingSessionIds, type Store } from '../store/store.ts';
import { presentHome } from './home.ts';
import { liveCountsOf } from './projects.ts';
import { presentSessionList } from './sessions.ts';
import { presentShell } from './shell.ts';
import { sessionDto } from '../test/sessionDto.ts';

// ほかの PC で動いている会話（lock を持つもの）を、この PC の実行中と同じに数え、PC のラベルつきで出す。

const NOW = Date.parse('2026-10-07T12:00:00Z');
const session = (id: string, over: Partial<SessionDto> = {}): SessionDto => (sessionDto({ id, providerSessionId: 'u' + id, projectId: 'alpha', name: 'name-' + id, cwd: '/w', firstPrompt: 'first', startedAt: NOW - 7_200_000, lastActivityAt: NOW - 180_000, hasTranscript: true, stats: { turns: 2, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: null }, ...over }));
const lock = (over: Partial<SessionLockDto> = {}): SessionLockDto => ({ deviceId: 'd2', deviceName: 'Office', runId: 'r9', heartbeatAt: NOW - 1000, stale: false, ...over });
const storeOf = (list: SessionDto[]): Store => {
  const s = initialStore();
  s.bootstrapped = true;
  s.sessions = Object.fromEntries(list.map((x) => [x.id, x]));
  return s;
};
const rowsOf = (store: Store) => presentShell(initialState(), store, NOW).live.groups.flatMap((g) => g.rows);

describe('aliveAnywhere', () => {
  it('この PC の生きた run と、ほかの PC のロックのある会話を数える。runningSessionIds は変えない', () => {
    const store = storeOf([session('a'), session('b', { lock: lock() }), session('c')]);
    store.runs = { r1: { id: 'r1', sessionId: 'a', endedAt: null } as never, r2: { id: 'r2', sessionId: 'c', endedAt: 5 } as never };
    expect([...aliveAnywhere(store)].sort()).toEqual(['a', 'b']);
    expect([...runningSessionIds(store)]).toEqual(['a']);
  });
});

describe('サイドバーの実行中に、ほかの PC の会話が混ざる', () => {
  it('同じプロジェクトの群に、始めた順で混ざり、PC のラベルと灰の点（idle）を持つ', () => {
    const store = storeOf([session('a', { live: 'busy', startedAt: 1 }), session('b', { lock: lock(), startedAt: 2 }), session('c', { live: 'busy', startedAt: 3 })]);
    const live = presentShell(initialState(), store, NOW).live;
    expect(live.groups).toHaveLength(1);
    expect(live.groups[0]!.rows.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(live.count).toBe(3);
    const b = live.rows.find((r) => r.id === 'b')!;
    expect(b.peer).toEqual({ name: 'Office', ended: false });
    expect(b.live).toBe('idle');
    expect(b.waited).toBeNull();
    expect(b.stale).toBeUndefined();
    expect(live.rows.find((r) => r.id === 'a')!.peer).toBeUndefined();
  });
  it('黙った PC の行は残り、stale と ended の印を持つ。title は既存の文言', () => {
    const b = rowsOf(storeOf([session('b', { lock: lock({ stale: true }) })]))[0]!;
    expect(b.peer).toEqual({ name: 'Office', ended: true });
    expect(b.stale).toBe(true);
    expect(b.lockTitle).toBe('Office から応答がありません');
    expect(rowsOf(storeOf([session('b', { lock: lock() })]))[0]!.lockTitle).toBe('Office で実行中');
  });
  it('ロックが消えれば行も消える', () => {
    expect(rowsOf(storeOf([session('b', { lock: null })]))).toEqual([]);
  });
  it('この PC の run が生きていれば、ラベルは付けない', () => {
    const store = storeOf([session('b', { lock: lock(), live: 'busy' })]);
    store.runs = { r1: { id: 'r1', sessionId: 'b', endedAt: null } as never };
    const b = rowsOf(store)[0]!;
    expect(b.peer).toBeUndefined();
    expect(b.live).toBe('busy');
  });
  it('ロックを持つ別の PC の子は、親の下に 1 回だけ出る', () => {
    const store = storeOf([session('p', { live: 'busy', startedAt: 1 }), session('c', { lock: lock(), spawnedBy: 'p', startedAt: 2, spawnPeer: { parent: null, child: 'Mac', closed: false } })]);
    const rows = presentShell(initialState(), store, NOW).live.groups[0]!.rows;
    expect(rows.map((r) => [r.id, r.depth ?? 0])).toEqual([['p', 0], ['c', 1]]);
    expect(rows[1]!.peer).toEqual({ name: 'Office', ended: false });
  });
});

describe('設定 sidebarOtherPcs', () => {
  const withSetting = (v: boolean | undefined) => {
    const store = storeOf([session('a', { live: 'busy', startedAt: 1 }), session('b', { lock: lock(), startedAt: 2 }), session('p', { live: 'busy', startedAt: 3 }), session('c', { live: null, spawnedBy: 'p', startedAt: 4, spawnPeer: { parent: null, child: 'Mac', closed: false } })]);
    return v === undefined ? store : { ...store, settings: { sidebarOtherPcs: v } as never };
  };
  it('切なら、ロックで足した行は出さない。親の下の別の PC の子は出す', () => {
    expect(rowsOf(withSetting(false)).map((r) => r.id)).toEqual(['a', 'p', 'c']);
  });
  it('入りでも、未設定でも、出る', () => {
    expect(rowsOf(withSetting(true)).map((r) => r.id)).toEqual(['a', 'b', 'p', 'c']);
    expect(rowsOf(withSetting(undefined)).map((r) => r.id)).toEqual(['a', 'b', 'p', 'c']);
  });
  it('切でも、Home とプロジェクトの数には数える', () => {
    const store = withSetting(false);
    expect(liveCountsOf(store, 'alpha').running).toBeGreaterThanOrEqual(1);
    expect(presentHome(initialState(), store, NOW).running.map((c) => c.id)).toContain('b');
  });
});

describe('数をそろえる', () => {
  it('プロジェクトの実行中と、一覧の live の絞り込みと、Home の実行中に数える', () => {
    const store = storeOf([session('b', { lock: lock() }), session('x')]);
    expect(liveCountsOf(store, 'alpha')).toEqual({ running: 1, waiting: 0 });
    const state = initialState();
    const list = presentSessionList({ ...state, search: { ...state.search, filter: { live: 'running' } } }, store, NOW);
    expect(list.rows.map((r) => r.id)).toEqual(['b']);
    const home = presentHome(state, store, NOW);
    expect(home.running.map((c) => c.id)).toEqual(['b']);
    expect(home.running[0]!.idleFor).toBeNull();
    expect(home.running[0]!.note).toBeNull();
  });
});

describe('ほかの PC の会話に Done を付けた（parked）', () => {
  it('向こうが止まるのを待たずに、サイドバー、Home、プロジェクト、一覧の実行中から外す', () => {
    const store = storeOf([session('b', { lock: lock(), parked: true, state: { status: 'done', note: null, returnOn: null, returnTime: null, setBy: 'user', setAt: NOW - 1000, candidate: null } as never }), session('a', { live: 'busy' })]);
    expect(rowsOf(store).map((r) => r.id)).toEqual(['a']);
    expect(liveCountsOf(store, 'alpha')).toEqual({ running: 1, waiting: 0 });
    expect(presentHome(initialState(), store, NOW).running.map((c) => c.id)).toEqual(['a']);
    const state = initialState();
    const list = presentSessionList({ ...state, search: { ...state.search, filter: { live: 'running' } } }, store, NOW);
    expect(list.rows.map((r) => r.id)).toEqual(['a']);
  });
});

describe('ほかの PC の本当の状態（lock.live）', () => {
  const waitingLock = (over: Partial<SessionLockDto> = {}) => lock({ live: 'waiting', liveAt: NOW - 5 * 60_000, reason: null, ...over });

  it('作業中は busy の点、休みは idle、未知（null）は今までの灰', () => {
    expect(rowsOf(storeOf([session('b', { lock: lock({ live: 'busy', liveAt: NOW - 1000 }) })]))[0]!.live).toBe('busy');
    expect(rowsOf(storeOf([session('b', { lock: lock({ live: 'idle', liveAt: NOW - 1000 }) })]))[0]!.live).toBe('idle');
    const unknown = rowsOf(storeOf([session('b', { lock: lock({ live: null, liveAt: null }) })]))[0]!;
    expect(unknown.live).toBe('idle');
    expect(unknown.waited).toBeNull();
  });

  it('裏だけ動いている（lock.aside）は、この PC の行と同じく薄い点（aside）にする。黙った PC と busy 以外には付けない', () => {
    const shell = { shell: true, agents: 0 };
    expect(rowsOf(storeOf([session('b', { lock: lock({ live: 'busy', liveAt: NOW - 1000, aside: shell }) })]))[0]!).toMatchObject({ live: 'busy', aside: true });
    expect(rowsOf(storeOf([session('b', { lock: lock({ live: 'busy', liveAt: NOW - 1000 }) })]))[0]!.aside).toBe(false);
    expect(rowsOf(storeOf([session('b', { lock: lock({ live: 'idle', liveAt: NOW - 1000, aside: shell }) })]))[0]!.aside).toBe(false);
    expect(rowsOf(storeOf([session('b', { lock: lock({ live: 'busy', liveAt: NOW - 1000, aside: shell, stale: true }) })]))[0]!.aside).toBe(false);
  });

  it('ホームの実行中のラベルも、ほかの PC の裏だけの会話を aside にして、裏の語を添える', () => {
    const store = storeOf([session('b', { lock: lock({ live: 'busy', liveAt: NOW - 1000, aside: { shell: true, agents: 0 } }) })]);
    const card = presentHome(initialState(), store, NOW).running.find((c) => c.id === 'b')!;
    expect(card).toMatchObject({ live: 'busy', aside: true });
    expect(card.note).toContain('シェル');
  });

  it('入力待ちは waiting の点と「待ち N 分」を live_at から出す。この PC の行と同じ文言', () => {
    const b = rowsOf(storeOf([session('b', { lock: waitingLock() })]))[0]!;
    expect(b.live).toBe('waiting');
    expect(b.reason).toBeNull();
    expect(b.waited).toBe(rowsOf(storeOf([session('x', { live: 'waiting', lastActivityAt: NOW - 5 * 60_000 })]))[0]!.waited);
    expect(b.waited).not.toBeNull();
    expect(b.peer).toEqual({ name: 'Office', ended: false });
  });

  it('狭い行で語を外せるよう、待った時間だけを waitedTime に分けて持つ。時間の無い語（リセット済み）は持たない', () => {
    const b = rowsOf(storeOf([session('b', { lock: waitingLock() })]))[0]!;
    expect(b.waitedTime).toBeTruthy();
    expect(b.waited).toContain(b.waitedTime!);
    expect(b.waited).not.toBe(b.waitedTime);
    const here = rowsOf(storeOf([session('x', { live: 'waiting', waitingFor: 'permission', lastActivityAt: NOW - 5 * 60_000 })]))[0]!;
    expect(here.waited).toContain(here.waitedTime!);
    const rst = rowsOf(storeOf([session('b', { lock: lock({ live: 'idle', liveAt: NOW - 1000, reason: 'reset' }) })]))[0]!;
    expect(rst.waitedTime).toBeUndefined();
  });

  it('許可待ちは permission の印と、この PC の許可待ちと同じ文言', () => {
    const b = rowsOf(storeOf([session('b', { lock: waitingLock({ reason: 'permission' }) })]))[0]!;
    expect(b.live).toBe('waiting');
    expect(b.reason).toBe('permission');
    expect(b.waited).toBe(rowsOf(storeOf([session('x', { live: 'waiting', waitingFor: 'permission', lastActivityAt: NOW - 5 * 60_000 })]))[0]!.waited);
  });

  it('使用制限は idle の点に limit の印。リセット済みは waiting に数え、reset の語を出す', () => {
    const lim = rowsOf(storeOf([session('b', { lock: lock({ live: 'idle', liveAt: NOW - 1000, reason: 'limit' }) })]))[0]!;
    expect([lim.live, lim.reason, lim.waited]).toEqual(['idle', 'limit', null]);
    const rst = rowsOf(storeOf([session('b', { lock: lock({ live: 'idle', liveAt: NOW - 1000, reason: 'reset' }) })]))[0]!;
    expect([rst.live, rst.reason]).toEqual(['waiting', 'reset']);
    expect(rst.waited).not.toBeNull();
  });

  it('黙った PC（stale）は状態にかかわらず今の輪のまま。待ちの時間も印も出さない', () => {
    const b = rowsOf(storeOf([session('b', { lock: waitingLock({ stale: true, reason: 'permission' }) })]))[0]!;
    expect([b.live, b.reason, b.waited, b.stale]).toEqual(['idle', null, null, true]);
  });

  it('Home の要対応と、プロジェクトと一覧の入力待ちに数える。OS の通知とバッジの元（waitingSessionIds）は変えない', () => {
    const store = storeOf([session('b', { lock: waitingLock({ reason: 'permission' }) }), session('c', { lock: lock({ live: 'busy', liveAt: NOW }) })]);
    const home = presentHome(initialState(), store, NOW);
    expect(home.attention.map((c) => [c.id, c.reason])).toEqual([['b', 'permission']]);
    expect(home.running.map((c) => [c.id, c.live])).toEqual([['c', 'busy']]);
    expect(liveCountsOf(store, 'alpha')).toEqual({ running: 1, waiting: 1 });
    expect(presentShell(initialState(), store, NOW).nav.find((n) => n.route.name === 'home')!.waiting).toBe(1);
    expect(waitingSessionIds(store)).toEqual([]);
    const state = initialState();
    expect(presentSessionList({ ...state, search: { ...state.search, filter: { live: 'waiting' } } }, store, NOW).rows.map((r) => r.id)).toEqual(['b']);
  });

  it('黙った PC の入力待ちは数えない', () => {
    const store = storeOf([session('b', { lock: waitingLock({ stale: true }) })]);
    expect(presentHome(initialState(), store, NOW).attention).toEqual([]);
    expect(liveCountsOf(store, 'alpha').waiting).toBe(0);
  });
});
