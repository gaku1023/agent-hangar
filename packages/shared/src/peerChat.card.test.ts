import { describe, expect, it } from 'vitest';
import * as shared from './index.ts';
import type { PeerChatState } from './index.ts';

describe('PeerChatState.card（現在のカードの材料）', () => {
  const base = { sessionId: 's', status: 'busy', items: [], queued: [], cursor: null, truncated: false };
  const card = {
    aside: { shell: false, agents: 1 }, turnFrom: 3,
    digest: { sessionId: 's', turnStartSeq: 3, intent: { text: 'やること', at: 5, stepsSince: 1, inThisTurn: true }, agents: [{ agentId: 'a', title: 't', state: 'running', startedAt: 1, lastAt: null, last: { text: 'x', mono: false, kind: 'read', isError: false }, report: null, endNote: null, linked: true }] },
    events: [{ kind: 'user', seq: 3, ts: 1, text: 'hi' }, { kind: 'tool_call', seq: 4, toolId: 'u', name: 'Read', input: { file_path: '/a/b.ts' } }, { kind: 'tool_result', seq: 5, toolId: 'u', isError: false }],
    droppedCalls: 2, waitingFor: null, permission: null, limit: null, activity: null, artifacts: 1, hints: true,
  };
  const stateOf = (v: unknown) => (shared.parsePeerChatReply({ ok: true, state: v }) as { state: PeerChatState }).state;

  it('カードの材料を残し、知らない欄は捨てる', () => {
    expect(stateOf({ ...base, card: { ...card, extra: 1 } }).card).toEqual(card);
  });

  it('カードが無い状態（古い接続先）はそのまま読める。status は今の 4 値のままで、aside はカードの欄で運ぶ', () => {
    expect('card' in stateOf(base)).toBe(false);
    expect(shared.parsePeerChatReply({ ok: true, state: { ...base, status: 'aside' } })).toBeNull();
  });

  it('カードの形が違うときはカードだけを捨て、答え全体は断らない', () => {
    const r = stateOf({ ...base, card: { ...card, events: [{ kind: 'tool_call', seq: 'x' }] } });
    expect(r.items).toEqual([]);
    expect('card' in r).toBe(false);
    expect('card' in stateOf({ ...base, card: 7 })).toBe(false);
  });
});

describe('askTextValid（数の欄の確かめ）', () => {
  it('textKind が無ければ、空でない文なら通す', () => {
    expect(shared.askTextValid({}, 'abc')).toBe(true);
    expect(shared.askTextValid({}, '  ')).toBe(false);
  });

  it('number は有限の数で、min と max の内側だけ通す', () => {
    const a = { textKind: 'number' as const, min: 0, max: 1 };
    expect(shared.askTextValid(a, '0.5')).toBe(true);
    expect(shared.askTextValid(a, ' 1 ')).toBe(true);
    expect(shared.askTextValid(a, '1.1')).toBe(false);
    expect(shared.askTextValid(a, '-0.1')).toBe(false);
    expect(shared.askTextValid(a, 'abc')).toBe(false);
    expect(shared.askTextValid(a, '1e999')).toBe(false);
    expect(shared.askTextValid({ textKind: 'number' }, '-3.5')).toBe(true);
  });

  it('integer は整数だけを通す', () => {
    const a = { textKind: 'integer' as const, min: 1, max: 10 };
    expect(shared.askTextValid(a, '3')).toBe(true);
    expect(shared.askTextValid(a, '3.5')).toBe(false);
    expect(shared.askTextValid(a, '0')).toBe(false);
    expect(shared.askTextValid(a, '11')).toBe(false);
    expect(shared.askTextValid(a, '')).toBe(false);
  });
});
