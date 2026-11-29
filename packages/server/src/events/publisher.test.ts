import { afterEach, describe, expect, it } from 'vitest';
import type { ChangeOut, ServerEvent } from '@agent-hangar/shared';
import { addManualArtifact } from '../artifacts/queries.ts';
import { noteApplied, touchRow } from '../db/notify.ts';
import { openDb, type Db } from '../db/open.ts';
import { getProject, getSession, listDevices } from '../db/queries.ts';
import { softDeleteShared, upsertShared } from '../db/shared.ts';
import { setSessionName } from '../sessions/notes.ts';
import { applyRemoteBatch } from '../sync/apply.ts';
import { Publisher, type NoticeEvent } from './publisher.ts';

const ME = 'dev-me';
const OTHER = 'dev-other';

const stops: (() => void)[] = [];
afterEach(() => { for (const s of stops.splice(0)) s(); });

/** 実物の DB と偽の hub で配る層を組む。配信されたイベントを貯める。 */
function setup(opts: { active?: () => boolean } = {}) {
  const db = openDb(':memory:');
  const sent: ServerEvent[] = [];
  const publisher = new Publisher({ db, deviceId: ME, live: () => [], hub: { broadcast: (ev) => { sent.push(ev); } }, active: opts.active });
  stops.push(() => publisher.stop());
  const types = () => sent.map((e) => e.type);
  /** 貯めた分を捨てて、次の確かめを新しく始める。 */
  const reset = () => { publisher.flush(); sent.length = 0; };
  return { db, sent, publisher, types, reset };
}

function seedProject(db: Db, id = 'p1', dir = '/work/p1'): void {
  upsertShared(db, 'projects', { id, name: id, status: 'active', is_scratch: 0 }, ME);
  upsertShared(db, 'project_roots', { id: `root-${id}`, project_id: id, device_id: ME, path: dir, resolved: 1 }, ME);
}
function seedSession(db: Db, id = 's1', projectId: string | null = null): void {
  upsertShared(db, 'sessions', { id, provider: 'claude-code', provider_session_id: `uuid-${id}`, project_id: projectId, cwd: '/work/p1', home_device: ME }, ME);
}
/** 他端末で生きている run。SessionDto のロックの元になる。 */
function seedOtherRun(db: Db, id = 'r1', sessionId = 's1'): void {
  upsertShared(db, 'devices', { id: OTHER, name: 'もう 1 台', platform: 'darwin', last_seen_at: 1 }, OTHER);
  upsertShared(db, 'runs', { id, session_id: sessionId, device_id: OTHER, kind: 'start', tmux_name: 't', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: Date.now() }, OTHER);
}
const upserts = (sent: ServerEvent[]) => sent.filter((e): e is Extract<ServerEvent, { type: 'session.upsert' }> => e.type === 'session.upsert');

describe('表から DTO とイベントへ', () => {
  it('sessions の行が変わると、その行を読み直した session.upsert を 1 つ配る', () => {
    const t = setup();
    seedSession(t.db);
    t.publisher.flush();
    expect(t.sent).toEqual([{ type: 'session.upsert', session: getSession(t.db, [], 's1', { deviceId: ME }) }]);
  });

  it('知らせを受けた時点では配らず、同じ tick の終わり（マイクロタスク）で配る', async () => {
    const t = setup();
    seedSession(t.db);
    expect(t.sent).toEqual([]);
    await Promise.resolve();
    expect(t.types()).toEqual(['session.upsert']);
  });

  it('同じ tick の中で同じ行が何度変わっても、配るのは 1 回で、中身は最後の状態である', () => {
    const t = setup();
    seedSession(t.db);
    const row = t.db.prepare('select * from sessions where id = ?').get('s1') as Record<string, unknown>;
    upsertShared(t.db, 'sessions', { ...row, ai_title: '1 回目' }, ME);
    upsertShared(t.db, 'sessions', { ...row, ai_title: '2 回目' }, ME);
    touchRow(t.db, 'sessions', 's1');
    t.publisher.flush();
    expect(upserts(t.sent)).toHaveLength(1);
    expect(upserts(t.sent)[0]!.session.aiTitle).toBe('2 回目');
  });

  it('tick が分かれれば、それぞれで配る', () => {
    const t = setup();
    seedSession(t.db);
    t.publisher.flush();
    touchRow(t.db, 'sessions', 's1');
    t.publisher.flush();
    expect(t.types()).toEqual(['session.upsert', 'session.upsert']);
  });

  it('ロックの判定に要る端末の ID は、この層が渡す。呼び手は何も渡さない', () => {
    const t = setup();
    seedSession(t.db);
    seedOtherRun(t.db);
    t.reset();
    touchRow(t.db, 'sessions', 's1');
    t.publisher.flush();
    expect(upserts(t.sent)[0]!.session.lock).toMatchObject({ deviceId: OTHER, deviceName: 'もう 1 台', runId: 'r1' });
  });

  it('session_summaries と session_states の行は、そのセッションの session.upsert になる', () => {
    const t = setup();
    seedSession(t.db);
    t.reset();
    upsertShared(t.db, 'session_summaries', { session_id: 's1', title: '題', one_liner: '一行', body: '本文', state: 'done', next_steps: '[]', source: 'in_session', source_id: null, source_model: null, based_on_turns: 1 }, ME, 'session_id');
    t.publisher.flush();
    expect(upserts(t.sent).map((e) => e.session.summary?.title)).toEqual(['題']);
    t.reset();
    noteApplied(t.db, 'session_states', 's1', 'upsert');
    t.publisher.flush();
    expect(upserts(t.sent).map((e) => e.session.id)).toEqual(['s1']);
  });

  it('session_notes の行（名前）は、この端末の書き込みでも、同期で降りても、そのセッションの session.upsert になる', () => {
    const t = setup();
    seedSession(t.db);
    t.reset();
    setSessionName(t.db, ME, 's1', '仮の名前');
    setSessionName(t.db, ME, 's1', '名前');
    t.publisher.flush();
    // 同じ tick の 2 回の書き込みは 1 つにまとまる。sessions の行は書いていない。
    expect(upserts(t.sent).map((e) => [e.session.id, e.session.name])).toEqual([['s1', '名前']]);
    t.reset();
    const at = Date.now() + 60_000;
    expect(applyRemoteBatch(t.db, [{ seq: 1, tableName: 'session_notes', rowId: 's1', op: 'upsert', deviceId: OTHER, updatedAt: at, payload: { session_id: 's1', name: '向こうの名前', updated_at: at, deleted_at: null, origin_device: OTHER } }], { ownDeviceId: ME, skipOwn: true })).toHaveLength(1);
    t.publisher.flush();
    expect(upserts(t.sent).map((e) => [e.session.id, e.session.name])).toEqual([['s1', '向こうの名前']]);
  });

  it('session_spawns の行は、書き込みでも同期で降りても、子の session.upsert になり、別の PC の印を載せる', () => {
    const t = setup();
    seedSession(t.db);
    upsertShared(t.db, 'devices', { id: OTHER, name: 'もう 1 台', platform: 'darwin', last_seen_at: 1 }, OTHER);
    t.reset();
    upsertShared(t.db, 'session_spawns', { session_id: 's1', parent_id: 'p-x', created_at: 1, parent_device_id: OTHER, child_device_id: ME, relay: 'on', closed_at: null, deleted_at: null }, ME, 'session_id');
    t.publisher.flush();
    expect(upserts(t.sent).map((e) => e.session.spawnPeer)).toEqual([{ parent: 'もう 1 台', child: null, closed: false }]);
  });

  it('runs の行は、同期で降りたときだけ所有者のセッションを配る。この PC の run の変化は run.* の明示のイベントが運ぶ', () => {
    const t = setup();
    seedSession(t.db);
    t.reset();
    seedOtherRun(t.db);
    t.publisher.flush();
    // devices の行は devices.update になる。runs のこの PC の書き込みは何も配らない。
    expect(t.types()).toEqual(['devices.update']);
    t.reset();
    noteApplied(t.db, 'runs', 'r1', 'upsert');
    t.publisher.flush();
    expect(upserts(t.sent).map((e) => e.session.id)).toEqual(['s1']);
    expect(upserts(t.sent)[0]!.session.lock?.runId).toBe('r1');
    // 行が見つからない run は、配る先が無い。
    t.reset();
    noteApplied(t.db, 'runs', 'nope', 'upsert');
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });

  it('projects と project_roots の行は、そのプロジェクトの project.upsert になる', () => {
    const t = setup();
    seedProject(t.db);
    t.publisher.flush();
    expect(t.sent).toEqual([{ type: 'project.upsert', project: getProject(t.db, ME, [], 'p1') }]);
  });

  it('この端末のルートが消えた書き込みも、project.upsert になる。バナーの件数と一覧の表示が、再読み込みを待たずに変わる', () => {
    const t = setup();
    seedProject(t.db);
    t.reset();
    const root = t.db.prepare('select * from project_roots where id = ?').get('root-p1') as Record<string, unknown>;
    upsertShared(t.db, 'project_roots', { ...root, resolved: 0 }, ME);
    t.publisher.flush();
    expect(t.sent).toEqual([{ type: 'project.upsert', project: getProject(t.db, ME, [], 'p1') }]);
    expect((t.sent[0] as { project: { unresolved?: { kind: string } | null } }).project.unresolved?.kind).toBe('missing');
    t.reset();
    upsertShared(t.db, 'project_roots', { ...root, resolved: 1 }, ME);
    t.publisher.flush();
    expect(t.types()).toEqual(['project.upsert']);
  });

  it('未解決のままのこの端末のルートが同期で降りても名指しされても、project.unresolved は出さず project.upsert にする', () => {
    // project.unresolved は ルートの確かめ（checkRoots）が遷移を知らせるものである。ここは行の変化を project.upsert にする。
    const t = setup();
    seedProject(t.db);
    const root = t.db.prepare('select * from project_roots where id = ?').get('root-p1') as Record<string, unknown>;
    upsertShared(t.db, 'project_roots', { ...root, resolved: 0 }, ME);
    t.reset();
    noteApplied(t.db, 'project_roots', 'root-p1', 'upsert');
    t.publisher.flush();
    expect(t.types()).toEqual(['project.upsert']);
    t.reset();
    touchRow(t.db, 'project_roots', 'root-p1');
    t.publisher.flush();
    expect(t.types()).toEqual(['project.upsert']);
  });

  it('他端末のルートは、解決していなくても project.upsert である', () => {
    const t = setup();
    seedProject(t.db);
    t.reset();
    upsertShared(t.db, 'project_roots', { id: 'root-other', project_id: 'p1', device_id: OTHER, path: '/elsewhere', resolved: 0 }, OTHER);
    t.publisher.flush();
    expect(t.types()).toEqual(['project.upsert']);
  });

  it('devices の行は、一覧ごとの devices.update になる', () => {
    const t = setup();
    upsertShared(t.db, 'devices', { id: ME, name: 'この PC', platform: 'darwin', last_seen_at: 2 }, ME);
    upsertShared(t.db, 'devices', { id: OTHER, name: 'もう 1 台', platform: 'darwin', last_seen_at: 1 }, OTHER);
    t.publisher.flush();
    expect(t.sent).toEqual([{ type: 'devices.update', devices: listDevices(t.db, ME) }]);
  });

  it('ほかの PC の devices の行が統括の系譜を載せていれば、その会話も配り直す（印が付いてサイドバーから外れる）', () => {
    const t = setup();
    seedSession(t.db, 's1');
    seedSession(t.db, 's2');
    t.reset();
    const status = JSON.stringify({ accounts: [], agents: [], lan_ips: [], ssh_host_key: null, hangar_version: '1.0.0', orchestrator_ids: ['s1', 'gone'] });
    upsertShared(t.db, 'devices', { id: OTHER, name: 'もう 1 台', platform: 'darwin', last_seen_at: 1, status }, OTHER);
    t.publisher.flush();
    expect(t.types().sort()).toEqual(['devices.update', 'session.upsert']);
    expect(upserts(t.sent).map((e) => e.session.id)).toEqual(['s1']);
    // 自分の行は配り直さない（この PC の設定で印はもう付いている）。
    t.reset();
    upsertShared(t.db, 'devices', { id: ME, name: 'この PC', platform: 'darwin', last_seen_at: 2, status }, ME);
    t.publisher.flush();
    expect(t.types()).toEqual(['devices.update']);
  });

  it('project_memos の行は何も配らない（ノートはやめた。表は古い版の端末の送りを受けるために残してある）', () => {
    const t = setup();
    seedProject(t.db);
    t.reset();
    upsertShared(t.db, 'project_memos', { project_id: 'p1', markdown: '# メモ', deleted_at: null }, ME, 'project_id');
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });

  it('artifacts の行は artifact.upsert になる', () => {
    const t = setup();
    seedProject(t.db);
    t.reset();
    const a = addManualArtifact(t.db, ME, 'p1', 'https://claude.ai/code/artifact/abc123');
    t.publisher.flush();
    expect(t.sent).toEqual([{ type: 'artifact.upsert', artifact: a }]);
  });

  it('メモとアーティファクトは、同期で降りた行では配らない（今の画面と同じ）', () => {
    const t = setup();
    seedProject(t.db);
    upsertShared(t.db, 'project_memos', { project_id: 'p1', markdown: 'm', deleted_at: null }, ME, 'project_id');
    const a = addManualArtifact(t.db, ME, 'p1', 'https://claude.ai/code/artifact/abc123');
    t.reset();
    noteApplied(t.db, 'project_memos', 'p1', 'upsert');
    noteApplied(t.db, 'artifacts', a.id, 'upsert');
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });

  it('todos の行は、そのプロジェクトの一覧ごとの todos.update と、未完の数を載せる project.upsert になる', () => {
    const t = setup();
    seedProject(t.db);
    t.reset();
    upsertShared(t.db, 'todos', { id: 't1', project_id: 'p1', text: 'やる', done: 0, position: 1, session_id: null }, ME);
    upsertShared(t.db, 'todos', { id: 't2', project_id: 'p1', text: 'もう 1 つ', done: 0, position: 2, session_id: null }, ME);
    t.publisher.flush();
    expect(t.types()).toEqual(['todos.update', 'project.upsert']);
    expect(t.sent[0]).toMatchObject({ type: 'todos.update', projectId: 'p1', todos: [{ id: 't1' }, { id: 't2' }] });
    expect(t.sent[1]).toMatchObject({ type: 'project.upsert', project: { id: 'p1', openTodoCount: 2 } });
  });

  it('消した TODO も、残りの一覧を配る', () => {
    const t = setup();
    seedProject(t.db);
    upsertShared(t.db, 'todos', { id: 't1', project_id: 'p1', text: 'やる', done: 0, position: 1, session_id: null }, ME);
    t.reset();
    softDeleteShared(t.db, 'todos', 't1', ME);
    t.publisher.flush();
    expect(t.sent[0]).toEqual({ type: 'todos.update', projectId: 'p1', todos: [] });
    expect(t.sent[1]).toMatchObject({ type: 'project.upsert', project: { openTodoCount: 0 } });
  });

  it('TODO は、同期で降りた行では配らない（今の画面と同じ）', () => {
    const t = setup();
    seedProject(t.db);
    upsertShared(t.db, 'todos', { id: 't1', project_id: 'p1', text: 'やる', done: 0, position: 1, session_id: null }, ME);
    t.reset();
    noteApplied(t.db, 'todos', 't1', 'upsert');
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });

  it('対応の無い表と、知らない表は無視する', () => {
    const t = setup();
    seedProject(t.db);
    t.reset();
    touchRow(t.db, 'no_such_table', 'x');
    noteApplied(t.db, 'run_tabs', 'tab1', 'upsert');
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });

  it('消えた行は配らない（読み直して無ければ何も送らない）。論理削除したセッションだけは session.removed を配る', () => {
    const t = setup();
    seedProject(t.db);
    seedSession(t.db);
    t.reset();
    softDeleteShared(t.db, 'sessions', 's1', ME);
    softDeleteShared(t.db, 'projects', 'p1', ME);
    touchRow(t.db, 'sessions', 'never-existed');
    t.publisher.flush();
    // 画面が Store からセッションを外せるように、論理削除したセッションは知らせる（セッションの削除）。
    expect(t.sent).toEqual([{ type: 'session.removed', id: 's1' }]);
  });

  it('非対話の会話（session_stats.headless）は session.upsert を配らない。画面の一覧に入れないため', () => {
    const t = setup();
    seedSession(t.db);
    t.reset();
    t.db.prepare('insert into session_stats (session_id, headless) values (?, 1)').run('s1');
    touchRow(t.db, 'sessions', 's1');
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });

  it('別の DB の知らせは受け取らない', () => {
    const t = setup();
    const other = openDb(':memory:');
    seedSession(other);
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });

  it('1 つの組み立てが失敗しても、残りは配る', () => {
    const t = setup();
    seedSession(t.db, 's1');
    seedSession(t.db, 's2');
    t.reset();
    let first = true;
    const failing = new Publisher({ db: t.db, deviceId: ME, live: () => { if (first) { first = false; throw new Error('読めない'); } return []; }, hub: { broadcast: (ev) => { t.sent.push(ev); } } });
    stops.push(() => failing.stop());
    t.publisher.stop();
    touchRow(t.db, 'sessions', 's1');
    touchRow(t.db, 'sessions', 's2');
    failing.flush();
    expect(upserts(t.sent).map((e) => e.session.id)).toEqual(['s2']);
  });
});

describe('明示のイベントとの並び', () => {
  const toast = (message: string): NoticeEvent => ({ type: 'toast', level: 'info', message });

  it('行のイベントは、呼び手からは渡せない（型で断る）。組むのはこの層だけである', () => {
    const t = setup();
    seedSession(t.db);
    const s = getSession(t.db, [], 's1', { deviceId: ME })!;
    // @ts-expect-error 行のイベントは broadcast の引数に入らない。行を書くか、touchRow で名指しする。
    const handBuilt = () => t.publisher.broadcast({ type: 'session.upsert', session: s });
    expect(handBuilt).toBeTypeOf('function');
  });

  it('明示のイベントも同じ列に並び、呼んだ順に配信される', () => {
    const t = setup();
    t.publisher.broadcast(toast('1'));
    seedSession(t.db);
    t.publisher.broadcast(toast('2'));
    expect(t.sent).toEqual([]);
    t.publisher.flush();
    expect(t.types()).toEqual(['toast', 'session.upsert', 'toast']);
  });

  it('同じ行を後からもう一度知らせると、並びは最後に知らせた位置になる', () => {
    const t = setup();
    seedSession(t.db);
    t.publisher.broadcast(toast('間'));
    touchRow(t.db, 'sessions', 's1');
    t.publisher.flush();
    expect(t.types()).toEqual(['toast', 'session.upsert']);
  });

  it('行は書かずに名指し（touch）しても、同じ tick の書き込みと合わせて 1 回で、中身は最新である', async () => {
    const t = setup();
    seedSession(t.db);
    t.reset();
    const row = t.db.prepare('select * from sessions where id = ?').get('s1') as Record<string, unknown>;
    // 実行中の一覧が動いたときのように、書き込みと名指しが同じ tick に重なる。
    t.db.transaction(() => { upsertShared(t.db, 'sessions', { ...row, ai_title: 'v1' }, ME); })();
    touchRow(t.db, 'sessions', 's1');
    upsertShared(t.db, 'sessions', { ...row, ai_title: 'v2' }, ME);
    await Promise.resolve();
    await Promise.resolve();
    expect(upserts(t.sent).map((e) => e.session.aiTitle)).toEqual(['v2']);
  });

  it('受け手がいなければ行を読み直さない。明示のイベントはそのまま渡す', () => {
    let active = false;
    let reads = 0;
    const db = openDb(':memory:');
    const sent: ServerEvent[] = [];
    const publisher = new Publisher({ db, deviceId: ME, live: () => { reads++; return []; }, hub: { broadcast: (ev) => { sent.push(ev); } }, active: () => active });
    stops.push(() => publisher.stop());
    seedSession(db);
    publisher.broadcast(toast('x'));
    publisher.flush();
    expect(sent.map((e) => e.type)).toEqual(['toast']);
    expect(reads).toBe(0);
    active = true;
    touchRow(db, 'sessions', 's1');
    publisher.flush();
    expect(sent.map((e) => e.type)).toEqual(['toast', 'session.upsert']);
  });

  it('止めた後は、溜まっていた分も新しい知らせも配らない', async () => {
    const t = setup();
    seedSession(t.db);
    t.publisher.broadcast(toast('x'));
    t.publisher.stop();
    touchRow(t.db, 'sessions', 's1');
    t.publisher.broadcast(toast('y'));
    t.publisher.flush();
    await Promise.resolve();
    expect(t.sent).toEqual([]);
  });
});

describe('同期で降りた行', () => {
  const change = (seq: number, tableName: ChangeOut['tableName'], rowId: string, payload: Record<string, unknown>, updatedAt = Date.now() + 60_000): ChangeOut =>
    ({ seq, tableName, rowId, op: 'upsert', deviceId: OTHER, updatedAt, payload });

  it('1 回の適用で同じセッションの行がいくつ降りても session.upsert は 1 つで、他端末の run のロックが載る', () => {
    const t = setup();
    seedProject(t.db);
    seedSession(t.db, 's1', 'p1');
    t.reset();
    const applied = applyRemoteBatch(t.db, [
      change(1, 'devices', OTHER, { name: 'もう 1 台', platform: 'darwin', last_seen_at: 5 }),
      change(2, 'projects', 'p1', { name: '改名', status: 'active', is_scratch: 0 }),
      change(3, 'sessions', 's1', { provider: 'claude-code', provider_session_id: 'uuid-s1', project_id: 'p1', cwd: '/work/p1', home_device: ME }),
      change(4, 'runs', 'r9', { session_id: 's1', device_id: OTHER, kind: 'resume', tmux_name: 't', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: Date.now() }),
      change(5, 'session_states', 's1', { status: 'paused', note: '明日', return_on: '2099-01-01', set_by: 'user', set_at: 1 }),
      change(6, 'session_notes', 's1', { name: '向こうの名前' }),
    ], { ownDeviceId: ME, skipOwn: true });
    expect(applied).toHaveLength(6);
    t.publisher.flush();
    expect(t.types().sort()).toEqual(['devices.update', 'project.upsert', 'session.upsert']);
    const s = upserts(t.sent)[0]!.session;
    expect(s).toEqual(getSession(t.db, [], 's1', { deviceId: ME }));
    expect(s.name).toBe('向こうの名前');
    expect(s.state?.status).toBe('paused');
    expect(s.lock).toMatchObject({ deviceId: OTHER, runId: 'r9' });
    expect(t.sent.find((e) => e.type === 'project.upsert')).toEqual({ type: 'project.upsert', project: getProject(t.db, ME, [], 'p1') });
    expect(t.sent.find((e) => e.type === 'devices.update')).toEqual({ type: 'devices.update', devices: listDevices(t.db, ME) });
  });

  it('採らなかった行（この PC の方が新しい）は配らない', () => {
    const t = setup();
    seedSession(t.db);
    t.reset();
    expect(applyRemoteBatch(t.db, [change(1, 'sessions', 's1', { ai_title: '古い' }, 1)], { ownDeviceId: ME, skipOwn: true })).toEqual([]);
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });
});

describe('設定の同期（作り直した実装）', () => {
  const dto = { enabled: true, approval: 'each' as const, workerPending: false, incoming: 1, conflicts: 0, held: 0, unsent: 0, backups: 0, applyOrder: null, lastSentAt: null };

  it('束の行が変わると config.update を配る。同期で降りた行も、この端末の書き込みも配る', () => {
    const t = setup();
    t.publisher.setConfigSync(() => dto);
    upsertShared(t.db, 'config_snapshots', { device_id: ME, bundle_sha256: 'a', bundle_size: 1, item_count: 1, manifest: null }, ME, 'device_id');
    t.publisher.flush();
    expect(t.sent).toEqual([{ type: 'config.update', configSync: dto }]);
    t.reset();
    noteApplied(t.db, 'config_snapshots', OTHER, 'upsert');
    t.publisher.flush();
    expect(t.sent).toEqual([{ type: 'config.update', configSync: dto }]);
  });

  it('状態を動かした名指し（config_state）も配り、同じ tick の中では 1 回にまとめる', () => {
    const t = setup();
    t.publisher.setConfigSync(() => dto);
    touchRow(t.db, 'config_state', 'self');
    touchRow(t.db, 'config_state', 'self');
    t.publisher.flush();
    expect(t.types()).toEqual(['config.update']);
  });

  it('同期を組んでいない端末（組み方が無い、または null）では何も配らない', () => {
    const t = setup();
    touchRow(t.db, 'config_state', 'self');
    t.publisher.flush();
    expect(t.sent).toEqual([]);
    t.publisher.setConfigSync(() => null);
    touchRow(t.db, 'config_state', 'self');
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });

  it('受け手がいないあいだは組まない', () => {
    let built = 0;
    const t = setup({ active: () => false });
    t.publisher.setConfigSync(() => { built++; return dto; });
    touchRow(t.db, 'config_state', 'self');
    t.publisher.flush();
    expect(built).toBe(0);
  });

  it('ローカルだけの表（config_base、config_unsent）の書き込みだけでは配らない。配るのは名指しだけ', () => {
    const t = setup();
    t.publisher.setConfigSync(() => dto);
    t.db.prepare('insert into config_base (item_id, sha256, synced_at) values (?,?,?)').run('x', 'y', 1);
    t.publisher.flush();
    expect(t.sent).toEqual([]);
  });
});
