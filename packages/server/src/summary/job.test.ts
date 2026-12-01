import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { LiveSessionDto, ServerEvent } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { Publisher } from '../events/publisher.ts';
import { upsertShared } from '../db/shared.ts';
import { getSessionState, proposeSessionState, rejectSessionState, setSessionState } from '../sessions/states.ts';
import { IndexerService } from '../indexer/service.ts';
import { claudeTranscriptSource } from '../provider/claude-code/transcript/source.ts';
import { copyFixtureClaudeDir, SESSION_ALPHA } from '../../test/fixtures.ts';
import { isSummaryStale, SummaryJob } from './job.ts';
import type { SummaryEnqueueOpts } from '../http/app.ts';
import { SummarizerError, type Summarizer, type SummaryInput, type SummaryOutput, type SummaryProposal } from './types.ts';

let dir: string; let db: Db; let alphaId: string;
const sent: ServerEvent[] = [];
const out: SummaryOutput = { title: 'T', oneLiner: 'O', body: 'B', state: 'done', nextSteps: [] };
function fake(id: Summarizer['id'], o: { available?: boolean; fail?: boolean; delayMs?: number; seen?: SummaryInput[]; model?: string } = {}): Summarizer {
  return {
    id,
    available: async () => o.available ?? true,
    summarize: async (input) => { o.seen?.push(input); if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs)); if (o.fail) throw new SummarizerError(id, `${id} failed`); return o.model ? { ...out, model: o.model } : out; },
  };
}
beforeEach(async () => {
  dir = copyFixtureClaudeDir(); db = openDb(':memory:'); sent.length = 0;
  await new IndexerService({ db, deviceId: 'd', transcript: claudeTranscriptSource({ claudeDir: dir }), isRunning: () => false }).fullScan();
  alphaId = (db.prepare('select id from sessions where provider_session_id = ?').get(SESSION_ALPHA) as { id: string }).id;
});
const publishers: Publisher[] = [];
afterEach(() => { for (const p of publishers.splice(0)) p.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
/**
 * 本物と同じく、ジョブの hub は配る層である。
 * ジョブは要約の進み（summary.*）だけを渡し、書いた行の session.upsert は配る層が組む。どちらも tick の終わりに sent へ到着する。
 */
const hubFor = (live: LiveSessionDto[]): Publisher => {
  const p = new Publisher({ db, deviceId: 'd', live: () => live, hub: { broadcast: (e) => { sent.push(e); } } });
  publishers.push(p);
  return p;
};
const make = (summarizers: Summarizer[], live: LiveSessionDto[] = []) => new SummaryJob({ db, deviceId: 'd', summarizers: () => summarizers, live: () => live, hub: hubFor(live), language: () => 'ja' });

describe('isSummaryStale', () => {
  it('土台のままか 5 ターン以上進んでいれば真', () => {
    expect(isSummaryStale(db, alphaId)).toBe(true);
    upsertShared(db, 'session_summaries', { session_id: alphaId, title: 't', one_liner: 'o', body: 'b', state: 'done', next_steps: '[]', source: 'post_hoc', source_model: null, based_on_turns: 2 }, 'd', 'session_id');
    expect(isSummaryStale(db, alphaId)).toBe(false);
    db.prepare('update session_stats set turns = 7 where session_id = ?').run(alphaId);
    expect(isSummaryStale(db, alphaId)).toBe(true);
    db.prepare('update session_stats set turns = 6 where session_id = ?').run(alphaId);
    expect(isSummaryStale(db, alphaId)).toBe(false);
    expect(isSummaryStale(db, 'nope')).toBe(false);
  });
  it('会話の中で書いた要約（in_session）は、何ターン進んでも作り直さない', () => {
    upsertShared(db, 'session_summaries', { session_id: alphaId, title: 't', one_liner: 'o', body: 'b', state: 'in_progress', next_steps: '[]', source: 'in_session', source_model: null, based_on_turns: 2 }, 'd', 'session_id');
    db.prepare('update session_stats set turns = 40 where session_id = ?').run(alphaId);
    expect(isSummaryStale(db, alphaId)).toBe(false);
  });
});

describe('SummaryJob', () => {
  it('要約エンジンに使えるかを聞くときも、要約するセッションの入力を渡す（Claude はそのアカウントの使用率で見る）', async () => {
    const asked: (SummaryInput | undefined)[] = [];
    const s: Summarizer = { id: 'claude-headless', available: async (input) => { asked.push(input); return true; }, summarize: async () => out };
    const job = make([s]);
    expect(job.enqueue(alphaId)).toBe(true);
    await job.idle();
    expect(asked.map((i) => i?.sessionId)).toEqual([alphaId]);
  });
  it('会話の中で書いた要約は、事後の要約で上書きしない。手動の作り直し（force）は受け付けて上書きする', async () => {
    upsertShared(db, 'session_summaries', { session_id: alphaId, title: '会話の題', one_liner: 'o', body: 'b', state: 'in_progress', next_steps: '[]', source: 'in_session', source_model: null, based_on_turns: 1 }, 'd', 'session_id');
    db.prepare('update session_stats set turns = 40 where session_id = ?').run(alphaId);
    const job = make([fake('claude-headless')]);
    expect(job.enqueue(alphaId)).toBe(false);
    expect(job.enqueue(alphaId, { ignoreLive: true })).toBe(false);
    await job.idle();
    expect(db.prepare('select source, title from session_summaries where session_id = ?').get(alphaId)).toEqual({ source: 'in_session', title: '会話の題' });
    expect(job.enqueue(alphaId, { force: true })).toBe(true);
    await job.idle();
    expect(db.prepare('select source, title from session_summaries where session_id = ?').get(alphaId)).toEqual({ source: 'post_hoc', title: 'T' });
  });
  it('受け付けて pending を配り、要約を post_hoc で書いて配る', async () => {
    const seen: SummaryInput[] = [];
    const job = make([fake('claude-headless', { seen, model: 'qwen3-27b' })]);
    expect(job.enqueue(alphaId)).toBe(true);
    expect(job.enqueue(alphaId)).toBe(false);
    expect(job.pending()).toEqual([alphaId]);
    await job.idle();
    expect(sent[0]).toEqual({ type: 'summary.pending', sessionId: alphaId });
    expect(job.pending()).toEqual([]);
    expect(seen[0]).toMatchObject({ sessionId: alphaId, turns: 2, running: false });
    const row = db.prepare('select * from session_summaries where session_id = ?').get(alphaId) as Record<string, unknown>;
    // どの要約器が書いたかは source_id に入れる。source_model はモデル名だけを持つ。
    expect(row).toMatchObject({ title: 'T', source: 'post_hoc', source_id: 'claude-headless', source_model: 'qwen3-27b', based_on_turns: 2 });
    const upsert = sent.find((e) => e.type === 'session.upsert');
    expect(upsert?.type === 'session.upsert' && upsert.session.summary).toMatchObject({ sourceId: 'claude-headless', sourceModel: 'qwen3-27b' });
    expect(sent.map((e) => e.type)).toEqual(['summary.pending', 'session.upsert', 'summary.updated']);
  });
  it('他端末のロックは、要約を書いた後の配信から消えない', async () => {
    // 他端末で生きている run。以前はここだけ端末の ID を渡さずに組んでいて、ロックの無い行が配られ、画面からロックの表示が消えた。
    db.prepare("insert into devices (id, name, platform, last_seen_at, updated_at, origin_device) values ('other', 'mini', 'darwin', ?, 1, 'other')").run(Date.now());
    db.prepare("insert into runs (id, session_id, device_id, kind, tmux_name, launch_params, pid, started_at, ended_at, end_reason, heartbeat_at, updated_at, origin_device) values ('rX', ?, 'other', 'start', 'hangar-rX', '{}', null, 1, null, null, ?, 1, 'other')").run(alphaId, Date.now());
    const job = make([fake('claude-headless')]);
    job.enqueue(alphaId, { force: true });
    await job.idle();
    const upserts = sent.filter((e): e is Extract<ServerEvent, { type: 'session.upsert' }> => e.type === 'session.upsert');
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.session.summary).toMatchObject({ title: 'T', source: 'post_hoc' });
    expect(upserts[0]!.session.lock).toMatchObject({ deviceId: 'other', deviceName: 'mini', runId: 'rX' });
    expect(job.enqueue(alphaId)).toBe(false);     // もう stale ではない
    expect(job.enqueue(alphaId, { force: true })).toBe(true);
    await job.idle();
  });
  it('使えない要約器を飛ばし、失敗したら次へ。全部だめなら summary.failed', async () => {
    const job = make([fake('claude-headless', { available: false }), fake('claude-headless', { fail: true })]);
    job.enqueue(alphaId);
    await job.idle();
    expect(sent.at(-1)).toEqual({ type: 'summary.failed', sessionId: alphaId, message: 'claude-headless failed' });
    expect((db.prepare('select source from session_summaries where session_id = ?').get(alphaId) as { source: string }).source).toBe('baseline');
    sent.length = 0;
    const job2 = make([fake('claude-headless', { fail: true }), fake('claude-headless', { model: 'haiku' })]);
    job2.enqueue(alphaId);
    await job2.idle();
    expect(db.prepare('select source_id, source_model from session_summaries where session_id = ?').get(alphaId)).toEqual({ source_id: 'claude-headless', source_model: 'haiku' });
  });
  it('実行中のセッションは受け付けず、force なら受け付ける。本文の無いセッションも受け付けない', async () => {
    const live: LiveSessionDto[] = [{ sessionId: SESSION_ALPHA, status: 'busy', name: null, nameSource: null, cwd: '/x', pid: 1 }];
    const job = make([fake('claude-headless')], live);
    expect(job.enqueue(alphaId)).toBe(false);
    expect(job.enqueue(alphaId, { force: true })).toBe(true);
    await job.idle();
    const beta = (db.prepare("select id from sessions where provider_session_id = 'aaaaaaaa-0000-4000-8000-000000000002'").get() as { id: string }).id;
    expect(job.enqueue(beta, { force: true })).toBe(false);
  });
  it('要約エンジンを使わない設定（要約器が 1 つも無い）では、手動の作り直しも受け付けず、失敗も配らない', async () => {
    const job = make([]);
    expect(job.enqueue(alphaId)).toBe(false);
    expect(job.enqueue(alphaId, { force: true })).toBe(false);
    expect(job.enqueue(alphaId, { ignoreLive: true })).toBe(false);
    await job.idle();
    expect(job.pending()).toEqual([]);
    expect(sent.filter((e) => e.type.startsWith('summary.'))).toEqual([]);
  });
  it('配信が失敗しても待ち行列は進む', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const boom = { broadcast: (e: ServerEvent) => { sent.push(e); throw new Error('socket closed'); } };
    const job = new SummaryJob({ db, deviceId: 'd', summarizers: () => [fake('claude-headless')], live: () => [], hub: boom, language: () => 'ja' });
    const other = (db.prepare("select id from sessions where provider_session_id = 'aaaaaaaa-0000-4000-8000-000000000003'").get() as { id: string }).id;
    expect(job.enqueue(alphaId, { force: true })).toBe(true);
    expect(job.enqueue(other, { force: true })).toBe(true);
    await job.idle();
    expect(job.pending()).toEqual([]);
    for (const id of [alphaId, other]) {
      expect((db.prepare('select source from session_summaries where session_id = ?').get(id) as { source: string }).source).toBe('post_hoc');
    }
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain('summary.pending');
    warn.mockRestore();
  });
  it('run の終了直後は ignoreLive で受理する。土台かどうかと 5 ターンの判定は残る', async () => {
    // レジストリのキャッシュは 500 ミリ秒遅れるので、kill の直後はまだ生きて見える。
    const live: LiveSessionDto[] = [{ sessionId: SESSION_ALPHA, status: 'idle', name: null, nameSource: null, cwd: '/x', pid: 1 }];
    const job = make([fake('claude-headless', { model: 'qwen3-27b' })], live);
    expect(job.enqueue(alphaId)).toBe(false);
    expect(job.enqueue(alphaId, { ignoreLive: true })).toBe(true);
    await job.idle();
    expect((db.prepare('select source, based_on_turns from session_summaries where session_id = ?').get(alphaId) as { source: string; based_on_turns: number })).toMatchObject({ source: 'post_hoc', based_on_turns: 2 });
    expect(job.enqueue(alphaId, { ignoreLive: true })).toBe(false);
    db.prepare('update session_stats set turns = 7 where session_id = ?').run(alphaId);
    expect(job.enqueue(alphaId, { ignoreLive: true })).toBe(true);
    await job.idle();
    expect(job.enqueue(alphaId, { force: true })).toBe(true);
    await job.idle();
  });
  it('モデル名を言わない要約器なら source_model は null で、source_id だけが残る', async () => {
    const job = make([fake('claude-headless')]);
    job.enqueue(alphaId, { force: true });
    await job.idle();
    expect(db.prepare('select source_id, source_model from session_summaries where session_id = ?').get(alphaId)).toEqual({ source_id: 'claude-headless', source_model: null });
  });
  it('直列に走り、test は DB に書かない', async () => {
    const job = make([fake('claude-headless', { delayMs: 20, model: 'qwen3-27b' })]);
    const beta = (db.prepare("select id from sessions where provider_session_id = 'aaaaaaaa-0000-4000-8000-000000000003'").get() as { id: string }).id;
    job.enqueue(alphaId, { force: true }); job.enqueue(beta, { force: true });
    expect(job.pending()).toEqual([alphaId, beta]);
    await job.idle();
    expect(sent.filter((e) => e.type === 'summary.updated').map((e) => (e as { sessionId: string }).sessionId)).toEqual([alphaId, beta]);
    const before = (db.prepare('select count(*) c from changes').get() as { c: number }).c;
    const r = await job.test();
    expect(r).toMatchObject({ ok: true, id: 'claude-headless', summary: { title: 'T', source: 'post_hoc', sourceModel: 'qwen3-27b' } });
    expect((db.prepare('select count(*) c from changes').get() as { c: number }).c).toBe(before);
    const bad = await make([fake('claude-headless', { fail: true }), fake('claude-headless', { available: false })]).test();
    expect(bad).toEqual({ ok: false, tried: [{ id: 'claude-headless', message: 'claude-headless failed' }, { id: 'claude-headless', message: '使用できません（接続できないか、上限に達しています）' }] });
  });
  it('test は、そのときの言語の決め打ちの入力を要約器へ渡す', async () => {
    const seen: SummaryInput[] = [];
    const job = new SummaryJob({ db, deviceId: 'd', summarizers: () => [fake('claude-headless', { seen })], live: () => [], hub: hubFor([]), language: () => 'en' });
    await job.test();
    expect(seen[0]!.language).toBe('en');
    expect(/[\u3040-\u30ff\u4e00-\u9fff]/.test(seen[0]!.text)).toBe(false);
  });
});

describe('事後の要約からの状態の提案', () => {
  // ローカルの暦で 10 月 1 日の 23 時 30 分。日をまたぐ直前でも、戻る日は書いた日から数える。
  const NOW = new Date(2026, 9, 1, 23, 30).getTime();
  const proposing = (proposal?: SummaryProposal): Summarizer => ({ id: 'claude-headless', available: async () => true, summarize: async () => (proposal ? { ...out, proposal } : out) });
  const runWith = async (s: Summarizer, live: LiveSessionDto[] = []) => {
    const job = new SummaryJob({ db, deviceId: 'd', summarizers: () => [s], live: () => live, hub: hubFor(live), now: () => NOW, language: () => 'ja' });
    expect(job.enqueue(alphaId, { force: true })).toBe(true);
    await job.idle();
  };

  it('done の提案を post_hoc の候補として書き、要約と同じ 1 回の session.upsert に載せる', async () => {
    await runWith(proposing({ status: 'done', note: '直して main に入れた', returnInDays: null }));
    expect(getSessionState(db, alphaId)?.candidate).toEqual({ status: 'done', note: '直して main に入れた', returnOn: null, returnTime: null, source: 'post_hoc', at: NOW });
    const upserts = sent.filter((e) => e.type === 'session.upsert');
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.type === 'session.upsert' && upserts[0]!.session.state?.candidate?.status).toBe('done');
    expect(sent.map((e) => e.type)).toEqual(['summary.pending', 'session.upsert', 'summary.updated']);
  });
  it('paused の戻る日は、書いたときのローカルの暦から数える', async () => {
    await runWith(proposing({ status: 'paused', note: '本番で確かめる', returnInDays: 3 }));
    expect(getSessionState(db, alphaId)?.candidate).toMatchObject({ status: 'paused', note: '本番で確かめる', returnOn: '2026-10-04', returnTime: '09:00', onReminder: 'resume', source: 'post_hoc' });
  });
  it('日数の無い paused の提案は書かない（2026-11-30）', async () => {
    await runWith(proposing({ status: 'paused', note: '本番で確かめる', returnInDays: null }));
    expect(getSessionState(db, alphaId)?.candidate ?? null).toBeNull();
  });
  it('状態がもう付いていれば書かない', async () => {
    setSessionState(db, 'd', alphaId, { status: 'done', setBy: 'user', now: NOW - 1000 });
    await runWith(proposing({ status: 'paused', note: '本番で確かめる', returnInDays: 1 }));
    expect(getSessionState(db, alphaId)).toMatchObject({ status: 'done', candidate: null });
  });
  it('会話の提案がもうあれば上書きしない', async () => {
    proposeSessionState(db, 'd', alphaId, { status: 'paused', note: '会話の提案', returnOn: '2026-10-05', source: 'in_session', now: NOW - 1000 });
    await runWith(proposing({ status: 'done', note: '直した', returnInDays: null }));
    expect(getSessionState(db, alphaId)?.candidate).toMatchObject({ status: 'paused', note: '会話の提案', source: 'in_session' });
  });
  it('却下した後は書かない', async () => {
    proposeSessionState(db, 'd', alphaId, { status: 'done', note: '直した', returnOn: null, source: 'in_session', now: NOW - 2000 });
    rejectSessionState(db, 'd', alphaId, NOW - 1000);
    await runWith(proposing({ status: 'done', note: '直した', returnInDays: null }));
    expect(getSessionState(db, alphaId)?.candidate ?? null).toBeNull();
  });
  it('動いているセッションには書かない', async () => {
    const live: LiveSessionDto[] = [{ sessionId: SESSION_ALPHA, status: 'idle', name: null, nameSource: null, cwd: '/x', pid: 1 }];
    await runWith(proposing({ status: 'done', note: '直した', returnInDays: null }), live);
    expect(getSessionState(db, alphaId)?.candidate ?? null).toBeNull();
    expect((db.prepare('select source from session_summaries where session_id = ?').get(alphaId) as { source: string }).source).toBe('post_hoc');
  });
  it('提案を返さない古いモデルでは、要約だけを書く', async () => {
    await runWith(proposing(undefined));
    expect(getSessionState(db, alphaId)?.candidate ?? null).toBeNull();
    expect((db.prepare('select title from session_summaries where session_id = ?').get(alphaId) as { title: string }).title).toBe('T');
  });
  it('提案が検査で落ちても、要約は失敗にしない', async () => {
    // 読み取りを通らない偽物で、根拠が空の提案を直接渡す。proposeSessionState は StateInputError を投げる。
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runWith(proposing({ status: 'done', note: '', returnInDays: null }));
    expect(sent.some((e) => e.type === 'summary.failed')).toBe(false);
    expect(sent.at(-1)).toEqual({ type: 'summary.updated', sessionId: alphaId });
    expect(getSessionState(db, alphaId)?.candidate ?? null).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('要約の受け付け方', () => {
  it('force は { force: true } で渡し、真偽値は受けない', () => {
    expectTypeOf<SummaryEnqueueOpts>().toEqualTypeOf<{ force?: boolean; ignoreLive?: boolean }>();
    expectTypeOf<Parameters<SummaryJob['enqueue']>[1]>().toEqualTypeOf<{ force?: boolean; ignoreLive?: boolean } | undefined>();
  });
});
