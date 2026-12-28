import { describe, expect, it } from 'vitest';
import type { SessionDto, SessionStateDto, SessionStatus } from '@agent-hangar/shared';
import { initialStore, liveSessionIds } from './store.ts';
import { sessionDto } from '../test/sessionDto.ts';

/**
 * Paused にした会話を、サイドバーの「動いている」から外す規則。
 * 監視（CI の待ちなど）を生かしたまま外すので、裏だけが動いている間（登録の status は busy のまま）も外す。
 */
const NOW = 1_800_000_000_000;
const SHELL = { shell: true, agents: 0 };
const stateOf = (status: SessionStatus): SessionStateDto => ({ status, note: null, returnOn: status === 'paused' ? '2027-01-01' : null, returnTime: null, setBy: 'user', setAt: NOW - 1000, candidate: null });
const shows = (over: Partial<SessionDto>, status: SessionStatus | null = 'paused'): boolean => {
  const s = sessionDto({ id: 'p', providerSessionId: 'u-p', startedAt: NOW, state: status && stateOf(status), ...over });
  return liveSessionIds({ ...initialStore(), bootstrapped: true, sessions: { p: s } }).includes('p');
};

describe('Paused の会話をサイドバーから外す', () => {
  it('休みと、裏だけが動いているものは外す', () => {
    expect(shows({ live: 'idle' })).toBe(false);
    expect(shows({ live: 'busy', liveAside: SHELL })).toBe(false);
    expect(shows({ live: 'busy', liveAside: { shell: false, agents: 2 } })).toBe(false);
  });
  it('本体が作業中のものは載せる', () => {
    expect(shows({ live: 'busy' })).toBe(true);
  });
  it('動き出して問いで待っているものと、未読のあるものは、裏の作業が残っていても載せる', () => {
    expect(shows({ live: 'waiting', woke: true, liveAside: SHELL })).toBe(true);
    expect(shows({ live: 'busy', liveAside: SHELL, unread: { count: 1, latest: 'CI が完了', at: NOW } as SessionDto['unread'] })).toBe(true);
  });
  it('休み中の自動圧縮（作業中だが本文に動きが無い）では戻さない。Paused でなければ載せる', () => {
    expect(shows({ live: 'busy', liveNoTurn: true })).toBe(false);
    expect(shows({ live: 'busy', liveNoTurn: false })).toBe(true);
    expect(shows({ live: 'busy', liveNoTurn: true }, null)).toBe(true);
  });
  it('Paused でない会話は、裏だけでも載せる', () => {
    expect(shows({ live: 'busy', liveAside: SHELL }, null)).toBe(true);
  });
});
