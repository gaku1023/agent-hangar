import { describe, expect, it } from 'vitest';
import type { LaunchApprovalDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { applyServerEvent, initialStore } from '../store/store.ts';
import { presentToasts, type LaunchApprovalCardProps } from './toasts.ts';

const cardsOf = (p: ReturnType<typeof presentToasts>): LaunchApprovalCardProps[] => p.attention.flatMap((c) => (c.kind === 'launchApproval' ? [c.card] : []));

const approval = (over: Partial<LaunchApprovalDto> = {}): LaunchApprovalDto => ({
  id: 'a1', from: '調査役', fromSessionId: 's1', device: null, agent: 'opencode', model: 'lmstudio/qwen',
  ask: { kind: 'unload-manual', model: 'qwen', want: 32768, blocking: [{ instanceId: 'i1', model: 'qwen', sizeBytes: null, context: 8192 }] },
  requestedAt: 1, state: 'pending', ...over,
});

describe('起動の承認待ちのカード（#882）', () => {
  it('store はイベントで承認待ちを載せ、初期値は空', () => {
    const s = applyServerEvent(initialStore(), { type: 'launchApprovals.update', approvals: [approval()] });
    expect(s.launchApprovals).toHaveLength(1);
    expect(initialStore().launchApprovals).toEqual([]);
  });
  it('右下の待ちのまとまりに 1 件につき 1 枚。依頼元と PC と問いの見出し・答え・中止を出し、起動中の行は無い', () => {
    const store = applyServerEvent(initialStore(), { type: 'launchApprovals.update', approvals: [approval({ device: 'Studio' })] });
    const [c] = cardsOf(presentToasts(initialState(), store, 0));
    expect(c).toMatchObject({ id: 'a1', from: '調査役', device: 'Studio', launching: null });
    expect(c!.ask.title.length).toBeGreaterThan(0);
    expect(c!.ask.choices.length).toBeGreaterThan(0);
    expect(c!.cancel.length).toBeGreaterThan(0);
  });
  it('state が launching なら起動中の 1 行にする', () => {
    const store = applyServerEvent(initialStore(), { type: 'launchApprovals.update', approvals: [approval({ state: 'launching', from: null })] });
    const [c] = cardsOf(presentToasts(initialState(), store, 0));
    expect(c!.from).toBeNull();
    expect(c!.launching).toMatch(/起動/);
  });
  it('承認待ちが無ければ空', () => {
    expect(cardsOf(presentToasts(initialState(), initialStore(), 0))).toEqual([]);
  });
});
