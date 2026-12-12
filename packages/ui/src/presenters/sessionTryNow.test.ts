import { describe, expect, it } from 'vitest';
import { translator, type SessionStateDto } from '@agent-hangar/shared';
import { sessionActions, tryNowOf, type ActionFacts } from './session.ts';

const ja = translator('ja');
const base: ActionFacts = { run: null, live: null, lock: null, remoteOnly: false, hasTranscript: true, canResume: true, canResumeHere: false, outsideOpen: null, canPromote: false, gone: null, summaryPending: false, summaryError: null, fromScratch: false, noRoot: null, newerElsewhere: false };
const lock = { deviceName: 'Windows', stale: false, heartbeat: '', label: '' };

describe('Paused の会話画面の「今すぐ試す」', () => {
  it('この PC で最後に動いた Paused の会話は、主の操作が今すぐ試すになり、再開はメニューの先頭へ移る', () => {
    const a = sessionActions({ ...base, tryNow: { device: null, phase: null } }, ja);
    expect(a.primary).toMatchObject({ id: 'tryNow', label: '今すぐ試す', device: null, disabled: null });
    expect(a.menu[0]?.id).toBe('resume');
  });
  it('別の PC で最後に動いた会話は、行き先の PC の名前を主の操作に持ち、この PC で再開はメニューの先頭へ移る', () => {
    const a = sessionActions({ ...base, remoteOnly: true, canResume: false, canResumeHere: true, tryNow: { device: 'Windows', phase: null } }, ja);
    expect(a.primary).toMatchObject({ id: 'tryNow', device: 'Windows' });
    expect(a.menu[0]?.id).toBe('resumeHere');
  });
  it('送信中は押せず、回る印を付ける。失敗のあとはもう一度試す', () => {
    expect(sessionActions({ ...base, tryNow: { device: null, phase: 'sending' } }, ja).primary).toMatchObject({ id: 'tryNow', label: '送信中', spin: true });
    expect(sessionActions({ ...base, tryNow: { device: null, phase: 'sending' } }, ja).primary.disabled).not.toBeNull();
    expect(sessionActions({ ...base, tryNow: { device: null, phase: 'failed' } }, ja).primary).toMatchObject({ id: 'tryNow', label: 'もう一度試す', disabled: null });
  });
  it('ほかの PC で実行中（生きたロック）と、この PC で作業中のときは出さない', () => {
    expect(sessionActions({ ...base, lock, canResume: false, canResumeHere: true, tryNow: { device: 'Windows', phase: null } }, ja).primary.id).toBe('resumeHere');
    expect(sessionActions({ ...base, live: 'running', tryNow: { device: null, phase: null } }, ja).primary.id).toBe('openEditor');
  });
  it('この PC で待機中（idle）の会話は、今すぐ試すを主にし、エディタで開くはメニューの先頭へ移る', () => {
    const a = sessionActions({ ...base, live: 'idle', run: { alive: true } as ActionFacts['run'], tryNow: { device: null, phase: null } }, ja);
    expect(a.primary).toMatchObject({ id: 'tryNow', device: null });
    expect(a.menu[0]?.id).toBe('openEditor');
    expect(a.menu.map((m) => m.id)).toContain('stop');
  });
  it('途絶えたロックの会話は、今すぐ試すを出す', () => {
    expect(sessionActions({ ...base, lock: { ...lock, stale: true }, canResume: false, canResumeHere: true, tryNow: { device: 'Windows', phase: null } }, ja).primary.id).toBe('tryNow');
  });
});

describe('tryNowOf', () => {
  const devices = [{ id: 'd-win', name: 'Windows' }];
  const st = (status: SessionStateDto['status']): SessionStateDto => ({ status, setAt: 100, note: null, returnOn: null, returnTime: null, setBy: null, candidate: null });
  const paused: { id: string; state: SessionStateDto | null; lastDevice: string | null } = { id: 's1', state: st('paused'), lastDevice: null };
  it('Paused でなければ null', () => {
    expect(tryNowOf({ ...paused, state: null }, devices, [])).toBeNull();
    expect(tryNowOf({ ...paused, state: st('done') }, devices, [])).toBeNull();
  });
  it('最後に動いた PC の名前を devices から引く。引けなければ null', () => {
    expect(tryNowOf({ ...paused, lastDevice: 'd-win' }, devices, [])).toEqual({ device: 'Windows', phase: null });
    expect(tryNowOf({ ...paused, lastDevice: 'd-gone' }, devices, [])).toEqual({ device: null, phase: null });
    expect(tryNowOf(paused, devices, [])).toEqual({ device: null, phase: null });
  });
  it('送信の状態は、同じ Paused（setAt）に対するものだけを使う', () => {
    const tn = (pausedAt: number, phase: 'sending' | 'sent' | 'failed') => ({ sessionId: 's1', pausedAt, phase, device: null, message: null, cardClosed: false });
    expect(tryNowOf(paused, devices, [tn(100, 'sending')])?.phase).toBe('sending');
    expect(tryNowOf(paused, devices, [tn(50, 'failed')])?.phase).toBeNull();
  });
});
