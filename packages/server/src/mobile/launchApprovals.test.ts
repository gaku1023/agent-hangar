import { describe, expect, it } from 'vitest';
import { translator, type LaunchApprovalDto } from '@agent-hangar/shared';
import { mobileLaunchApprovals } from './launchApprovals.ts';

const dto = (o: Partial<LaunchApprovalDto> = {}): LaunchApprovalDto => ({
  id: 'l1', from: '調べ役', fromSessionId: 's1', device: null, agent: 'opencode', model: 'p/m', requestedAt: 1, state: 'pending',
  ask: { kind: 'unload-manual', model: 'm', want: 131072, blocking: [{ instanceId: 'i1', model: 'x', context: 4096 } as never] },
  ...o,
});

describe('スマホの起動の承認待ちの行', () => {
  it('依頼元と PC の名前を持ち、問いの見出しと答えを PC の言語で作る', () => {
    const [a] = mobileLaunchApprovals([dto({ device: '別の PC' })], translator('ja'));
    expect(a).toMatchObject({ id: 'l1', from: '調べ役', device: '別の PC', state: 'pending' });
    expect(a!.title).toContain('x');
    expect(a!.choices.map((c) => c.id)).toEqual(['unload', 'skip']);
    expect(a!.choices[0]!.choice).toEqual({ unload: ['i1'] });
  });
  it('起動中の行は答えのボタンを持たない', () => {
    expect(mobileLaunchApprovals([dto({ state: 'launching' })], translator('ja'))[0]!.choices).toEqual([]);
  });
});
