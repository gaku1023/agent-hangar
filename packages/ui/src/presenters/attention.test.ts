import { describe, expect, it } from 'vitest';
import type { DeleteApprovalDto, EventFacts, LaunchApprovalDto, SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import type { State } from '../mediator/types.ts';
import { initialStore, type Store } from '../store/store.ts';
import { sessionDto } from '../test/sessionDto.ts';
import { presentToasts, type AttentionCard } from './toasts.ts';

/**
 * 外から来た承認（削除の依頼、参加リクエスト、溜まったイベント、起動の承認待ち）と入力待ちを、右下の 1 つの群に合わせて 3 枚まで出す（2026-11-30 の決定）。
 */
const NOW = Date.parse('2026-11-30T12:00:00Z');
const SYNC = { state: 'ok', revoked: false, workerCompat: 12 } as never;
const session = (id: string, at: number, over: Partial<SessionDto> = {}): SessionDto => sessionDto({ id, providerSessionId: 'u' + id, projectId: null, name: 'name-' + id, cwd: '/w', firstPrompt: 'first', startedAt: at - 1, lastActivityAt: at, live: 'waiting', ...over });
const del = (id: string, at: number, from = '片付け役'): DeleteApprovalDto => ({ id, sessionId: 's-' + id, title: 'title-' + id, project: null, turns: 3, from, requestedAt: at, failure: null });
const launch = (id: string, at: number): LaunchApprovalDto => ({ id, from: '調査役', fromSessionId: 's1', device: null, agent: 'opencode', model: 'lmstudio/qwen', ask: { kind: 'unload-manual', model: 'qwen', want: 32768, blocking: [{ instanceId: 'i1', model: 'qwen', sizeBytes: null, context: 8192 }] }, requestedAt: at, state: 'pending' });
const fact = (at: number): EventFacts => ({ source: 'github', event: 'ci_done', repo: 'octo/demo', number: 7, outcome: 'success', receivedAt: at });

type Parts = { waiting?: [string, number][]; deletes?: DeleteApprovalDto[]; joinAt?: number | null; heldAt?: number[]; launches?: LaunchApprovalDto[] };
function build(parts: Parts, screen: State['screen'] = { name: 'projects' }): { state: State; store: Store } {
  const store: Store = { ...initialStore(), bootstrapped: true, sync: SYNC };
  const ids: string[] = [];
  for (const [id, at] of parts.waiting ?? []) { store.sessions[id] = session(id, at); ids.push(id); }
  store.deleteApprovals = parts.deletes ?? [];
  if (parts.joinAt !== undefined) store.cloudMember = { ...store.cloudMember, add: { kind: 'requested', code: 'K7QM-2XFD', expiresAt: NOW + 600_000, request: { name: 'pc-b', os: 'linux', sas: '123456' }, ...(parts.joinAt === null ? {} : { requestedAt: parts.joinAt }) } };
  store.launchApprovals = parts.launches ?? [];
  if (parts.heldAt) store.heldEvents = [{ bindingId: 'b1', facts: parts.heldAt.map(fact) }];
  return { state: { ...initialState(), screen, waitingToasts: ids }, store };
}
const keyOf = (c: AttentionCard) => (c.kind === 'waiting' ? `w:${c.card.sessionId}` : c.kind === 'launchApproval' ? `l:${c.card.id}` : c.kind);
const shown = (parts: Parts, screen?: State['screen']) => {
  const { state, store } = build(parts, screen);
  return presentToasts(state, store, NOW).attention.map(keyOf);
};

describe('右下の承認と入力待ちの群（presentToasts の attention）', () => {
  it('承認と入力待ちを届いた順に並べ、古いものが上、新しいものが角に近い下に来る', () => {
    expect(shown({ waiting: [['w1', NOW - 5_000]], deletes: [del('d1', NOW - 9_000)], heldAt: [NOW - 1_000] })).toEqual(['delete', 'w:w1', 'heldEvents']);
  });
  it('承認と入力待ちを合わせて 3 枚までにし、古いものから出す（ほかの件数は出さない）', () => {
    const { state, store } = build({ waiting: [['w1', NOW - 6_000], ['w2', NOW - 4_000], ['w3', NOW - 2_000]], deletes: [del('d1', NOW - 5_000)], joinAt: NOW - 3_000 });
    const p = presentToasts(state, store, NOW);
    expect(p.attention.map(keyOf)).toEqual(['w:w1', 'delete', 'w:w2']);
    expect(Object.keys(p)).not.toContain('more');
  });
  it('1 枚に答えると、次に古いものが入る', () => {
    expect(shown({ waiting: [['w1', NOW - 6_000], ['w2', NOW - 4_000], ['w3', NOW - 2_000]], joinAt: NOW - 3_000 })).toEqual(['w:w1', 'w:w2', 'join']);
    expect(shown({ waiting: [['w2', NOW - 4_000], ['w3', NOW - 2_000]], joinAt: NOW - 3_000 })).toEqual(['w:w2', 'join', 'w:w3']);
  });
  it('削除の依頼は何件来ても 1 枚に束ね、いちばん古い依頼の時刻で並ぶ', () => {
    const { state, store } = build({ waiting: [['w1', NOW - 5_000]], deletes: [del('d1', NOW - 8_000), del('d2', NOW - 1_000), del('d3', NOW - 500, '別の会話')] });
    const p = presentToasts(state, store, NOW);
    expect(p.attention.map(keyOf)).toEqual(['delete', 'w:w1']);
    const d = p.attention[0]!;
    expect(d.kind === 'delete' && d.bundle.count).toBe(3);
  });
  it('ホームでも承認は出す。入力待ちはホームとその会話の画面では出さず、枠も使わない', () => {
    const parts: Parts = { waiting: [['w1', NOW - 9_000], ['w2', NOW - 8_000], ['w3', NOW - 7_000]], deletes: [del('d1', NOW - 1_000)] };
    expect(shown(parts, { name: 'home' })).toEqual(['delete']);
    expect(shown(parts, { name: 'session', id: 'w1' })).toEqual(['w:w2', 'w:w3', 'delete']);
  });
  it('届いた時刻を持たない古いサーバーの参加リクエストは、いちばん古いものとして扱う', () => {
    expect(shown({ waiting: [['w1', NOW - 5_000], ['w2', NOW - 4_000], ['w3', NOW - 3_000]], joinAt: null })).toEqual(['join', 'w:w1', 'w:w2']);
  });
  it('設定のクラウド同期を開いている間は、参加リクエストを出さず枠も使わない', () => {
    expect(shown({ waiting: [['w1', NOW - 5_000]], joinAt: NOW - 9_000 }, { name: 'settings', at: 'cloud' })).toEqual(['w:w1']);
  });
  it('溜まったイベントは、いちばん古い到着の時刻で並ぶ', () => {
    expect(shown({ waiting: [['w1', NOW - 5_000]], heldAt: [NOW - 1_000, NOW - 9_000] })).toEqual(['heldEvents', 'w:w1']);
  });
  it('起動の承認待ちは 1 件ずつ 1 枚にし、依頼の時刻で並んで 3 枚の枠に数える（#882）', () => {
    expect(shown({ waiting: [['w1', NOW - 5_000]], deletes: [del('d1', NOW - 7_000)], launches: [launch('a1', NOW - 6_000), launch('a2', NOW - 2_000)] })).toEqual(['delete', 'l:a1', 'w:w1']);
    expect(shown({ waiting: [['w1', NOW - 5_000]], launches: [launch('a1', NOW - 6_000), launch('a2', NOW - 2_000)] }, { name: 'home' })).toEqual(['l:a1', 'l:a2']);
  });
});
