import { describe, expect, it } from 'vitest';
import { decide } from '../../../.github/actions/race-gate/gate.mjs';

type Step = { name: string; conclusion: string | null };
const leg = (where: 'hosted' | 'self', status: string, conclusion: string | null, completed_at: string | null = null, steps: Step[] = []) => ({
  name: `check (${where})`,
  status,
  conclusion,
  completed_at,
  html_url: `https://example.invalid/${where}`,
  steps,
});

// 並走の判定（2026-12-24）。hosted と手元の 2 本のうち、先に結果を出した方で必須のチェックを決める。
describe('並走の判定', () => {
  it('どちらも走っている間は待つ', () => {
    expect(decide([leg('hosted', 'in_progress', null), leg('self', 'queued', null)], 'check').state).toBe('wait');
  });
  it('先に通った方で合格にする（もう 1 本は待たない）', () => {
    const r = decide([leg('hosted', 'in_progress', null), leg('self', 'completed', 'success', '2026-12-24T01:00:00Z')], 'check');
    expect(r).toMatchObject({ state: 'pass', by: 'check (self)' });
  });
  it('先に落ちた方で不合格にする', () => {
    const r = decide([leg('hosted', 'queued', null), leg('self', 'completed', 'failure', '2026-12-24T01:00:00Z')], 'check');
    expect(r).toMatchObject({ state: 'fail', by: 'check (self)' });
  });
  it('両方終わっていれば、終わった時刻の早い方で決める', () => {
    const r = decide(
      [leg('hosted', 'completed', 'success', '2026-12-24T01:05:00Z'), leg('self', 'completed', 'failure', '2026-12-24T01:00:00Z')],
      'check',
    );
    expect(r).toMatchObject({ state: 'fail', by: 'check (self)' });
  });
  it('continue-on-error で job が success と出ても、落ちた step があれば落ちたと読む', () => {
    const r = decide([leg('self', 'completed', 'success', '2026-12-24T01:00:00Z', [{ name: 'test', conclusion: 'failure' }]), leg('hosted', 'queued', null)], 'check');
    expect(r.state).toBe('fail');
  });
  it('取り消し・飛ばしは結果に数えず、もう 1 本を待つ', () => {
    expect(decide([leg('hosted', 'completed', 'cancelled', '2026-12-24T01:00:00Z'), leg('self', 'in_progress', null)], 'check').state).toBe('wait');
    expect(decide([leg('hosted', 'completed', 'cancelled', '2026-12-24T01:00:00Z'), leg('self', 'completed', 'success', '2026-12-24T01:09:00Z')], 'check').state).toBe('pass');
  });
  it('全部が結果なしで終わったら不合格', () => {
    expect(decide([leg('hosted', 'completed', 'cancelled', '2026-12-24T01:00:00Z'), leg('self', 'completed', 'skipped', '2026-12-24T01:00:00Z')], 'check').state).toBe('fail');
  });
  it('1 本だけ（fork の PR など hosted のみ）でもその結果で決める', () => {
    expect(decide([leg('hosted', 'completed', 'success', '2026-12-24T01:00:00Z')], 'check').state).toBe('pass');
  });
  it('名前の違うジョブ（check-2 の leg や判定自身）は見ない', () => {
    const other = { ...leg('self', 'completed', 'failure', '2026-12-24T01:00:00Z'), name: 'check-2 (self)' };
    const gate = { ...leg('self', 'in_progress', null), name: 'check' };
    expect(decide([other, gate, leg('hosted', 'in_progress', null)], 'check').state).toBe('wait');
  });
  it('leg がまだ一覧に無ければ待つ', () => {
    expect(decide([], 'check').state).toBe('wait');
  });
});

// 片方でも通れば合格（any）。家の Windows は普段使いの PC の負荷で遅いときに時間の上限に当たるので、windows-test はこの判定にする（2026-12-24）。
describe('片方でも通れば合格の判定', () => {
  it('どちらかが通った時点で合格にする', () => {
    expect(decide([leg('hosted', 'in_progress', null), leg('self', 'completed', 'success', '2026-12-24T01:00:00Z')], 'check', 'any')).toMatchObject({ state: 'pass', by: 'check (self)' });
  });
  it('先に落ちても、もう 1 本が走っていれば待つ', () => {
    expect(decide([leg('self', 'completed', 'failure', '2026-12-24T01:00:00Z'), leg('hosted', 'in_progress', null)], 'check', 'any').state).toBe('wait');
  });
  it('先に落ちても、後から通れば合格', () => {
    const r = decide([leg('self', 'completed', 'failure', '2026-12-24T01:00:00Z'), leg('hosted', 'completed', 'success', '2026-12-24T01:05:00Z')], 'check', 'any');
    expect(r).toMatchObject({ state: 'pass', by: 'check (hosted)' });
  });
  it('全部が通らずに終わったら不合格', () => {
    const r = decide([leg('self', 'completed', 'failure', '2026-12-24T01:00:00Z'), leg('hosted', 'completed', 'cancelled', '2026-12-24T01:05:00Z')], 'check', 'any');
    expect(r.state).toBe('fail');
  });
  it('落ちた step がある leg は通ったと数えない', () => {
    const bad = leg('self', 'completed', 'success', '2026-12-24T01:00:00Z', [{ name: 'test', conclusion: 'failure' }]);
    expect(decide([bad, leg('hosted', 'in_progress', null)], 'check', 'any').state).toBe('wait');
  });
});
