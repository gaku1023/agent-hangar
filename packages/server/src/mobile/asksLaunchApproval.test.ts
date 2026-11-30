import { describe, expect, it, vi } from 'vitest';
import { fixedPhoneKeys, PHONE_KEY_1 } from '../../test/phoneKeys.ts';
import { APPROVAL_WAIT_MS, replyTo, type AskDeps } from './asks.ts';

function deps(o: Partial<AskDeps> = {}): AskDeps {
  return { phoneKeys: fixedPhoneKeys({ 1: PHONE_KEY_1 }), deviceId: 'pc-a', projectPath: () => null, accountDir: () => null, ...o };
}

describe('起動の承認待ちへの答え（#882）', () => {
  const launch = (o: Partial<NonNullable<AskDeps['launchApprovals']>> = {}) => ({ answer: vi.fn(async () => 'launched' as const), ...o });
  const ask = (answer: unknown, id: unknown = 'l1') => ({ v: 1, kind: 'launch-approval', id, answer });
  it('答えの選択肢を渡して起動し、結果をそのまま返す', async () => {
    const a = launch();
    expect(await replyTo(deps({ launchApprovals: a }), ask({ choice: { skip: true } }))).toEqual({ launchApproval: 'launched' });
    expect(a.answer).toHaveBeenCalledWith('l1', { choice: { skip: true } });
  });
  it('中止を渡す', async () => {
    const a = launch({ answer: vi.fn(async () => 'cancelled' as const) });
    expect(await replyTo(deps({ launchApprovals: a }), ask({ cancel: true }))).toEqual({ launchApproval: 'cancelled' });
    expect(a.answer).toHaveBeenCalledWith('l1', { cancel: true });
  });
  it('選択肢は形の合う欄だけを渡す', async () => {
    const a = launch();
    await replyTo(deps({ launchApprovals: a }), ask({ choice: { unload: ['i1'], singleModel: 'p/a', extra: 1 } }));
    expect(a.answer).toHaveBeenCalledWith('l1', { choice: { unload: ['i1'], singleModel: 'p/a' } });
  });
  it('起動が長引いても、常時接続の待ちのうちに accepted で返す', async () => {
    vi.useFakeTimers();
    try {
      const p = replyTo(deps({ launchApprovals: launch({ answer: vi.fn(() => new Promise<'launched'>(() => undefined)) }) }), ask({ choice: {} }));
      await vi.advanceTimersByTimeAsync(APPROVAL_WAIT_MS);
      expect(await p).toEqual({ launchApproval: 'accepted' });
    } finally { vi.useRealTimers(); }
  });
  it('形の違う問い、答えの無い問い、口の無い PC は断り、何も呼ばない', async () => {
    const a = launch();
    expect(await replyTo(deps({ launchApprovals: a }), ask('skip'))).toEqual({ error: 'bad-request' });
    expect(await replyTo(deps({ launchApprovals: a }), ask({}))).toEqual({ error: 'bad-request' });
    expect(await replyTo(deps({ launchApprovals: a }), ask({ cancel: true }, 5))).toEqual({ error: 'bad-request' });
    expect(a.answer).not.toHaveBeenCalled();
    expect(await replyTo(deps(), ask({ cancel: true }))).toEqual({ error: 'bad-request' });
  });
});
