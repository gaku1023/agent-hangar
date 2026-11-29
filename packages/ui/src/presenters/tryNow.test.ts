import { translator, type SessionDto } from '@agent-hangar/shared';
import { describe, expect, it } from 'vitest';
import { initialState } from '../mediator/transition.ts';
import type { State, TryNow } from '../mediator/types.ts';
import { initialStore, type Store } from '../store/store.ts';
import { presentHome, presentHomeBand } from './home.ts';
import { presentToasts } from './toasts.ts';

const NOW = new Date(2026, 9, 2, 12, 0).getTime();
const session = (over: Record<string, unknown> = {}): SessionDto => ({
  id: 'a', name: '名前 a', projectId: null, live: null, lastActivityAt: NOW, aliveRunId: null,
  state: { status: 'paused', note: '理由', returnOn: '2026-10-02', returnTime: null, setAt: 100 }, ...over,
}) as unknown as SessionDto;
const storeOf = (s: SessionDto): Store => ({ ...initialStore(), sessions: { [s.id]: s } });
const entry = (over: Partial<TryNow> = {}): TryNow => ({ sessionId: 'a', pausedAt: 100, phase: 'sending', device: null, message: null, cardClosed: false, ...over });
const stateOf = (e: TryNow): State => ({ ...initialState(), tryNows: [e] });
const rows = (e: TryNow, s = session()) => presentHomeBand(presentHome(stateOf(e), storeOf(s), NOW), translator('ja')).groups[0]!.rows.filter((r) => r.key === 'return:a');

describe('今すぐ試すの行', () => {
  it('押しても会話は開かない', () => {
    const row = presentHomeBand(presentHome(initialState(), storeOf(session()), NOW), translator('ja')).groups[0]!.rows[0]!;
    expect(row.actions[0]!.send).toEqual({ type: 'session.tryNow', id: 'a' });
    expect(row.actions[0]).not.toHaveProperty('then');
  });
  it('送信中は、ボタンを「送信中」にして押せなくする', () => {
    expect(rows(entry())[0]!.actions[0]).toMatchObject({ label: '送信中', disabled: true, spin: true });
  });
  it('送信中は、再開した会話が作業中になっても行を残す', () => {
    expect(rows(entry(), session({ live: 'busy', aliveRunId: 'r1' }))).toHaveLength(1);
  });
  it('失敗した行は、赤い印と「もう一度試す」にする。カードを閉じても残る', () => {
    const row = rows(entry({ phase: 'failed', message: 'x', cardClosed: true }))[0]!;
    expect(row.failed).toBe(true);
    expect(row.actions[0]).toMatchObject({ label: 'もう一度試す', send: { type: 'session.tryNow', id: 'a' } });
  });
  it('成功した行は消す（別の PC に頼んで、状態の同期が遅れていても）', () => {
    expect(rows(entry({ phase: 'sent', cardClosed: true }))).toEqual([]);
  });
  it('そのあと Paused を付け直したら、前の結果は効かない', () => {
    const again = session({ state: { status: 'paused', note: '理由', returnOn: '2026-10-02', returnTime: null, setAt: 200 } });
    expect(rows(entry({ phase: 'sent' }), again)[0]!.actions[0]!.label).toBe('今すぐ試す');
    expect(rows(entry({ phase: 'failed' }), again)[0]!.failed).toBeUndefined();
  });
});

describe('今すぐ試すのカード', () => {
  const cards = (e: TryNow) => presentToasts(stateOf(e), storeOf(session()), NOW).tryNows;
  it('会話の名前とプロジェクトを出す。別の PC なら PC の名前を続ける', () => {
    expect(cards(entry())).toEqual([{ sessionId: 'a', phase: 'sending', name: '名前 a', where: '未分類', message: null }]);
    expect(cards(entry({ phase: 'sent', device: 'Windows' }))![0]!.where).toBe('未分類 · Windows');
  });
  it('閉じたカードは出さない', () => {
    expect(cards(entry({ phase: 'failed', cardClosed: true }))).toEqual([]);
  });
});
