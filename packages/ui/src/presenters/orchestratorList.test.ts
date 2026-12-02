import { describe, expect, it } from 'vitest';
import type { ProjectDto, SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { applySearch, initialStore, type Store } from '../store/store.ts';
import { presentSessionList } from './sessions.ts';
import { sessionDto } from '../test/sessionDto.ts';

// 統括の会話（SessionDto.role が orchestrator）は、サイドバーとホームの集計と同じく、「すべて」の表にも出さない。
// 検索で当たったときは、ほかの会話と同じく行に出す（会話の画面へ直接移れるように）。

const NOW = new Date(2026, 11, 2, 9, 0).getTime();
const H = 3_600_000;
const project = (id: string): ProjectDto => ({ id, name: id, status: 'active', isScratch: false, path: `/w/${id}`, resolved: true, lastActivityAt: NOW, runningCount: 0, openTodoCount: 0, updatedAt: 1 });
const dto = (id: string, over: Partial<SessionDto> = {}): SessionDto => (sessionDto({ id, providerSessionId: 'u' + id, projectId: 'alpha', name: id, cwd: '/w/alpha', firstPrompt: 'first', startedAt: NOW - 2 * H, lastActivityAt: NOW - H, hasTranscript: true, stats: { turns: 1, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: null }, ...over }));
function storeOf(list: SessionDto[]): Store {
  const s = initialStore();
  s.bootstrapped = true;
  s.projects = { alpha: project('alpha') };
  s.sessions = Object.fromEntries(list.map((x) => [x.id, x]));
  return s;
}

describe('統括の会話と一覧', () => {
  it('検索していない一覧、タブ、件数には出さない', () => {
    const store = storeOf([dto('a'), dto('o', { role: 'orchestrator', projectId: null })]);
    const list = presentSessionList(initialState(), store, NOW);
    expect(list.rows.map((r) => r.id)).toEqual(['a']);
    expect(list.allCount).toBe(1);
  });

  it('プロジェクトの画面の一覧にも出さない', () => {
    const store = storeOf([dto('a'), dto('o', { role: 'orchestrator' })]);
    expect(presentSessionList(initialState(), store, NOW, 'alpha').rows.map((r) => r.id)).toEqual(['a']);
  });

  it('検索で当たったときは行に出す', () => {
    const params = { q: '統括' };
    const store = applySearch(storeOf([dto('a'), dto('o', { role: 'orchestrator' })]), params, { hits: [{ sessionId: 'o', matchCount: 1, snippets: [] }], total: 1, sessions: [] }, false);
    const state = { ...initialState(), search: { ...initialState().search, text: '統括' } };
    expect(presentSessionList(state, store, NOW).rows.map((r) => r.id)).toEqual(['o']);
  });
});
