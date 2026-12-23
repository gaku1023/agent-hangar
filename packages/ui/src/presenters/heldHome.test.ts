import { translator, type HeldAskDto } from '@agent-hangar/shared';
import { describe, expect, it } from 'vitest';
import { initialState } from '../mediator/transition.ts';
import { initialStore } from '../store/store.ts';
import { sessionDto } from '../test/sessionDto.ts';
import { presentHome, presentHomeBand, type AttentionCard, type HeldCard } from './home.ts';

const ja = translator('ja');
const NOW = Date.parse('2026-11-30T12:00:00Z');
const waiting = (id: string): AttentionCard => ({ id, name: `待ち ${id}`, projectName: 'alpha', waited: '12分', question: '削除してよいですか', answer: 'terminal' });
const held = (id: string, over: Partial<HeldCard> = {}): HeldCard => ({
  id, sessionId: `s-${id}`, name: `仮 ${id}`, projectName: 'alpha', age: '12 分',
  review: { id, sessionId: `s-${id}`, context: '背景の説明', questions: [{ header: '並び', question: '既定の並びは？', options: [{ label: '一致順', description: '今のまま' }, { label: '新しい順', description: null }], chosen: '一致順' }] },
  ...over,
});
const none = { attention: [], returning: [], running: [], confirm: [], unread: [] };

describe('要対応の中の、仮に進んだ質問（U3）', () => {
  it('答え待ちが上、仮に進んだものが下。仮の先頭の行だけが区切りを持つ', () => {
    const band = presentHomeBand({ ...none, attention: [waiting('a')], held: [held('h1'), held('h2')] }, ja);
    const rows = band.groups[0]!.rows;
    expect(rows.map((r) => r.key)).toEqual(['wait:a', 'held:h1', 'held:h2']);
    expect(rows.map((r) => r.divider === true)).toEqual([false, true, false]);
  });
  it('答え待ちが無ければ区切りは出さない', () => {
    const rows = presentHomeBand({ ...none, held: [held('h1')] }, ja).groups[0]!.rows;
    expect(rows[0]!.divider).toBeUndefined();
  });
  it('件数に含める', () => {
    const band = presentHomeBand({ ...none, attention: [waiting('a')], held: [held('h1'), held('h2')] }, ja);
    expect(band.groups[0]!.count).toBe(3);
  });
  it('行は紫の印、問い、仮の答え、経過、「このまま」「見直す」（行の下のカードを開閉する）を持つ', () => {
    const row = presentHomeBand({ ...none, held: [held('h1')] }, ja).groups[0]!.rows[0]!;
    expect(row.lead).toEqual({ kind: 'held' });
    expect(row.name).toBe('仮 h1');
    expect(row.text).toBe('既定の並びは？');
    expect(row.trail).toEqual([{ text: '12 分' }]);
    expect(row.open).toEqual({ type: 'session.open', id: 's-h1' });
    expect(row.answers).toEqual(['一致順']);
    expect(row.actions).toHaveLength(2);
    expect(row.actions[0]).toMatchObject({ id: 'keep', label: 'このまま', keep: true, send: { type: 'heldAsk.resolve', id: 'h1', body: { action: 'keep' } } });
    expect(row.actions[1]).toMatchObject({ id: 'review', label: '見直す', reveal: 'held' });
    expect(row.heldCard).toEqual(held('h1').review);
  });
  it('複数の問いは、仮の答えを全部出す', () => {
    const q = held('h1').review.questions[0]!;
    const row = presentHomeBand({ ...none, held: [held('h1', { review: { ...held('h1').review, questions: [q, { ...q, chosen: '新しい順' }] } })] }, ja).groups[0]!.rows[0]!;
    expect(row.answers).toEqual(['一致順', '新しい順']);
  });
  it('仮の答えが決まっていない問いが 1 つでもあれば、答えを出さず「回答しない」にする', () => {
    const q = held('h1').review.questions[0]!;
    const row = presentHomeBand({ ...none, held: [held('h1', { review: { ...held('h1').review, questions: [q, { ...q, chosen: null }] } })] }, ja).groups[0]!.rows[0]!;
    expect(row.answers).toBeUndefined();
    expect(row.actions.map((a) => a.id)).toEqual(['skip', 'review']);
    expect(row.actions[0]).toMatchObject({ label: '回答しない', keep: true, send: { type: 'heldAsk.resolve', id: 'h1', body: { action: 'keep' } } });
  });
});

describe('presentHome の held（Store の仮に進んだ質問から）', () => {
  const dto: HeldAskDto = { id: 'h1', sessionId: 's1', deviceId: 'd', questions: [{ question: 'Q', header: null, options: [{ label: 'A', description: null }, { label: 'B', description: null }], chosen: 'A' }], context: '直前の説明', by: 'away', at: NOW - 12 * 60_000 };
  it('会話の名前と経過を添え、新しい順でなく古い順（待たせた順）に並べる', () => {
    const store = initialStore();
    store.bootstrapped = true;
    store.sessions = { s1: sessionDto({ id: 's1', providerSessionId: 'u1', name: '検索の並び替え', cwd: '/w', startedAt: 1, lastActivityAt: 1 }) };
    store.heldAsks = [{ ...dto, id: 'h2', at: NOW - 60_000 }, dto];
    const h = presentHome(initialState(), store, NOW).held!;
    expect(h.map((x) => x.id)).toEqual(['h1', 'h2']);
    expect(h[0]).toMatchObject({ sessionId: 's1', name: '検索の並び替え', age: '12 分', review: { context: '直前の説明', questions: [{ question: 'Q', chosen: 'A' }] } });
  });
  it('会話が Store に無くても、名前なしで出す', () => {
    const store = initialStore();
    store.heldAsks = [dto];
    expect(presentHome(initialState(), store, NOW).held![0]!.name).toBe('（名前なし）');
  });
});
