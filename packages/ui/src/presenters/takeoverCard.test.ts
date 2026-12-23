import { describe, expect, it } from 'vitest';
import { TAKEOVER_TIMEOUT_MS, translator, type ResumeHerePlanDto, type TakeoverDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import type { TakeoverRun } from '../mediator/types.ts';
import { initialStore } from '../store/store.ts';
import { sessionDto } from '../test/sessionDto.ts';
import { presentToasts } from './toasts.ts';

const ja = translator('ja');
const plan: ResumeHerePlanDto = {
  sessionId: 's1',
  from: { deviceName: 'pc-b', platform: 'win32', path: 'D:\\src\\notes-app', lastAt: 1 },
  to: { deviceName: 'pc-a', platform: 'darwin', path: '/Users/me/src/notes-app' },
  replace: null,
  lock: { deviceName: 'pc-b', stale: false, heartbeatAt: 1 },
};
const dto: TakeoverDto = { sessionId: 's1', deviceName: 'pc-b', stage: 'asking', startedAt: 1_000, deadline: 1_000 + TAKEOVER_TIMEOUT_MS };
const cardsOf = (run: Partial<TakeoverRun>) => {
  const store = { ...initialStore(), sessions: { s1: sessionDto({ id: 's1', name: '会話の名前' }) } };
  const state = { ...initialState(), takeovers: [{ sessionId: 's1', plan, takeover: dto, phase: 'waiting' as const, ...run }] };
  return presentToasts(state, store, Date.now()).takeovers!;
};

describe('引き継ぎのカード（presentToasts の takeovers）', () => {
  it('waiting は待ちの段の 1 行と経過秒、線の時刻を出す', () => {
    const [c] = cardsOf({ takeover: { ...dto, stage: 'waiting' } });
    expect(c).toMatchObject({ kind: 'progress', name: '会話の名前', title: 'pc-b から引き継いでいます', line: 'pc-b が停止するのを待っています', elapsed: true, startedAt: 1_000, deadline: 1_000 + TAKEOVER_TIMEOUT_MS, strong: null });
  });
  it('asking と応答待ち（null）は 1 段目、receiving は 3 段目、ready は 4 段目。待ち以外は経過秒を出さない', () => {
    expect(cardsOf({ takeover: dto })[0]).toMatchObject({ line: '停止を要求しました', elapsed: false });
    // 名前はロックの所有者から読み、時刻が無い間は線を出さない。
    expect(cardsOf({ takeover: null })[0]).toMatchObject({ title: 'pc-b から引き継いでいます', line: '停止を要求しました', startedAt: 0, deadline: 0 });
    expect(cardsOf({ takeover: { ...dto, stage: 'receiving' } })[0]!.line).toBe('最新のトランスクリプトを受信');
    expect(cardsOf({ takeover: { ...dto, stage: 'ready' }, phase: 'resuming' })[0]!.line).toBe('この PC で再開する');
  });
  it('再開に入った後は取り消せない（取り下げが force の頼みまで消すため）', () => {
    expect(cardsOf({ takeover: dto })[0]!.cancellable).toBe(true);
    expect(cardsOf({ takeover: { ...dto, stage: 'timeout' } })[0]!.cancellable).toBe(true);
    expect(cardsOf({ takeover: { ...dto, stage: 'ready' }, phase: 'resuming' })[0]!.cancellable).toBe(false);
  });
  it('timeout は警告の 1 文だけを出す', () => {
    expect(cardsOf({ takeover: { ...dto, stage: 'timeout' } })[0]).toMatchObject({ kind: 'timeout', title: 'pc-b から応答がありません', line: null, strong: 'このまま引き継ぐと、会話が分かれることがあります' });
  });
  it('done は完了の見出しだけを出す', () => {
    expect(cardsOf({ phase: 'done' })[0]).toMatchObject({ kind: 'done', title: 'この PC で再開しました', line: null, strong: null });
    expect(ja('confirm.takeover.doneTitle')).toBe('この PC で再開しました');
  });
});
