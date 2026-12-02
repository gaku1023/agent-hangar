import { describe, expect, it, vi } from 'vitest';
import type { AutoApprovalDto, TranscriptEvent } from '@agent-hangar/shared';
import { emptyOrchestrator, type OrchestratorSlice } from '../store/orchestrator.ts';
import { unseen, createOrchestratorRunner } from './orchestrator.ts';

const ev = (seq: number): TranscriptEvent => ({ kind: 'assistant', seq, text: `t${seq}` });
const appr = (id: string): AutoApprovalDto => ({ id, at: 1, sessionId: 's', title: 'x', tool: 'Read', input: '/a', label: 'Yes', reason: 'r', policyText: null });

function setup(over: { sessionId?: string | null; send?: (t: string) => Promise<unknown>; control?: (op: 'fresh' | 'stop' | 'wake') => Promise<unknown> } = {}) {
  let slice: OrchestratorSlice = emptyOrchestrator();
  const events = vi.fn(async () => ({ sessionId: 'o1', events: [ev(1), ev(2)], total: 2, nextSeq: null }));
  const approvals = vi.fn(async () => ({ approvals: [appr('a1')] }));
  const send = vi.fn(over.send ?? (async () => ({ ok: true })));
  const fail = vi.fn();
  const state = vi.fn(async () => ({ status: 'running' as const, contextTokens: 5 }));
  const control = vi.fn(over.control ?? (async () => ({ ok: true })));
  const r = createOrchestratorRunner({ sessionId: () => (over.sessionId === undefined ? 'o1' : over.sessionId), events, approvals, send, state, control, get: () => slice, set: (s) => { slice = s; }, fail });
  return { r, events, approvals, send, state, control, fail, slice: () => slice };
}

describe('createOrchestratorRunner', () => {
  it('load は最新のページと記録を読んで置き換える', async () => {
    const w = setup();
    await w.r.run({ op: 'load' });
    expect(w.events).toHaveBeenCalledWith('o1', { agentId: null, latest: true });
    expect(w.slice().events.map((e) => e.seq)).toEqual([1, 2]);
    expect(w.slice().approvals.map((a) => a.id)).toEqual(['a1']);
    expect(w.slice().loaded).toBe(true);
  });
  it('統括の会話が無ければ何も読まない', async () => {
    const w = setup({ sessionId: null });
    await w.r.run({ op: 'load' });
    expect(w.events).not.toHaveBeenCalled();
  });
  it('send は文と由来を渡し、終わるまで sending を立てる', async () => {
    let release!: () => void;
    const w = setup({ send: () => new Promise((r) => { release = () => r({ ok: true }); }) });
    const p = w.r.run({ op: 'send', text: 'こんにちは', origin: 'voice-held' });
    expect(w.slice().sending).toBe(true);
    release();
    await p;
    expect(w.send).toHaveBeenCalledWith('こんにちは', 'voice-held');
    expect(w.slice().sending).toBe(false);
  });
  it('send が失敗したら sending を戻して失敗を知らせる', async () => {
    const w = setup({ send: async () => { throw new Error('統括が動いていません'); } });
    await w.r.run({ op: 'send', text: 'a' });
    expect(w.slice().sending).toBe(false);
    expect(w.fail).toHaveBeenCalled();
  });
  it('送った文は会話に出るまで pending に残し、失敗したら外す', async () => {
    const w = setup({ send: async () => { throw new Error('x'); } });
    await w.r.run({ op: 'send', text: 'a' });
    expect(w.slice().pending).toEqual([]);
    const ok = setup();
    await ok.r.run({ op: 'send', text: 'もう一回いって' });
    expect(ok.slice().pending).toEqual(['もう一回いって']);
    expect(ok.slice().waking).toBeFalsy();
  });
  it('眠っている統括へ送ったら（queued）、起動を待つ印を立て、running を読んだら下ろす', async () => {
    const w = setup({ send: async () => ({ ok: true, queued: true }) });
    await w.r.run({ op: 'send', text: 'a' });
    expect(w.slice().waking).toBe(true);
    await w.r.run({ op: 'load' });
    await Promise.resolve();
    expect(w.slice().waking).toBe(false);
  });
});

describe('createOrchestratorRunner の監視の状態と操作', () => {
  it('load は監視の状態も読む', async () => {
    const w = setup();
    await w.r.run({ op: 'load' });
    expect(w.slice().keeper).toEqual({ status: 'running', contextTokens: 5 });
  });
  it('fresh・stop・wake は口を呼び、終わったら状態を読み直す', async () => {
    for (const op of ['fresh', 'stop', 'wake'] as const) {
      const w = setup();
      await w.r.run({ op });
      expect(w.control).toHaveBeenCalledWith(op);
      expect(w.state).toHaveBeenCalled();
    }
  });
  it('断られたら fail に渡し、状態は読み直す', async () => {
    const w = setup({ control: async () => { throw new Error('新しい会話に切り替え中です'); } });
    await w.r.run({ op: 'stop' });
    expect(w.fail).toHaveBeenCalled();
    expect(w.state).toHaveBeenCalled();
  });
});

describe('unseen', () => {
  const u = (seq: number, text: string): TranscriptEvent => ({ kind: 'user', seq, text });
  it('会話に出た文（声の印は剥がす）は、出た数だけ古い方から外す', () => {
    expect(unseen(['a', 'b', 'a'], [u(1, 'a'), u(2, '[voice] b')])).toEqual(['a']);
    expect(unseen([], [u(1, 'a')])).toEqual([]);
    expect(unseen(['c'], [u(1, '[hangar] c')])).toEqual(['c']);
  });
});
