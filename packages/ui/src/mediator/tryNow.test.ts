import type { SessionDto } from '@agent-hangar/shared';
import { describe, expect, it } from 'vitest';
import { initialStore, type Store } from '../store/store.ts';
import { initialState, transition } from './transition.ts';
import type { Input, State } from './types.ts';

const session = (id: string): SessionDto => ({ id, state: { status: 'paused', setAt: 100 } }) as unknown as SessionDto;
const store: Store = { ...initialStore(), sessions: { a: session('a'), b: session('b') } };
const run = (state: State, input: Input) => transition(state, store, input);
const press = (state: State, id = 'a') => run(state, { kind: 'action', action: { type: 'session.tryNow', id } });
const done = (state: State, sessionId = 'a', device?: string) => run(state, { kind: 'runtime', event: { type: 'tryNow.done', sessionId, ...(device ? { device } : {}) } });
const failed = (state: State, sessionId = 'a') => run(state, { kind: 'runtime', event: { type: 'tryNow.failed', sessionId, message: '理由' } });
const dismiss = (state: State, sessionId = 'a') => run(state, { kind: 'action', action: { type: 'tryNow.dismiss', sessionId } });

describe('今すぐ試す', () => {
  it('押すと画面を移さず送信中にして、送信を頼む。押した時点の Paused の時刻を覚える', () => {
    const before = initialState();
    const r = press(before);
    expect(r.effects).toEqual([{ kind: 'api.tryNow', sessionId: 'a' }]);
    expect(r.state.screen).toBe(before.screen);
    expect(r.state.tryNows).toEqual([{ sessionId: 'a', pausedAt: 100, phase: 'sending', device: null, message: null, cardClosed: false }]);
  });
  it('送信中にもう一度押しても、二度は頼まない', () => {
    const a = press(initialState()).state;
    const r = press(a);
    expect(r.effects).toEqual([]);
    expect(r.state.tryNows).toHaveLength(1);
  });
  it('成功したら送信済みにし、別の PC の名前を覚える', () => {
    const s = done(press(initialState()).state, 'a', 'Windows').state;
    expect(s.tryNows[0]).toMatchObject({ phase: 'sent', device: 'Windows' });
  });
  it('失敗したら理由を覚える。エラーのトーストは積まない', () => {
    const s = failed(press(initialState()).state).state;
    expect(s.tryNows[0]).toMatchObject({ phase: 'failed', message: '理由' });
    expect(s.toasts).toEqual([]);
  });
  it('閉じるとカードだけを下げる。送信中は閉じられない', () => {
    const sending = press(initialState()).state;
    expect(dismiss(sending).state.tryNows[0]!.cardClosed).toBe(false);
    expect(dismiss(failed(sending).state).state.tryNows[0]).toMatchObject({ phase: 'failed', cardClosed: true });
    expect(dismiss(done(sending).state).state.tryNows[0]).toMatchObject({ phase: 'sent', cardClosed: true });
  });
  it('失敗のあとに押すと、送り直す', () => {
    const r = press(dismiss(failed(press(initialState()).state).state).state);
    expect(r.effects).toEqual([{ kind: 'api.tryNow', sessionId: 'a' }]);
    expect(r.state.tryNows).toEqual([expect.objectContaining({ phase: 'sending', message: null, cardClosed: false })]);
  });
  it('会話ごとに別々に持つ', () => {
    const s = failed(press(press(initialState(), 'a').state, 'b').state, 'b').state;
    expect(s.tryNows.map((t) => [t.sessionId, t.phase])).toEqual([['a', 'sending'], ['b', 'failed']]);
  });
});
