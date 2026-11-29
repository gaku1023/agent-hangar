import { describe, expect, it } from 'vitest';
import type { ProjectDto, SessionDto, SessionStateDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { initialStore, type Store } from '../store/store.ts';
import { presentHome, presentHomeScreen } from './home.ts';
import { presentProjects } from './projects.ts';
import { presentSessionList } from './sessions.ts';
import { sessionDto } from '../test/sessionDto.ts';

/** 精算の導入後は会話の状態の提案が溜まらない。古い提案が DB に残っていても、画面は提案を数えず、出さず、壊れない。 */
const NOW = new Date(2026, 9, 2, 9, 0).getTime();
const H = 3_600_000;
const project = (id: string): ProjectDto => ({ id, name: id, status: 'active', isScratch: false, path: `/w/${id}`, resolved: true, lastActivityAt: NOW, runningCount: 0, openTodoCount: 0, updatedAt: 1 });
const old = (status: 'paused' | 'done'): SessionStateDto => ({ status: null, note: null, returnOn: null, returnTime: null, setBy: null, setAt: null, candidate: { status, note: '直した', returnOn: status === 'paused' ? '2026-10-03' : null, returnTime: null, source: 'in_session', at: NOW - H } });
const dto = (id: string, over: Partial<SessionDto> = {}): SessionDto => sessionDto({ id, providerSessionId: 'u' + id, projectId: 'alpha', name: id, cwd: '/w/alpha', firstPrompt: 'first', startedAt: NOW - 4 * H, lastActivityAt: NOW - 3 * H, hasTranscript: true, stats: { turns: 2, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: null }, ...over });
function leftover(): Store {
  const s = initialStore();
  s.bootstrapped = true;
  s.projects = { alpha: project('alpha') };
  s.sessions = { d1: dto('d1', { state: old('done') }), p1: dto('p1', { state: old('paused') }) };
  s.todos = { t1: { id: 't1', projectId: 'alpha', text: 'x', done: false, position: 0, sessionId: null, updatedAt: 1, candidate: { sessionId: null, note: null, at: NOW - H }, suggestion: null } };
  return s;
}

describe('会話の状態の提案を画面から外す', () => {
  it('ホームの確認待ちには TODO の完了の候補だけが並ぶ', () => {
    expect(presentHome(initialState(), leftover(), NOW).confirm.map((c) => c.kind)).toEqual(['todo']);
  });
  it('ホームの確認待ちの一括の操作は、会話の id を持たない', () => {
    const band = presentHomeScreen(initialState(), leftover(), NOW).band;
    const g = band.groups.find((x) => x.id === 'pending')!;
    expect(g.count).toBe(1);
    for (const a of g.headActions!) expect(a.send).toMatchObject({ type: 'pending.resolve', sessionIds: [] });
  });
  it('プロジェクトの「いま」の確認待ちは TODO の候補だけを数える', () => {
    const p = presentProjects(initialState(), leftover(), NOW, '', false);
    expect(p.sections[0]!.rows[0]!.now.find((n) => n.kind === 'pending')?.text).toBe('確認待ち 1');
  });
  it('一覧に「確認待ち」のタブは無く、行は提案を持たない', () => {
    const list = presentSessionList({ ...initialState(), screen: { name: 'home' } }, leftover(), NOW);
    expect(list.tabs.map((t) => t.tab)).toEqual(['all', 'active', 'paused', 'done', 'archived']);
    for (const r of list.rows) expect(r).not.toHaveProperty('candidate');
  });
});
