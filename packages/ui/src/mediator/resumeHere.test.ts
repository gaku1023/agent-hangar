import { describe, expect, it } from 'vitest';
import { TAKEOVER_TIMEOUT_MS, type ResumeHerePlanDto, type TakeoverDto } from '@agent-hangar/shared';
import { initialStore, type Store } from '../store/store.ts';
import { initialState, transition, type State } from './transition.ts';
import type { Input, TakeoverRun } from './types.ts';

// ほかの PC で動いている会話を、停止を頼んでから引き継ぐ流れ（確認を閉じて右下のカードに移り、裏で進む）。

const action = (a: Extract<Input, { kind: 'action' }>['action']): Input => ({ kind: 'action', action: a });
const server = (event: Extract<Input, { kind: 'server' }>['event']): Input => ({ kind: 'server', event });
const store: Store = initialStore();

const plan: ResumeHerePlanDto = {
  sessionId: 's1',
  from: { deviceName: 'pc-b', platform: 'win32', path: 'D:\\src\\notes-app', lastAt: 1 },
  to: { deviceName: 'pc-a', platform: 'darwin', path: '/Users/me/src/notes-app' },
  replace: null,
  lock: { deviceName: 'pc-b', stale: false, heartbeatAt: 1 },
};
const dto: TakeoverDto = { sessionId: 's1', deviceName: 'pc-b', stage: 'waiting', startedAt: 1_000, deadline: 1_000 + TAKEOVER_TIMEOUT_MS };
const withResumeHereConfirm: State = { ...initialState(), overlay: { kind: 'confirm', confirm: { kind: 'resumeHere', sessionId: 's1', plan } } };
const run = (over: Partial<TakeoverRun> = {}): TakeoverRun => ({ sessionId: 's1', plan, takeover: dto, phase: 'waiting', ...over });
const waiting: State = { ...initialState(), takeovers: [run()] };
const timedOut: State = { ...initialState(), takeovers: [run({ takeover: { ...dto, stage: 'timeout' } })] };
const runtime = (event: Extract<Input, { kind: 'runtime' }>['event']): Input => ({ kind: 'runtime', event });

describe('引き継ぎの流れ（takeover）', () => {
  it('確認から始めると、確認を閉じてカードに移り、頼みを送る', () => {
    const r = transition(withResumeHereConfirm, store, action({ type: 'session.takeover.start', id: 's1', force: false }));
    expect(r.state.overlay).toEqual({ kind: 'none' });
    expect(r.state.takeovers).toEqual([run({ takeover: null })]);
    expect(r.effects).toEqual([{ kind: 'api.takeoverStart', sessionId: 's1', force: false }]);
  });
  it('同じ会話の古いカードは置き換える', () => {
    const old: State = { ...withResumeHereConfirm, takeovers: [run({ phase: 'done' }), run({ sessionId: 's9' })] };
    const r = transition(old, store, action({ type: 'session.takeover.start', id: 's1', force: false }));
    expect(r.state.takeovers.map((x) => [x.sessionId, x.phase])).toEqual([['s9', 'waiting'], ['s1', 'waiting']]);
  });
  it('出ている確認がその会話のものでなく、カードも無ければ、何もしない', () => {
    const other: State = { ...initialState(), overlay: { kind: 'confirm', confirm: { kind: 'resumeHere', sessionId: 's2', plan: { ...plan, sessionId: 's2' } } } };
    const r = transition(other, store, action({ type: 'session.takeover.start', id: 's1', force: false }));
    expect(r.state).toBe(other);
    expect(r.effects).toEqual([]);
  });
  it('途中の知らせはカードの段を差し替える', () => {
    const r = transition(waiting, store, server({ type: 'takeover.update', takeover: { ...dto, stage: 'receiving' } }));
    expect(r.state.takeovers).toEqual([run({ takeover: { ...dto, stage: 'receiving' } })]);
    expect(r.effects).toEqual([]);
  });
  it('ready が到着したら再開に入る（カードは残り、会話の画面へは移さない）', () => {
    const r = transition(waiting, store, server({ type: 'takeover.update', takeover: { ...dto, stage: 'ready' } }));
    expect(r.state.takeovers).toEqual([run({ phase: 'resuming', takeover: { ...dto, stage: 'ready' } })]);
    expect(r.state.launch).toEqual({ kind: 'submitting' });
    expect(r.effects).toEqual([{ kind: 'api.resumeHere', sessionId: 's1', overwrite: false }]);
  });
  it('この PC のトランスクリプトを置き換える会話は、再開に上書きを付ける', () => {
    const replacing: State = { ...initialState(), takeovers: [run({ plan: { ...plan, replace: { kind: 'ahead', localSize: 1, remoteSize: 2 } } })] };
    const r = transition(replacing, store, server({ type: 'takeover.update', takeover: { ...dto, stage: 'ready' } }));
    expect(r.effects).toEqual([{ kind: 'api.resumeHere', sessionId: 's1', overwrite: true }]);
  });
  it('ほかの会話の知らせと、カードが無いときの知らせは無視する', () => {
    const other = transition(waiting, store, server({ type: 'takeover.update', takeover: { ...dto, sessionId: 's2', stage: 'ready' } }));
    expect(other.state).toBe(waiting);
    expect(other.effects).toEqual([]);
    const none = transition(initialState(), store, server({ type: 'takeover.update', takeover: { ...dto, stage: 'ready' } }));
    expect(none.state.launch).toEqual({ kind: 'idle' });
    expect(none.effects).toEqual([]);
    const before = transition(withResumeHereConfirm, store, server({ type: 'takeover.update', takeover: { ...dto, stage: 'ready' } }));
    expect(before.state).toBe(withResumeHereConfirm);
    // 再開に入ったあとの知らせは、もう受けない。
    const resuming: State = { ...initialState(), takeovers: [run({ phase: 'resuming' })] };
    expect(transition(resuming, store, server({ type: 'takeover.update', takeover: { ...dto, stage: 'ready' } })).effects).toEqual([]);
  });
  it('取り下げの知らせはカードを外す', () => {
    const r = transition(waiting, store, server({ type: 'takeover.update', takeover: { ...dto, stage: 'cancelled' } }));
    expect(r.state.takeovers).toEqual([]);
    expect(r.effects).toEqual([]);
  });
  it('取り消すとカードを外して取り下げを送る', () => {
    const r = transition(waiting, store, action({ type: 'session.takeover.cancel', id: 's1' }));
    expect(r.state.takeovers).toEqual([]);
    expect(r.effects).toEqual([{ kind: 'api.takeoverCancel', sessionId: 's1' }]);
  });
  it('「もう少し待つ」は延長を頼み、カードはそのまま', () => {
    const r = transition(timedOut, store, action({ type: 'session.takeover.extend', id: 's1' }));
    expect(r.state.takeovers).toEqual(timedOut.takeovers);
    expect(r.effects).toEqual([{ kind: 'api.takeoverExtend', sessionId: 's1' }]);
  });
  it('返事がないカードの「このまま引き継ぐ」は force: true で送り、カードはそのまま', () => {
    const r = transition(timedOut, store, action({ type: 'session.takeover.start', id: 's1', force: true }));
    expect(r.state.takeovers).toEqual(timedOut.takeovers);
    expect(r.effects).toEqual([{ kind: 'api.takeoverStart', sessionId: 's1', force: true }]);
  });
  it('延長のあと、待ちに戻った知らせで返事がないカードが進行中に戻る', () => {
    const r = transition(timedOut, store, server({ type: 'takeover.update', takeover: { ...dto, stage: 'waiting', deadline: dto.deadline + TAKEOVER_TIMEOUT_MS } }));
    expect(r.state.takeovers[0]?.takeover?.stage).toBe('waiting');
  });
  it('overlay.close は、カードを取り消さない', () => {
    const r = transition(waiting, store, action({ type: 'overlay.close' }));
    expect(r.state.takeovers).toEqual(waiting.takeovers);
    expect(r.effects).toEqual([]);
  });
  it('takeover.dismiss は済んだカードだけを外す', () => {
    const done: State = { ...initialState(), takeovers: [run({ phase: 'done' })] };
    expect(transition(done, store, action({ type: 'takeover.dismiss', sessionId: 's1' })).state.takeovers).toEqual([]);
    expect(transition(waiting, store, action({ type: 'takeover.dismiss', sessionId: 's1' })).state.takeovers).toEqual(waiting.takeovers);
  });
  it('カードがある間は、同じ会話の「この PC で再開」を取りに行かない', () => {
    const r = transition(waiting, store, action({ type: 'session.resumeHere.open', id: 's1' }));
    expect(r.effects).toEqual([]);
    expect(transition(initialState(), store, action({ type: 'session.resumeHere.open', id: 's1' })).effects).toEqual([{ kind: 'api.resumeHerePlan', sessionId: 's1' }]);
  });
  it('済んだカードが残っていても、次の「この PC で再開」は止めない', () => {
    const done: State = { ...initialState(), takeovers: [run({ phase: 'done' })] };
    expect(transition(done, store, action({ type: 'session.resumeHere.open', id: 's1' })).effects).toEqual([{ kind: 'api.resumeHerePlan', sessionId: 's1' }]);
  });
});

// 再開が終わっても画面は移さない。利用者は別の画面にいるので、カードの「開く」で知らせる。
describe('引き継ぎの再開が終わったとき', () => {
  const resuming: State = { ...initialState(), launch: { kind: 'submitting' }, takeovers: [run({ phase: 'resuming' })] };
  it('会話の画面を見ていなければ、移さずカードを done にする', () => {
    const r = transition(resuming, store, runtime({ type: 'launch.done', sessionId: 's1', runId: 'r1' }));
    expect(r.state.takeovers).toEqual([run({ phase: 'done' })]);
    expect(r.state.launch).toEqual({ kind: 'idle' });
    expect(r.effects.filter((e) => e.kind === 'navigate')).toEqual([]);
  });
  it('その会話の画面を見ていれば、カードを外すだけ', () => {
    const viewing: State = { ...resuming, screen: { name: 'session', id: 's1' } };
    const r = transition(viewing, store, runtime({ type: 'launch.done', sessionId: 's1', runId: 'r1' }));
    expect(r.state.takeovers).toEqual([]);
    expect(r.effects.filter((e) => e.kind === 'navigate')).toEqual([]);
  });
  it('引き継ぎでない再開は、今までどおり会話の画面へ移す', () => {
    const plain: State = { ...initialState(), launch: { kind: 'submitting' } };
    const r = transition(plain, store, runtime({ type: 'launch.done', sessionId: 's1', runId: 'r1' }));
    expect(r.effects).toContainEqual({ kind: 'navigate', route: { name: 'session', id: 's1' } });
  });
  it('失敗したら再開中のカードを外す', () => {
    const r = transition(resuming, store, runtime({ type: 'launch.failed', message: 'x' }));
    expect(r.state.takeovers).toEqual([]);
  });
  it('上書きの確認（409）が出たら、カードを外して通常の再開に戻す', () => {
    const r = transition(resuming, store, runtime({ type: 'api.conflict', kind: 'resumeHere', sessionId: 's1', localSize: 1, remoteSize: 2 } as never));
    expect(r.state.takeovers).toEqual([]);
    expect(r.state.overlay).toMatchObject({ kind: 'confirm', confirm: { kind: 'overwriteTranscript' } });
  });
});
