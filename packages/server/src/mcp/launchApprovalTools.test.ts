import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaunchParams, LaunchPrepAsk, LiveSessionDto } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { getSession } from '../db/queries.ts';
import { onAppNotice } from '../live/appNotice.ts';
import { RunError } from '../runs/errors.ts';
import type { LaunchResult } from '../runs/manager.ts';
import { getLaunchApproval, LAUNCH_APPROVAL_TTL_MS, LAUNCH_MIRROR_LAUNCHING_MS, listLaunchApprovals, markLaunching, requestLaunchApproval } from '../sessions/launchApprovals.ts';
import { isSessionMuted } from '../sessions/states.ts';
import { answerLaunchApproval, recoverLaunchApprovals, sweepLaunchApprovals } from './launchApprovalTools.ts';
import { createSessionTool, type ToolDeps } from './tools.ts';

const ASK: LaunchPrepAsk = { kind: 'memory', models: [{ model: 'qwen', uses: ['$session'], sizeBytes: 10 }], totalBytes: 20, limitBytes: 15, suggest: 'lmstudio/qwen', suggestRef: 'lmstudio/qwen' };
const ASK2: LaunchPrepAsk = { kind: 'unload-manual', model: 'qwen', want: 65_536, blocking: [] };
const asked = (ask: LaunchPrepAsk) => new RunError(409, '続行するにはユーザーの確認が必要です。', { code: 'prep-ask' }, ask);
const okRun = (sessionId: string): LaunchResult => ({ run: { id: 'rA', sessionId, deviceId: 'd', kind: 'start', tmuxName: 'hangar-rA', pid: null, startedAt: 1, endedAt: null, endReason: null, heartbeatAt: 1 }, sessionId, tabs: [] });
const ARGS = { project_id: 'p1', agent: 'opencode', model: 'lmstudio/qwen', prompt: '調べて', name: '調査', silent: true };
const live: LiveSessionDto[] = [];

let db: Db;
let deps: ToolDeps;
let started: LaunchParams[];
let next: (p: LaunchParams) => Promise<LaunchResult>;
let texts: { caller: string; key: string; text: string; notice: { held: string; gone: string } }[];
const sessionCount = () => (db.prepare('select count(*) c from sessions').get() as { c: number }).c;

beforeEach(() => {
  db = openDb(':memory:');
  upsertShared(db, 'projects', { id: 'p1', name: 'alpha', status: 'active', is_scratch: 0 }, 'd');
  db.prepare("insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device, project_id, custom_title) values ('from', 'claude-code', 'pf', '/w', 'd', 1, 'd', 'p1', '調査役')").run();
  db.prepare("insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device, project_id) values ('sNew', 'opencode', 'ses_new', '/w', 'd', 1, 'd', 'p1')").run();
  started = []; texts = [];
  next = async () => { throw asked(ASK); };
  deps = {
    db, deviceId: 'd', port: 4177, live: () => live, usage: () => ({ fiveHour: null, sevenDay: null, updatedAt: 0 }),
    runs: { agentEnabled: () => true, start: (p) => { started.push(p); return next(p); } },
    callerText: (caller, key, text, notice) => { texts.push({ caller, key, text, notice }); },
  };
});
afterEach(() => { db.close(); });

const create = (ctx = { sessionId: 'from' as string | null }, args: Record<string, unknown> = ARGS) => createSessionTool(deps, ctx, args) as Promise<Record<string, unknown>>;

describe('create_session が準備の問いで止まったとき（#882）', () => {
  it('pending_approval と approval_id を返し、承認待ちが 1 行できて、会話の行は残らない', async () => {
    const before = sessionCount();
    const r = await create();
    expect(r).toMatchObject({ status: 'pending_approval', approval_id: expect.any(String) });
    expect(String(r.question)).toContain('lmstudio/qwen');
    expect(String(r.note)).toMatch(/確認待ち/);
    expect(r).not.toHaveProperty('session_id');
    const rows = listLaunchApprovals(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: r.approval_id, from: '調査役', fromSessionId: 'from', agent: 'opencode', model: 'lmstudio/qwen', ask: ASK, state: 'pending' });
    expect(sessionCount()).toBe(before);
  });
  it('同じ呼び出し元の同じ引数は、同じ approval_id を返して行を増やさない', async () => {
    const a = await create();
    const b = await create();
    expect(b.approval_id).toBe(a.approval_id);
    expect(listLaunchApprovals(db)).toHaveLength(1);
  });
  it('依頼元の会話の未読に知らせる。呼び出し元の無い起動（予定）は文を積まず、アプリの知らせだけを出す', async () => {
    await create();
    expect(getSession(db, live, 'from', { deviceId: 'd' })?.unread?.count).toBe(1);
    const got: string[] = [];
    const off = onAppNotice((n) => { got.push(n.text); });
    await create({ sessionId: null, launchedBy: 'schedule' } as never, { ...ARGS, prompt: '予定の調べもの' });
    off();
    expect(got).toEqual(['会話の起動の確認を受信しました']);
    expect(texts).toEqual([]);
    expect(listLaunchApprovals(db).find((x) => x.from === null)).toMatchObject({ fromSessionId: null });
  });
  it('準備以外の失敗は、これまでどおり理由をその場で返す。承認待ちは作らない', async () => {
    next = async () => { throw new RunError(400, '接続先の準備に失敗しました'); };
    await expect(create()).rejects.toThrow('接続先の準備に失敗しました');
    expect(listLaunchApprovals(db)).toEqual([]);
  });
  it('待ちが上限に達したら断る', async () => {
    for (let i = 0; i < 20; i++) await create({ sessionId: 'from' }, { ...ARGS, prompt: `p${i}` });
    await expect(create({ sessionId: 'from' }, { ...ARGS, prompt: 'あふれ' })).rejects.toThrow(/多すぎ/);
  });
});

describe('準備が長引いてから問いが出たとき', () => {
  it('先に preparing で返した起動も、承認待ちにして、答えを待つことを呼び出し元に文で送る', async () => {
    let reject: (e: unknown) => void = () => {};
    deps = { ...deps, launchWaitMs: 5, runs: { agentEnabled: () => true, prepRunning: () => true, start: (_p, hooks) => new Promise((_res, rej) => { hooks?.onPending?.('sNew'); reject = rej; }) } };
    const r = await create();
    expect(r).toMatchObject({ session_id: 'sNew', preparing: true });
    reject(asked(ASK));
    await new Promise((res) => setTimeout(res, 5));
    expect(listLaunchApprovals(db)).toHaveLength(1);
    expect(texts).toHaveLength(1);
    expect(texts[0]!.text).toMatch(/確認が必要/);
  });
});

describe('答えた後の起動', () => {
  const pend = async () => (await create()).approval_id as string;

  it('答え（prepChoice）を添えて同じ引数で起動し、呼び出し元に session_id を含む文を積み、承認待ちを消す', async () => {
    const id = await pend();
    next = async () => okRun('sNew');
    const choice = { singleModel: 'lmstudio/qwen' };
    expect(await answerLaunchApproval(deps, id, { choice })).toBe('launched');
    expect(started.at(-1)).toMatchObject({ projectId: 'p1', agent: 'opencode', model: 'lmstudio/qwen', prompt: '調べて', name: '調査', prepChoice: choice, launchedBy: 'session' });
    expect(isSessionMuted(db, 'sNew')).toBe(true);
    expect(db.prepare('select parent_id from session_spawns where session_id = ?').get('sNew')).toEqual({ parent_id: 'from' });
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatchObject({ caller: 'from' });
    expect(texts[0]!.text).toContain('sNew');
    expect(texts[0]!.text).toContain('http://127.0.0.1:4177/#/session/sNew?device=d');
    expect(listLaunchApprovals(db)).toEqual([]);
  });
  it('答えを受けた間は起動中になり、同時の 2 回目の答えは受けない', async () => {
    const id = await pend();
    let release: (r: LaunchResult) => void = () => {};
    next = () => new Promise((res) => { release = res; });
    const first = answerLaunchApproval(deps, id, { choice: { skip: true } });
    expect(getLaunchApproval(db, id)?.state).toBe('launching');
    expect(await answerLaunchApproval(deps, id, { choice: { skip: true } })).toBe('missing');
    release(okRun('sNew'));
    expect(await first).toBe('launched');
  });
  it('起動し直して別の問いが出たら、同じ承認待ちの問いを新しくして答え待ちに戻す', async () => {
    const id = await pend();
    next = async () => { throw asked(ASK2); };
    expect(await answerLaunchApproval(deps, id, { choice: { skip: true } })).toBe('asked');
    expect(listLaunchApprovals(db)).toHaveLength(1);
    expect(listLaunchApprovals(db)[0]).toMatchObject({ id, ask: ASK2, state: 'pending' });
    expect(texts).toEqual([]);
  });
  it('起動し直して失敗したら、理由を含む文を積み、承認待ちを消す', async () => {
    const id = await pend();
    next = async () => { throw new RunError(400, '接続先の準備に失敗しました: exit 1'); };
    expect(await answerLaunchApproval(deps, id, { choice: {} })).toBe('failed');
    expect(texts).toHaveLength(1);
    expect(texts[0]!.text).toContain('接続先の準備に失敗しました: exit 1');
    expect(listLaunchApprovals(db)).toEqual([]);
  });
  it('「中止」は中止の文を積んで承認待ちを消す。同じ引数の依頼は再び承認待ちになる', async () => {
    const id = await pend();
    expect(await answerLaunchApproval(deps, id, { cancel: true })).toBe('cancelled');
    expect(started).toHaveLength(1);
    expect(texts).toHaveLength(1);
    expect(texts[0]!.text).toMatch(/中止/);
    expect(listLaunchApprovals(db)).toEqual([]);
    const again = await create();
    expect(again).toMatchObject({ status: 'pending_approval' });
    expect(listLaunchApprovals(db)).toHaveLength(1);
  });
  it('無い id は missing', async () => {
    expect(await answerLaunchApproval(deps, 'nope', { cancel: true })).toBe('missing');
  });
  it('呼び出し元の無い起動は、答えた後も文を積まない', async () => {
    const id = (await create({ sessionId: null, launchedBy: 'schedule' } as never)).approval_id as string;
    next = async () => okRun('sNew');
    expect(await answerLaunchApproval(deps, id, { choice: {} })).toBe('launched');
    expect(started.at(-1)).toMatchObject({ launchedBy: 'schedule' });
    expect(texts).toEqual([]);
  });
});

describe('期限', () => {
  it('24 時間を過ぎた承認待ちは掃除され、呼び出し元に期限切れの文が積まれる', async () => {
    const r = await create();
    const t0 = Date.now();
    sweepLaunchApprovals(deps, t0 + 1_000);
    expect(listLaunchApprovals(db)).toHaveLength(1);
    expect(texts).toEqual([]);
    sweepLaunchApprovals(deps, t0 + LAUNCH_APPROVAL_TTL_MS + 1_000);
    expect(listLaunchApprovals(db)).toEqual([]);
    expect(getLaunchApproval(db, r.approval_id as string)).toBeUndefined();
    expect(texts).toHaveLength(1);
    expect(texts[0]!.text).toMatch(/24 時間/);
  });
});

describe('別の PC を指定した起動の承認待ち（#882）', () => {
  const peerRow = (deviceId: string | null) => {
    const r = requestLaunchApproval(db, { fromSessionId: deviceId ? 'from' : null, launchedBy: 'session', args: { agent: 'opencode', peerRequestId: 'o1' }, ask: ASK, now: Date.now(), deviceId, peerRequestId: 'o1' });
    if (r.outcome !== 'pending') throw new Error('not pending');
    return r.id;
  };
  it('別の PC の行（起動先の行と送った側の写し）への答えは peerApproval に渡し、ここでは起動しない', async () => {
    const seen: { id: string; answer: unknown }[] = [];
    deps.peerApproval = { answer: async (row, answer) => { seen.push({ id: row.id, answer }); return 'launched'; }, expired: () => {} };
    const id = peerRow('pc-b');
    expect(await answerLaunchApproval(deps, id, { choice: { skip: true } })).toBe('launched');
    expect(seen).toEqual([{ id, answer: { choice: { skip: true } } }]);
    expect(started).toHaveLength(0);
    expect(texts).toHaveLength(0);
  });
  it('peerApproval が無ければ missing', async () => {
    expect(await answerLaunchApproval(deps, peerRow(null), { cancel: true })).toBe('missing');
  });
  it('期限切れの別の PC の行は peerApproval.expired に渡し、呼び出し元に文を積まない', async () => {
    const gone: string[] = [];
    deps.peerApproval = { answer: async () => 'missing', expired: (row) => { gone.push(row.id); } };
    const id = peerRow('pc-b');
    expect(sweepLaunchApprovals(deps, Date.now() + LAUNCH_APPROVAL_TTL_MS + 1)).toBe(1);
    expect(gone).toEqual([id]);
    expect(texts).toHaveLength(0);
  });
});

describe('回復と後始末（#882）', () => {
  const peerRowOf = (deviceId: string | null, now = Date.now()) => {
    const r = requestLaunchApproval(db, { fromSessionId: deviceId ? 'from' : null, launchedBy: 'session', args: { agent: 'opencode', peerRequestId: 'o1' }, ask: ASK, now, deviceId, peerRequestId: 'o1' });
    if (r.outcome !== 'pending') throw new Error('not pending');
    return r.id;
  };
  it('起動時の回復：起動中の行を答え待ちに戻し、起動先の行だけ peerApproval.resend に渡す', () => {
    const resent: string[] = [];
    deps.peerApproval = { answer: async () => 'missing', expired: () => {}, resend: (row) => { resent.push(row.id); } };
    const target = peerRowOf(null);
    const mirror = requestLaunchApproval(db, { fromSessionId: 'from', launchedBy: 'session', args: { agent: 'opencode', k: 2 }, ask: ASK, now: Date.now(), deviceId: 'pc-b', peerRequestId: 'o2' });
    const local = requestLaunchApproval(db, { fromSessionId: 'from', launchedBy: 'session', args: ARGS, ask: ASK, now: Date.now() });
    const ids = [target, (mirror as { id: string }).id, (local as { id: string }).id];
    for (const id of ids) markLaunching(db, id);
    expect(recoverLaunchApprovals(deps)).toBe(3);
    for (const id of ids) expect(getLaunchApproval(db, id)!.state).toBe('pending');
    expect(resent).toEqual([target]);
  });
  it('掃除は、起動中のまま固まった送った側の写しを答え待ちに戻す', () => {
    const id = peerRowOf('pc-b');
    markLaunching(db, id, 1_000);
    sweepLaunchApprovals(deps, 1_000 + LAUNCH_MIRROR_LAUNCHING_MS);
    expect(getLaunchApproval(db, id)!.state).toBe('pending');
  });
  it('起動が成功したあとの知らせが投げても、launched を返し、行は消えている', async () => {
    const id = (await create() as { approval_id: string }).approval_id;
    next = async () => okRun('sNew');
    deps.callerText = () => { throw new Error('boom'); };
    expect(await answerLaunchApproval(deps, id, { choice: { skip: true } })).toBe('launched');
    expect(listLaunchApprovals(db)).toEqual([]);
  });
});
