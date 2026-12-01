import { describe, expect, it } from 'vitest';
import { translator, type SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import type { State } from '../mediator/types.ts';
import { initialStore, type Store } from '../store/store.ts';
import { pauseChoices, presentPause } from './pause.ts';
import { sessionDto } from '../test/sessionDto.ts';

/** ローカルの暦の時刻。試験を走らせる機械のタイムゾーンによらず、同じ日付になる。 */
const at = (y: number, m: number, d: number, h = 9, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const THU = at(2026, 10, 1);
const session = (state: SessionDto['state']): SessionDto => (sessionDto({ projectId: 'p1', name: 'Worker の CPU 超過', cwd: '/w', startedAt: 1, lastActivityAt: 2, hasTranscript: true, stats: { turns: 1, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: null }, state }));
const open = (from: 'menu'): State => ({ ...initialState(), overlay: { kind: 'pause', sessionId: 's1', from } });
const storeOf = (s: SessionDto): Store => ({ ...initialStore(), sessions: { [s.id]: s } });

describe('pauseChoices', () => {
  it('今日の夕方・明日・月曜・来週・日付を選択… の 5 つ。日付なしは無い', () => {
    expect(pauseChoices(THU, translator('ja'))).toEqual([
      { key: 'today', label: '今日の夕方', returnOn: '2026-10-01' },
      { key: 'tomorrow', label: '明日', returnOn: '2026-10-02' },
      { key: 'monday', label: '月曜', returnOn: '2026-10-05' },
      { key: 'nextWeek', label: '来週', returnOn: '2026-10-08' },
      { key: 'pick', label: '日付を選択…', returnOn: null },
    ]);
  });
  it('ラベルの言葉は言語で引き、日付は言語によらない', () => {
    const en = pauseChoices(THU, translator('en'));
    expect(en.map((c) => c.label)).toEqual(['This evening', 'Tomorrow', 'Monday', 'Next week', 'Pick a date…']);
    expect(en.map((c) => c.returnOn)).toEqual(pauseChoices(THU, translator('ja')).map((c) => c.returnOn));
  });
  it('月曜は次の月曜で、今日が月曜なら 7 日後。日曜なら翌日', () => {
    expect(pauseChoices(at(2026, 10, 5), translator('ja')).find((c) => c.key === 'monday')!.returnOn).toBe('2026-10-12');
    expect(pauseChoices(at(2026, 10, 4), translator('ja')).find((c) => c.key === 'monday')!.returnOn).toBe('2026-10-05');
  });
  it('夜中の 0 時の手前は、まだ今日', () => {
    expect(pauseChoices(at(2026, 10, 1, 23, 59), translator('ja')).find((c) => c.key === 'today')!.returnOn).toBe('2026-10-01');
  });
});

describe('presentPause', () => {
  it('「⋯」から開くと、下書きは空で、戻る日は明日を選んでおく', () => {
    expect(presentPause(open('menu'), storeOf(session(null)), THU)).toMatchObject({ sessionId: 's1', sessionName: 'Worker の CPU 超過', from: 'menu', draft: '', initialReturnOn: '2026-10-02', today: '2026-10-01' });
  });
  it('Paused のセッションを開き直すと、今の理由と戻る日を入れておく', () => {
    const s = session({ status: 'paused', note: '数字を見る', returnOn: '2026-10-05', returnTime: null, setBy: 'user', setAt: 1, candidate: null });
    expect(presentPause(open('menu'), storeOf(s), THU)).toMatchObject({ draft: '数字を見る', initialReturnOn: '2026-10-05' });
  });
  it('時刻が来たときの動きは、今の Paused のものを入れ、無ければ自動再開', () => {
    expect(presentPause(open('menu'), storeOf(session(null)), THU)).toMatchObject({ initialOnReminder: 'resume' });
    const s = session({ status: 'paused', note: null, returnOn: '2026-10-05', returnTime: '07:00', setBy: 'user', setAt: 1, candidate: null, onReminder: 'notify' });
    expect(presentPause(open('menu'), storeOf(s), THU)).toMatchObject({ initialOnReminder: 'notify', initialReturnTime: '07:00' });
  });
  it('今の Paused に日が無ければ、明日を入れる', () => {
    const s = session({ status: 'paused', note: null, returnOn: null, returnTime: null, setBy: 'user', setAt: 1, candidate: null });
    expect(presentPause(open('menu'), storeOf(s), THU)).toMatchObject({ initialReturnOn: '2026-10-02' });
  });
  it('今の Paused の時点が過去なら、日付は明日に置き換える。時刻はそのまま', () => {
    const past = session({ status: 'paused', note: null, returnOn: '2026-09-30', returnTime: '07:00', setBy: 'user', setAt: 1, candidate: null });
    expect(presentPause(open('menu'), storeOf(past), THU)).toMatchObject({ initialReturnOn: '2026-10-02', initialReturnTime: '07:00' });
    const earlierToday = session({ status: 'paused', note: null, returnOn: '2026-10-01', returnTime: '08:00', setBy: 'user', setAt: 1, candidate: null });
    expect(presentPause(open('menu'), storeOf(earlierToday), THU)).toMatchObject({ initialReturnOn: '2026-10-02' });
    const laterToday = session({ status: 'paused', note: null, returnOn: '2026-10-01', returnTime: '10:00', setBy: 'user', setAt: 1, candidate: null });
    expect(presentPause(open('menu'), storeOf(laterToday), THU)).toMatchObject({ initialReturnOn: '2026-10-01' });
    const dayOnly = session({ status: 'paused', note: null, returnOn: '2026-10-01', returnTime: null, setBy: 'user', setAt: 1, candidate: null });
    expect(presentPause(open('menu'), storeOf(dayOnly), THU)).toMatchObject({ initialReturnOn: '2026-10-01' });
  });
  it('開いていないか、セッションが無ければ null', () => {
    expect(presentPause(initialState(), storeOf(session(null)), THU)).toBeNull();
    expect(presentPause(open('menu'), initialStore(), THU)).toBeNull();
  });
});

describe('presentPause wake (#563)', () => {
  const cand = () => session(null);
  const cloud = (s: SessionDto, state: 'idle' | 'off' | null = 'idle', workerCompat: number | null = 12): Store => ({ ...storeOf(s), sync: state === null ? null : ({ state, workerCompat } as Store['sync']) });
  const withPr = (s: SessionDto): SessionDto => ({ ...s, stats: { ...s.stats!, prUrl: 'https://github.com/acme/app/pull/570' } });
  it('is null without cloud (no sync status, or sync off)', () => {
    expect(presentPause(open('menu'), cloud(cand(), null), THU)!.wake).toBeNull();
    expect(presentPause(open('menu'), cloud(cand(), 'off'), THU)!.wake).toBeNull();
    expect(presentPause(open('menu'), storeOf(cand()), THU)!.wake).toBeNull();
  });
  it('is null when the Worker compat is below 12 or not yet known', () => {
    expect(presentPause(open('menu'), cloud(cand(), 'idle', 11), THU)!.wake).toBeNull();
    expect(presentPause(open('menu'), cloud(cand(), 'idle', null), THU)!.wake).toBeNull();
    expect(presentPause(open('menu'), cloud(cand(), 'idle', 12), THU)!.wake).not.toBeNull();
  });
  it('prefills repo and PR from the session pull request', () => {
    expect(presentPause(open('menu'), cloud(withPr(cand())), THU)!.wake).toEqual({ repo: 'acme/app', pr: 570 });
    expect(presentPause(open('menu'), cloud(cand()), THU)!.wake).toEqual({ repo: '', pr: null });
  });
});
