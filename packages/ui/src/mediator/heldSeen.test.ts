import { describe, expect, it } from 'vitest';
import type { HeldAskDto } from '@agent-hangar/shared';
import { initialState } from './transition.ts';
import { initialStore, type Store } from '../store/store.ts';
import { HELD_SEEN_KEY, heldSeenStep, heldUnseen, readHeldSeen } from './heldSeen.ts';
import type { State } from './types.ts';

// 仮に進んだ質問の紫は、その会話を開いたら消す。見た質問の id を覚え、localStorage にも残す。

const held = (sessionId: string, id: string): HeldAskDto => ({ id, sessionId, deviceId: 'd1', questions: [], context: null, by: 'away', at: 1 });
const storeWith = (asks: HeldAskDto[]): Store => ({ ...initialStore(), heldAsks: asks });
const onSession = (id: string, seen: string[] = []): State => ({ ...initialState(), screen: { name: 'session', id } as State['screen'], heldSeen: seen });

describe('heldSeen', () => {
  it('開いている会話の質問を見たことにして保存する', () => {
    const r = heldSeenStep(onSession('a'), storeWith([held('a', 'h1'), held('b', 'h2')]));
    expect(r.state.heldSeen).toEqual(['h1']);
    expect(r.effects).toEqual([{ kind: 'storage.save', key: HELD_SEEN_KEY, value: ['h1'] }]);
  });
  it('見た質問だけなら何もしない', () => {
    const s = onSession('a', ['h1']);
    const r = heldSeenStep(s, storeWith([held('a', 'h1')]));
    expect(r.state).toBe(s);
    expect(r.effects).toEqual([]);
  });
  it('足すときに、もう無い質問の id を外す', () => {
    const r = heldSeenStep(onSession('a', ['old']), storeWith([held('a', 'h1')]));
    expect(r.state.heldSeen).toEqual(['h1']);
  });
  it('会話の画面でなければ何もしない', () => {
    const s = { ...initialState(), screen: { name: 'home' } as State['screen'] };
    expect(heldSeenStep(s, storeWith([held('a', 'h1')])).state).toBe(s);
  });
  it('heldUnseen は、見ていない質問を持ち、開いていない会話の id', () => {
    const store = storeWith([held('a', 'h1'), held('b', 'h2'), held('c', 'h3')]);
    expect([...heldUnseen(onSession('c', ['h1']), store)]).toEqual(['b']);
  });
  it('保存した値は文字列の並びだけ読む', () => {
    expect(readHeldSeen(['a', 1, null, 'b'])).toEqual(['a', 'b']);
    expect(readHeldSeen('x')).toEqual([]);
  });
});
