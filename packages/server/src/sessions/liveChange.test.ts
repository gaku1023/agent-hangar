import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LiveSessionDto, ServerEvent } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { getSession } from '../db/queries.ts';
import { insertProject } from '../projects/registry.ts';
import { Publisher } from '../events/publisher.ts';
import { IndexerService } from '../indexer/service.ts';
import { claudeTranscriptSource } from '../provider/claude-code/transcript/source.ts';
import { ensureSession } from '../indexer/write.ts';
import { copyFixtureClaudeDir, SESSION_ALPHA } from '../../test/fixtures.ts';
import { createLiveChangeHandler } from './liveChange.ts';
import { setSessionState } from './states.ts';

/**
 * 実行中の一覧が変わったときの受け手。
 * サンプルの本文を索引した DB の上で、一覧の出入りと動きの変化を手で渡し、行と配られたイベントを見る。
 * 行の変化を画面へ配るのは配る層（events/publisher.ts）なので、本番と同じ組で動かす。
 */
describe('実行中の一覧の変化', () => {
  let claudeDir: string;
  let db: Db;
  let alpha: string;
  let live: LiveSessionDto[];
  let sent: ServerEvent[];
  let publisher: Publisher;
  let calls: string[];
  const entry = (status: LiveSessionDto['status'], extra: Partial<LiveSessionDto> = {}): LiveSessionDto =>
    ({ sessionId: SESSION_ALPHA, status, name: null, nameSource: null, cwd: '/w', pid: 12345, ...extra });

  beforeEach(async () => {
    claudeDir = copyFixtureClaudeDir();
    db = openDb(':memory:');
    live = [entry('busy')];
    await new IndexerService({ db, deviceId: 'd', transcript: claudeTranscriptSource({ claudeDir }), isRunning: (id) => live.some((l) => l.sessionId === id) }).fullScan();
    alpha = (db.prepare("select id from sessions where provider = 'claude-code' and provider_session_id = ?").get(SESSION_ALPHA) as { id: string }).id;
    sent = [];
    calls = [];
    publisher = new Publisher({ db, deviceId: 'd', live: () => live, hub: { broadcast: (ev) => { sent.push(ev); } } });
    publisher.flush();
    sent.length = 0;
  });
  afterEach(() => {
    publisher.stop();
    db.close();
    fs.rmSync(claudeDir, { recursive: true, force: true });
  });

  const handler = () => {
    const h = createLiveChangeHandler({ db, deviceId: 'd', hub: publisher, resetPark: (id) => { calls.push(`reset ${id}`); }, linkRegistry: (l) => { calls.push(`link ${l.length}`); } });
    h.prime(live);
    return h;
  };
  /** 一覧を入れ替えてから受け手へ渡す。配る層も同じ一覧を読む。 */
  const change = (h: ReturnType<typeof handler>, next: LiveSessionDto[]): void => {
    live = next;
    h.onChange(next);
    publisher.flush();
  };
  const summaryState = () => (db.prepare('select state from session_summaries where session_id = ?').get(alpha) as { state: string } | undefined)?.state;
  const upserts = () => sent.filter((e): e is Extract<ServerEvent, { type: 'session.upsert' }> => e.type === 'session.upsert' && e.session.id === alpha);

  it('実行中の登録が消えたら要約の状態を done に書き替える', () => {
    // Claude の最後の書き込みは登録ファイルの削除より前に起きるので、索引の側では終了に気付けない。
    expect(summaryState()).toBe('in_progress');
    change(handler(), []);
    expect(summaryState()).toBe('done');
    // 実行中かどうかは行に無い。行は変わらなくても中身が変わるので、配り直す。
    expect(upserts().length).toBeGreaterThan(0);
    expect(sent[0]).toEqual({ type: 'live.update', live: [] });
  });

  it('実行中の登録が消えたら、使用制限の行を消す。再開した直後に前の run の使用制限を出さない', () => {
    db.prepare('insert into session_limits (session_id, kind, resets_at, auto, hit_at) values (?,?,?,?,?)').run(alpha, 'five_hour', 2, 1, 1);
    const limitOf = () => db.prepare('select kind from session_limits where session_id = ?').get(alpha);
    const h = handler();
    change(h, [entry('idle')]);
    expect(limitOf()).toEqual({ kind: 'five_hour' });
    change(h, []);
    expect(limitOf()).toBeUndefined();
  });

  it('実行中の登録が消えたら、答えを待っていた問いを消す。再開した直後に前の問いが出ない', () => {
    db.prepare('insert or replace into session_activity (session_id, tool, summary, tool_id, question, updated_at) values (?,?,?,?,?,?)').run(alpha, 'AskUserQuestion', 'AskUserQuestion', 'toolu_1', 'どちらにしますか？', 1);
    const questionOf = () => (db.prepare('select question from session_activity where session_id = ?').get(alpha) as { question: string | null } | undefined)?.question;
    const h = handler();
    // 動きが変わっただけでは消さない。答えを待っている最中である。
    change(h, [entry('waiting')]);
    expect(questionOf()).toBe('どちらにしますか？');
    change(h, []);
    expect(questionOf()).toBeNull();
    // 最後の呼び出しは残す。消すのは問いだけである。
    expect(db.prepare('select tool from session_activity where session_id = ?').get(alpha)).toEqual({ tool: 'AskUserQuestion' });
  });

  it('opencode の会話（agent の付いた行）も、抜けたら答えを待っていた問いを消し、行を配り直す', () => {
    const oc = ensureSession(db, 'ses_oc1', '/w', 'd', 'opencode');
    db.prepare('insert or replace into session_activity (session_id, tool, summary, tool_id, question, updated_at) values (?,?,?,?,?,?)').run(oc, 'AskUserQuestion', 'Color', 'call_q', 'どれにしますか？', 1);
    const questionOf = () => (db.prepare('select question from session_activity where session_id = ?').get(oc) as { question: string | null } | undefined)?.question;
    const ocEntry = (status: LiveSessionDto['status']): LiveSessionDto => ({ sessionId: 'ses_oc1', status, name: null, nameSource: null, cwd: '/w', pid: 777, agent: 'opencode' });
    const h = handler();
    change(h, [entry('busy'), ocEntry('waiting')]);
    expect(questionOf()).toBe('どれにしますか？');
    sent.length = 0;
    change(h, [entry('busy')]);
    expect(questionOf()).toBeNull();
    expect(sent.some((e) => e.type === 'session.upsert' && e.session.id === oc)).toBe(true);
  });

  it('印を付けたセッションは、動きが変わるたびに行ごと配り直す。休みになれば parked が立ち、作業中に戻れば外れる', () => {
    // UI は live.update から動きしか直せない。行を配り直さないと、休みになっても実行中の表示に残る。
    setSessionState(db, 'd', alpha, { status: 'done', setBy: 'user' });
    publisher.flush();
    const h = handler();
    // 印より前に起動したプロセスが、休みになった。
    const procStart = 'Tue Sep  1 10:00:00 2026';
    sent.length = 0;
    change(h, [entry('idle', { procStart } as Partial<LiveSessionDto>)]);
    const idle = upserts().at(-1)!;
    expect(idle.session.live).toBe('idle');
    expect(idle.session.parked).toBe(true);
    sent.length = 0;
    change(h, [entry('busy', { procStart } as Partial<LiveSessionDto>)]);
    const busy = upserts().at(-1)!;
    expect(busy.session.live).toBe('busy');
    expect(busy.session.parked).toBe(false);
    // 動きが変わったら、休みの数え直しにする。
    expect(calls.filter((c) => c === `reset ${alpha}`).length).toBe(2);
  });

  it('印を付けた後に休みから動き出したら woke を立てる。付けたターンの続き（休みを挟まない）では立てない', () => {
    setSessionState(db, 'd', alpha, { status: 'paused', note: 'CI を待つ', setBy: 'conversation' });
    publisher.flush();
    const h = handler();
    // 付けたターンの間は作業中のまま。入力待ちから作業中に戻っても動き出しではない。
    change(h, [entry('waiting')]);
    change(h, [entry('busy')]);
    expect(upserts().at(-1)!.session.woke).toBe(false);
    change(h, [entry('idle')]);
    expect(upserts().at(-1)!.session.woke).toBe(false);
    // 監視の終わりで動き出した。
    sent.length = 0;
    change(h, [entry('busy')]);
    expect(upserts().at(-1)!.session.woke).toBe(true);
    // 付け直したら、また静かにする。
    setSessionState(db, 'd', alpha, { status: 'paused', note: '明日見る', setBy: 'conversation', now: Date.now() + 1 });
    publisher.flush();
    expect(upserts().at(-1)!.session.woke).toBe(false);
  });

  it('裏だけが動いている間に本体が動き出したときも woke を立てる。登録の status は busy のまま変わらない', () => {
    setSessionState(db, 'd', alpha, { status: 'paused', note: 'CI を待つ', setBy: 'conversation' });
    publisher.flush();
    const h = handler();
    // 付けたターンが終わり、裏のシェルだけが残った。まだ動き出しではない。
    change(h, [entry('busy', { aside: { shell: true, agents: 0 } })]);
    expect(getSession(db, live, alpha)!.woke).toBe(false);
    // 裏の数が変わっただけでも動き出しではない。
    change(h, [entry('busy', { aside: { shell: false, agents: 1 } })]);
    expect(getSession(db, live, alpha)!.woke).toBe(false);
    // 監視の終わりで本体が動き出した。
    sent.length = 0;
    change(h, [entry('busy')]);
    expect(upserts().at(-1)!.session.woke).toBe(true);
  });

  it('休みから作業中になっても、本文に動きが無い間（休み中の自動圧縮）は woke を立てない。動きが見えたら立てる', () => {
    setSessionState(db, 'd', alpha, { status: 'paused', note: 'CI を待つ', setBy: 'conversation' });
    publisher.flush();
    live = [entry('idle')];
    const h = handler();
    change(h, [entry('busy', { noTurn: true })]);
    expect(upserts().at(-1)!.session).toMatchObject({ live: 'busy', liveNoTurn: true, woke: false });
    change(h, [entry('idle')]);
    expect(upserts().at(-1)!.session).toMatchObject({ live: 'idle', liveNoTurn: false, woke: false });
    // 監視の終わりで動き出した。最初の読み取りでは、本文にまだ載っていない。
    change(h, [entry('busy', { noTurn: true })]);
    change(h, [entry('busy')]);
    expect(upserts().at(-1)!.session).toMatchObject({ liveNoTurn: false, woke: true });
  });

  it('本文に動きが無い間から、問いの待ちか裏だけへ移ったときも woke を立てる', () => {
    for (const next of [entry('waiting', { waitingFor: 'question' }), entry('busy', { aside: { shell: false, agents: 1 } })]) {
      setSessionState(db, 'd', alpha, { status: 'paused', note: 'CI を待つ', setBy: 'conversation', now: Date.now() });
      live = [entry('busy', { noTurn: true })];
      const h = handler();
      change(h, [next]);
      expect(getSession(db, live, alpha)!.woke).toBe(true);
    }
  });

  it('裏のシェルを残したまま休み中の自動圧縮が挟まっても、woke を立てない', () => {
    setSessionState(db, 'd', alpha, { status: 'paused', note: 'CI を待つ', setBy: 'conversation' });
    live = [entry('busy', { aside: { shell: true, agents: 0 } })];
    const h = handler();
    change(h, [entry('busy', { noTurn: true })]);
    change(h, [entry('busy', { aside: { shell: true, agents: 0 } })]);
    expect(getSession(db, live, alpha)!.woke).toBe(false);
  });

  it('起動のときに裏だけだった会話も prime で覚え、本体が動き出したら woke を立てる', () => {
    setSessionState(db, 'd', alpha, { status: 'paused', note: 'CI を待つ', setBy: 'conversation' });
    live = [entry('busy', { aside: { shell: true, agents: 0 } })];
    const h = handler();
    change(h, [entry('waiting', { waitingFor: 'question' })]);
    expect(upserts().at(-1)!.session.woke).toBe(true);
  });

  it('印の無いセッションは、動きが変わっても行を配り直さない。動きは live.update が運ぶ', () => {
    const h = handler();
    change(h, [entry('idle')]);
    expect(upserts()).toEqual([]);
    expect(sent.filter((e) => e.type === 'live.update').length).toBe(1);
  });

  it('実行中の数はどのプロジェクトでも変わりうるので、プロジェクトを全部配り直し、run へ登録を結ぶ', () => {
    const p1 = insertProject(db, 'd', 'one', '/w/one');
    const p2 = insertProject(db, 'd', 'two', '/w/two');
    publisher.flush();
    sent.length = 0;
    change(handler(), [entry('busy'), entry('idle', { sessionId: 'zzzzzzzz-0000-4000-8000-000000000009', pid: 2 })]);
    const ids = sent.filter((e): e is Extract<ServerEvent, { type: 'project.upsert' }> => e.type === 'project.upsert').map((e) => e.project.id).sort();
    expect(ids).toEqual([p1, p2].sort());
    expect(calls).toContain('link 2');
  });

  it('起動のときに動いていた会話は prime で覚える。同じ一覧が来ても出入りとは見ない', () => {
    const h = handler();
    change(h, [entry('busy')]);
    expect(upserts()).toEqual([]);
    expect(summaryState()).toBe('in_progress');
  });
});
