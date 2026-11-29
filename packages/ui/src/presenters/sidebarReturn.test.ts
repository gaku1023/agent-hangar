import { describe, expect, it } from 'vitest';
import type { SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { initialStore, type Store } from '../store/store.ts';
import { presentShell } from './shell.ts';
import { returningCards } from './home.ts';
import { sessionDto } from '../test/sessionDto.ts';

// 戻る時点が来た Paused（ホームの今日戻る）を、サイドバーのそのプロジェクトのグループの末尾に出す。

// ローカルの正午。TZ に依存させない。
const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime();
const paused = (returnOn: string | null, returnTime: string | null = null) => ({ status: 'paused' as const, returnOn, returnTime, note: null, setAt: NOW - 1000 }) as never;
const session = (id: string, over: Partial<SessionDto> = {}): SessionDto => sessionDto({ id, providerSessionId: 'u' + id, projectId: 'p1', name: 'n-' + id, startedAt: NOW - 7_200_000 + id.length, hasTranscript: true, ...over });
const storeOf = (list: SessionDto[]): Store => {
  const s = initialStore();
  s.bootstrapped = true;
  s.sessions = Object.fromEntries(list.map((x) => [x.id, x]));
  return s;
};
const live = (store: Store, order: string[] = []) => presentShell({ ...initialState(), sidebarOrder: order }, store, NOW).live;
const today = '2026-11-30';

describe('サイドバーの今日戻る', () => {
  it('戻る時点が来た Paused は、グループの末尾に出る。点は止まった点で、語は今日の時刻', () => {
    const store = storeOf([session('a', { live: 'busy' }), session('r', { state: paused(today, '10:00') }), session('c', { live: 'idle' })]);
    const l = live(store, ['a', 'r', 'c']);
    expect(l.groups[0]!.rows.map((r) => r.id)).toEqual(['a', 'c', 'r']);
    const r = l.rows.find((x) => x.id === 'r')!;
    expect(r.live).toBeNull();
    expect(r.returning?.label).toBe('今日 10:00');
    expect(l.count).toBe(2);
  });
  it('時刻なしは「今日」、日付だけの Paused は朝から出る', () => {
    const store = storeOf([session('a', { live: 'busy' }), session('r', { state: paused(today) })]);
    expect(live(store).rows.find((x) => x.id === 'r')!.returning?.label).toBe('今日');
  });
  it('来ていないもの（時刻の前、日付なし、明日）と Done は出さない', () => {
    const store = storeOf([session('a', { live: 'busy' }), session('early', { state: paused(today, '13:00') }), session('none', { state: paused(null) }), session('tom', { state: paused('2026-12-01') }), session('d', { state: { status: 'done' } as never })]);
    expect(live(store).rows.map((r) => r.id)).toEqual(['a']);
  });
  it('グループが無ければグループごと足す。ほかのグループの行は動かさない', () => {
    const store = storeOf([session('a', { live: 'busy' }), session('r', { projectId: 'p2', state: paused(today, '10:00') })]);
    const l = live(store, ['a']);
    expect(l.groups.map((g) => [g.key, g.rows.map((r) => r.id)])).toEqual([['p1', ['a']], ['p2', ['r']]]);
  });
  it('動いている会話は重ねて出さない。ホームの今日戻ると同じ集合', () => {
    const store = storeOf([session('busy', { live: 'busy', state: paused(today, '10:00') }), session('r', { state: paused(today, '10:00') })]);
    const l = live(store);
    expect(l.rows.filter((r) => r.returning).map((r) => r.id)).toEqual(['r']);
    expect(returningCards(store, NOW).map((c) => c.id)).toContain('r');
  });
  it('並びの記録に席があっても末尾に置く', () => {
    const store = storeOf([session('a', { live: 'busy' }), session('r', { state: paused(today, '10:00') }), session('c', { live: 'idle' })]);
    expect(live(store, ['r', 'a', 'c']).rows.map((r) => r.id)).toEqual(['a', 'c', 'r']);
  });
});
