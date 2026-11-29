import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { initialStore } from '../store/store.ts';
import { sessionDto } from '../test/sessionDto.ts';
import { presentSessionRow } from '../presenters/row.ts';
import { returnedFromSnooze } from '../presenters/snoozeReturn.ts';
import { SnoozedMark } from './SessionRows.tsx';

const NOW = new Date(2026, 10, 30, 9, 0).getTime();

describe('スヌーズ中の会話の一覧の行', () => {
  it('スヌーズ中の行だけが snoozed の語を持つ', () => {
    const z = sessionDto({ id: 'z', providerSessionId: 'uz', snoozedAt: NOW });
    const loud = sessionDto({ id: 'l', providerSessionId: 'ul' });
    const store = { ...initialStore(), sessions: { z, l: loud } };
    expect(presentSessionRow(z, store, NOW).snoozed).toBe('スヌーズ中');
    expect(presentSessionRow(loud, store, NOW).snoozed).toBeUndefined();
  });
  it('SnoozedMark は三日月を、読み上げの名前つきで出す', () => {
    const { container } = render(<SnoozedMark label="スヌーズ中" />);
    const el = container.querySelector('.row-snoozed')!;
    expect(el.getAttribute('title')).toBe('スヌーズ中');
    expect(el.querySelector('svg')).not.toBeNull();
    expect(el.querySelector('[role="img"]')!.getAttribute('aria-label')).toBe('スヌーズ中');
  });
});

describe('スヌーズから戻った行の見つけ方（returnedFromSnooze）', () => {
  it('前の描画でスヌーズ中で、今はそうでない id だけを返す。初回と、増えた分と、変わらない分は返さない', () => {
    expect(returnedFromSnooze(['a', 'b'], ['b', 'c'])).toEqual(['a']);
    expect(returnedFromSnooze(null, ['a'])).toEqual([]);
    expect(returnedFromSnooze([], ['a'])).toEqual([]);
    expect(returnedFromSnooze(['a'], ['a'])).toEqual([]);
  });
});
