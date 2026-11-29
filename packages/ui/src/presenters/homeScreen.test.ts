import { describe, expect, it } from 'vitest';
import type { ProjectDto, ReadinessDto, SearchHitDto, SessionDto, SessionStateDto, SettingsDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import type { State } from '../mediator/types.ts';
import { initialStore, type Store } from '../store/store.ts';
import { presentHomeScreen } from './home.ts';
import { sessionDto } from '../test/sessionDto.ts';

const NOW = new Date(2026, 9, 2, 9, 0).getTime();
const H = 3_600_000;
const project = (id: string): ProjectDto => ({ id, name: id, status: 'active', isScratch: false, path: `/w/${id}`, resolved: true, lastActivityAt: NOW, runningCount: 0, openTodoCount: 0, updatedAt: 1 });
const st = (o: Partial<SessionStateDto>): SessionStateDto => ({ status: null, note: null, returnOn: null, returnTime: null, setBy: null, setAt: null, candidate: null, ...o });
const dto = (id: string, hoursAgo: number, over: Partial<SessionDto> = {}): SessionDto => (sessionDto({ id, providerSessionId: 'u' + id, projectId: 'alpha', name: id, cwd: '/w/alpha', firstPrompt: 'first', startedAt: NOW - (hoursAgo + 1) * H, lastActivityAt: NOW - hoursAgo * H, hasTranscript: true, stats: { turns: 2, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: null }, ...over }));
function storeOf(list: SessionDto[]): Store {
  const s = initialStore();
  s.bootstrapped = true;
  s.projects = { alpha: project('alpha') };
  s.sessions = Object.fromEntries(list.map((x) => [x.id, x]));
  return s;
}
const hit = (id: string): SearchHitDto => ({ sessionId: id, matchCount: 1, snippets: [] });
const withSearch = (search: Omit<State['search'], 'page'>): State => ({ ...initialState(), screen: { name: 'home' }, search: { ...search, page: 1 } });
const candidate = { status: 'done' as const, note: '直した', returnOn: null, returnTime: null, source: 'in_session' as const, at: NOW - H };
/** TODO の完了の候補が 1 件ある表。 */
const todoCandidate = (): Store['todos'] => ({ t1: { id: 't1', projectId: 'alpha', text: 'やる', done: false, position: 1, sessionId: null, updatedAt: 1, candidate: { sessionId: null, note: '片付いた', at: NOW - H }, suggestion: null } });

/** 忙しい朝：入力待ち 1、実行中 1、確認待ち 1（TODO の候補。会話 c1 の古い提案は数えない）、終わったもの 2、Archived 1。 */
const busyMorning = () => ({ ...busyMorningSessions(), todos: todoCandidate() });
const busyMorningSessions = () => storeOf([
  dto('w1', 1, { live: 'waiting', activity: { tool: 'AskUserQuestion', summary: '', question: '消してよいですか' } }),
  dto('r1', 0.1, { live: 'busy' }),
  dto('c1', 3, { state: st({ candidate }) }),
  dto('d1', 20, { state: st({ status: 'done', setBy: 'user', setAt: NOW - 20 * H }) }),
  dto('d2', 30, { state: st({ status: 'done', setBy: 'user', setAt: NOW - 30 * H }) }),
  dto('a1', 40, { state: st({ status: 'archived', setBy: 'user', setAt: NOW - 40 * H }) }),
]);

describe('presentHomeScreen の止まっている理由', () => {
  it('許可待ちは要対応、使用制限は実行中、自動で続かずリセットを過ぎたものは要対応に入る', () => {
    const resetsAt = NOW + 50 * 60_000;
    const p = presentHomeScreen(initialState(), storeOf([
      dto('p1', 0.02, { live: 'waiting', waitingFor: 'permission', permission: { tool: 'Bash', input: 'npm test', description: null } }),
      dto('l1', 0.5, { live: 'idle', limit: { kind: 'five_hour', resetsAt, auto: true, reset: false } }),
      dto('x1', 0.5, { live: 'idle', limit: { kind: 'weekly', resetsAt: NOW - 5 * 60_000, auto: false, reset: true } }),
    ]), NOW);
    const attention = p.band.groups.find((g) => g.id === 'attention')!;
    const running = p.band.groups.find((g) => g.id === 'running')!;
    expect(attention.rows.map((r) => [r.key, r.lead.kind === 'dot' ? r.lead.reason : null])).toEqual([['wait:x1', 'reset'], ['wait:p1', 'permission']]);
    expect(attention.rows[1]!.ask).toEqual({ tool: 'Bash', input: 'npm test' });
    expect(attention.rows[0]!.trail[0]!.text).toBe('リセットから 5 分');
    expect(running.rows.map((r) => r.key)).toEqual(['run:l1']);
    expect(running.rows[0]!.text).toBe('使用制限（5 時間）· 09:50 にリセット · 自動で再開します');
    expect(running.rows[0]!.trail).toEqual([{ text: 'あと 50 分', tone: 'limit' }]);
  });
});

describe('presentHomeScreen のバナー', () => {
  it('要対応、実行中、確認待ちの 3 つの群を、件数つきで並べる（4 つ目の錠剤は PR 33 で足す）', () => {
    const p = presentHomeScreen(initialState(), busyMorning(), NOW);
    expect(p.band.groups.map((g) => [g.id, g.label, g.count])).toEqual([['attention', '要対応', 1], ['unread', '未読', 0], ['running', '実行中', 1], ['pending', '確認待ち', 1]]);
  });

  it('朝は要対応の引き出しが開いている。要対応が無ければ実行中、それも無ければ確認待ち', () => {
    expect(presentHomeScreen(initialState(), busyMorning(), NOW).band.morning).toBe('attention');
    // ストアは替えるもので、その場では書き換えない（集計の並びは会話の表ごとに覚える。store.ts の hotSessions）。
    const without = (store: Store, ...ids: string[]): Store => ({ ...store, todos: ids.includes('c1') ? {} : store.todos, sessions: Object.fromEntries(Object.entries(store.sessions).filter(([id]) => !ids.includes(id))) });
    expect(presentHomeScreen(initialState(), without(busyMorning(), 'w1'), NOW).band.morning).toBe('running');
    expect(presentHomeScreen(initialState(), without(busyMorning(), 'w1', 'r1'), NOW).band.morning).toBe('pending');
    expect(presentHomeScreen(initialState(), without(busyMorning(), 'w1', 'r1', 'c1'), NOW).band.morning).toBeNull();
  });

  it('語は用語集のとおり、言語の設定で替わる', () => {
    const en = { ...busyMorning(), settings: { language: 'en' } as SettingsDto };
    expect(presentHomeScreen(initialState(), en, NOW).band.groups.map((g) => g.label)).toEqual(['Needs attention', 'Unread', 'Running', 'Pending review']);
  });
});

describe('presentHomeScreen の空の日（idle）', () => {
  it('要対応も実行中も確認待ちも 0 のときだけ真。バナーの代わりに「実行中のセッションはありません」の 1 行を出す', () => {
    expect(presentHomeScreen(initialState(), busyMorning(), NOW).idle).toBe(false);
    const quiet = storeOf([dto('d1', 20, { state: st({ status: 'done', setBy: 'user', setAt: NOW - 20 * H }) })]);
    expect(presentHomeScreen(initialState(), quiet, NOW).idle).toBe(true);
  });
  it('確認待ちだけが残っているときは真にしない', () => {
    const onlyPending = { ...storeOf([]), todos: todoCandidate() };
    expect(presentHomeScreen(initialState(), onlyPending, NOW).idle).toBe(false);
  });
  it('会話の状態の提案だけが残っていても、確認待ちには数えず、空の日として扱う', () => {
    const onlyOld = storeOf([dto('c1', 3, { state: st({ candidate }) })]);
    expect(presentHomeScreen(initialState(), onlyOld, NOW).idle).toBe(true);
  });
});

describe('presentHomeScreen の検索', () => {
  it('語か触ったファイルで探しているあいだ（サーバへ問い合わせるあいだ）は searching が真で、引き出しを閉じる', () => {
    const store = busyMorning();
    expect(presentHomeScreen(initialState(), store, NOW).searching).toBe(false);
    expect(presentHomeScreen(withSearch({ text: '動画', filter: {} }), store, NOW).searching).toBe(true);
    expect(presentHomeScreen(withSearch({ text: '', filter: { file: 'a.ts' } }), store, NOW).searching).toBe(true);
  });
  it('タブや期間だけの絞り込みは検索ではない。引き出しは開けたまま', () => {
    const store = busyMorning();
    expect(presentHomeScreen(withSearch({ text: '', filter: { status: 'done' } }), store, NOW).searching).toBe(false);
    expect(presentHomeScreen(withSearch({ text: '', filter: { days: 7, projectId: 'alpha' } }), store, NOW).searching).toBe(false);
  });
  it('検索の結果は「さらに読み込む」で足す。残りは全件から持っている行を引いた数', () => {
    const store = { ...busyMorning(), search: { params: { q: '動画' }, result: { hits: [hit('d1'), hit('d2')], total: 132 }, loading: false } };
    const p = presentHomeScreen(withSearch({ text: '動画', filter: {} }), store, NOW);
    expect(p.list.mode).toBe('search');
    expect(p.list.rows.map((r) => r.id)).toEqual(['d1', 'd2']);
    expect(p.list.pager).toBeNull();
    expect(p.loadMore).toEqual({ remaining: 130, step: 50, loading: false });
    expect(presentHomeScreen(withSearch({ text: '動画', filter: {} }), { ...store, search: { ...store.search, loading: true } }, NOW).loadMore).toMatchObject({ loading: true });
  });
  it('全部読み終えたら「さらに読み込む」は出さない', () => {
    const store = { ...busyMorning(), search: { params: { q: '動画' }, result: { hits: [hit('d1'), hit('d2')], total: 2 }, loading: false } };
    expect(presentHomeScreen(withSearch({ text: '動画', filter: {} }), store, NOW).loadMore).toBeNull();
  });
});

describe('presentHomeScreen の一覧', () => {
  it('条件の無い一覧は平らで、節に分けない。Archived 以外の全件が並び、ページ送りは件数に収まれば出さない', () => {
    const p = presentHomeScreen(initialState(), busyMorning(), NOW);
    expect(p.list).not.toHaveProperty('sections');
    expect(p.list.mode).toBe('all');
    expect(p.list.rows.map((r) => r.id).sort()).toEqual(['c1', 'd1', 'd2', 'r1', 'w1']);
    expect(p.loadMore).toBeNull();
    expect(p.list.pager).toBeNull();
  });
  it('件数が 1 ページを超えるとページ送りを出す（検索でないとき）', () => {
    const many = storeOf(Array.from({ length: 70 }, (_, i) => dto(`e${i}`, i + 1)));
    const p = presentHomeScreen(initialState(), many, NOW);
    expect(p.list.rows).toHaveLength(50);
    expect(p.list.pager).toMatchObject({ page: 1 });
    expect(p.loadMore).toBeNull();
  });
  it('状態のタブは確認待ちを持たない', () => {
    const p = presentHomeScreen(initialState(), busyMorning(), NOW);
    expect(p.list.tabs.map((t) => t.label)).toEqual(['すべて', 'Active', 'Paused', 'Done', 'Archived']);
  });
  it('見出しの件数は、条件に関わらずローカルの全件（Archived を除く）', () => {
    expect(presentHomeScreen(initialState(), busyMorning(), NOW).allCount).toBe(5);
    expect(presentHomeScreen(withSearch({ text: '', filter: { status: 'done' } }), busyMorning(), NOW).allCount).toBe(5);
  });
});

describe('presentHomeScreen の始める前の確認（2.11.4）', () => {
  const READY: ReadinessDto = {
    tools: { tmux: { path: '/opt/homebrew/bin/tmux', ok: true, problem: null, version: '3.4' }, claude: { path: '/Users/me/.local/bin/claude', ok: true, problem: null, version: '2.3.1' }, git: { path: '/usr/bin/git', ok: true, problem: null, version: '2.51.0' }, node: { path: '/opt/homebrew/bin/node', ok: true, problem: null, version: 'v22.9.0', auto: true } },
    workspace: { path: '/Users/me/workspace', exists: true, projectCount: 0 }, mcp: { registered: false, file: '/Users/me/.claude.json' }, statusline: { command: 'bash x', scriptPath: '/Users/me/.claude/statusline.sh', installed: false },
    commands: { mcp: 'hangar mcp install', statusline: 'hangar statusline install', shell: 'hangar shell install', join: 'hangar cloud join <URL>' },
    compat: { verifiedVersion: '2.1.292', localVersion: '2.1.292', driftCount: 0 },
  };
  const OPTIONAL_ONLY: ReadinessDto = { ...READY, workspace: { ...READY.workspace, projectCount: 12 } };
  const empty = (readiness: ReadinessDto | null) => ({ ...initialStore(), bootstrapped: true, readiness });
  const busy = (readiness: ReadinessDto | null) => ({ ...busyMorning(), readiness });

  it('確かめが到着するまでは、確認の群もバナーの文も出さない。セッションが無ければ空の日のまま', () => {
    const p = presentHomeScreen(initialState(), empty(null), NOW);
    expect(p.note).toBeNull();
    expect(p.idle).toBe(true);
    expect(p.band.groups.map((g) => g.id)).toEqual(['attention', 'unread', 'running', 'pending']);
  });
  it('起動のたびの確かめで直すものがあれば、ふだんの 3 つの後ろ（最後）に確認の群を足す。誰にでも出す', () => {
    const p = presentHomeScreen(initialState(), busy(READY), NOW);
    expect(p.band.groups.map((g) => g.id)).toEqual(['attention', 'unread', 'running', 'pending', 'readiness']);
    expect(p.band.groups.at(-1)).toMatchObject({ countText: '準備完了 4 / 7', count: 3 });
    // tmux と claude が揃っているので、右端の文は出さない。
    expect(p.note).toBeNull();
    const noClaude: ReadinessDto = { ...READY, tools: { ...READY.tools, claude: { path: null, ok: false, problem: 'unset', version: null } } };
    expect(presentHomeScreen(initialState(), busy(noClaude), NOW).note).toBe('始めるには claude が必要です');
    expect(p.idle).toBe(false);
    // 朝は要対応が開いたまま。
    expect(p.band.morning).toBe('attention');
  });
  it('3 つの群がどれも 0 件のときは、薄い 3 つの錠剤を出さず、確認の群だけを開いて置く。「実行中のセッションはありません」の 1 行は出さない', () => {
    const p = presentHomeScreen(initialState(), empty(READY), NOW);
    expect(p.band.groups.map((g) => g.id)).toEqual(['readiness']);
    expect(p.band.morning).toBe('readiness');
    expect(p.idle).toBe(false);
  });
  it('必須が済んで任意の行だけが残ったら、バナーごと消す。空の日の 1 行が戻る', () => {
    const p = presentHomeScreen(initialState(), empty(OPTIONAL_ONLY), NOW);
    expect(p.band.groups.map((g) => g.id)).toEqual(['attention', 'unread', 'running', 'pending']);
    expect(p.note).toBeNull();
    expect(p.idle).toBe(true);
  });
  it('全部そろったときも、確認の群は出ない', () => {
    const all: ReadinessDto = { ...OPTIONAL_ONLY, mcp: { ...READY.mcp, registered: true }, statusline: { ...READY.statusline, installed: true } };
    expect(presentHomeScreen(initialState(), busy(all), NOW).band.groups.map((g) => g.id)).toEqual(['attention', 'unread', 'running', 'pending']);
  });
  it('言語の設定で文が替わる', () => {
    const en = { ...empty(READY), settings: { language: 'en' } as SettingsDto };
    const p = presentHomeScreen(initialState(), en, NOW);
    expect(p.band.groups[0]).toMatchObject({ label: 'Setup check', countText: 'Ready 4 / 7' });
    expect(p.note).toBeNull();
  });
});

describe('presentHomeScreen の場所の不明なプロジェクト（2.11.5）', () => {
  const missing = (id: string): ProjectDto => ({ ...project(id), resolved: false, unresolved: { kind: 'missing', previousPath: `/w/${id}`, deviceName: null } });
  const arrived = (id: string): ProjectDto => ({ ...project(id), path: null, resolved: false, unresolved: { kind: 'elsewhere', previousPath: `/o/${id}`, deviceName: 'Mac mini' } });
  const withProjects = (store: Store, list: ProjectDto[]): Store => ({ ...store, projects: { ...store.projects, ...Object.fromEntries(list.map((p) => [p.id, p])) } });

  it('場所の消えたものがあれば、確認待ちの後ろに 4 つ目の錠剤を足す。バナーの件数に入れるのはこの PC で消えたものだけ', () => {
    const p = presentHomeScreen(initialState(), withProjects(busyMorning(), [missing('lost'), arrived('x1'), arrived('x2'), arrived('x3')]), NOW);
    expect(p.band.groups.map((g) => [g.id, g.count])).toEqual([['attention', 1], ['unread', 0], ['running', 1], ['pending', 1], ['unresolved', 1]]);
    expect(p.band.morning).toBe('attention');
  });

  it('他の PC から到着しただけなら、群を足さない。バナーは消え、空の日の 1 行が出る', () => {
    const p = presentHomeScreen(initialState(), withProjects(storeOf([]), [arrived('x1'), arrived('x2'), arrived('x3')]), NOW);
    expect(p.band.groups.map((g) => g.id)).toEqual(['attention', 'unread', 'running', 'pending']);
    expect(p.idle).toBe(true);
  });

  it('他の 3 つの群がどれも 0 件でも、場所の消えたものがあれば静かな日ではない。薄い 3 つの錠剤は出さず、その群だけを置く', () => {
    const p = presentHomeScreen(initialState(), withProjects(storeOf([]), [missing('lost')]), NOW);
    expect(p.idle).toBe(false);
    expect(p.band.groups.map((g) => g.id)).toEqual(['unresolved']);
    // 朝に開く群ではないので、引き出しは閉じたまま。
    expect(p.band.morning).toBeNull();
  });

  it('確認の群と並ぶときは、場所の不明なプロジェクトが先、確認が最後', () => {
    const READY: ReadinessDto = {
      tools: { tmux: { path: null, ok: false, problem: 'unset', version: null }, claude: { path: null, ok: false, problem: 'unset', version: null }, git: { path: '/usr/bin/git', ok: true, problem: null, version: '2.51.0' }, node: { path: '/n', ok: true, problem: null, version: 'v22', auto: true } },
      workspace: { path: '/w', exists: true, projectCount: 0 }, mcp: { registered: false, file: '/c' }, statusline: { command: 'x', scriptPath: '/s', installed: false },
      commands: { mcp: 'a', statusline: 'b', shell: 'c', join: 'd' }, compat: { verifiedVersion: '1', localVersion: '1', driftCount: 0 },
    };
    const p = presentHomeScreen(initialState(), { ...withProjects(storeOf([]), [missing('lost')]), readiness: READY }, NOW);
    expect(p.band.groups.map((g) => g.id)).toEqual(['unresolved', 'readiness']);
  });
});

describe('presentHomeScreen の未読に統括を混ぜる', () => {
  it('統括の未読も時刻の順に並べ、先頭の印を統括の絵にして、押すとパネルを開く', () => {
    const store = storeOf([
      dto('s1', 0.2, { unread: { count: 2, latest: '撮り直しました', at: NOW - 0.2 * H } }),
      dto('o1', 7, { role: 'orchestrator', unread: { count: 1, latest: '許可を求めています', at: NOW - 7 * H } }),
      dto('s2', 20, { unread: { count: 1, latest: '終えました', at: NOW - 20 * H } }),
    ]);
    const p = presentHomeScreen(initialState(), { ...store, settings: { orchestrator: { sessionId: 'o1' } } as SettingsDto }, NOW);
    const unread = p.band.groups.find((g) => g.id === 'unread')!;
    expect(unread.count).toBe(4);
    expect(unread.rows.map((r) => r.key)).toEqual(['unread:s1', 'unread:o1', 'unread:s2']);
    const o = unread.rows[1]!;
    expect(o.lead).toEqual({ kind: 'orch' });
    expect(o.name).toBe('統括');
    expect(o.context).toBeNull();
    expect(o.text).toBe('許可を求めています');
    expect(o.open).toBeNull();
    expect(o.opensOrchestrator).toBe(true);
  });

  it('前の統括の会話（切り替わる前に積んだ未読）はパネルに出ないので、押すとその会話の画面を開く', () => {
    const store = storeOf([dto('old', 7, { role: 'orchestrator', unread: { count: 1, latest: '許可を求めています', at: NOW - 7 * H } })]);
    const p = presentHomeScreen(initialState(), { ...store, settings: { orchestrator: { sessionId: 'new' } } as SettingsDto }, NOW);
    const o = p.band.groups.find((g) => g.id === 'unread')!.rows[0]!;
    expect(o.lead).toEqual({ kind: 'orch' });
    expect(o.opensOrchestrator).toBeUndefined();
    expect(o.open).toEqual({ type: 'session.open', id: 'old' });
  });
});
