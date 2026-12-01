import { describe, expect, it } from 'vitest';
import type { SessionDto } from '@agent-hangar/shared';
import { initialStore } from '../store/store.ts';
import { sessionDto } from '../test/sessionDto.ts';
import { presentSessionRow } from './row.ts';

const NOW = new Date(2026, 9, 1, 9, 0).getTime();
const paused = (onReminder?: 'resume' | 'notify' | null): SessionDto => sessionDto({ projectId: 'p1', name: 'n', cwd: '/w', startedAt: 1, lastActivityAt: 2, hasTranscript: true, state: { status: 'paused', note: null, returnOn: '2026-10-02', returnTime: '09:00', setBy: 'user', setAt: 1, candidate: null, ...(onReminder !== undefined ? { onReminder } : {}) } });

describe('row autoResume', () => {
  it('only a Paused with onReminder resume is an auto-resume row', () => {
    const row = (s: SessionDto) => presentSessionRow(s, initialStore(), NOW);
    expect(row(paused('resume')).autoResume).toBe(true);
    expect(row(paused('notify')).autoResume).toBeUndefined();
    expect(row(paused()).autoResume).toBeUndefined();
  });
});
