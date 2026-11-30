import { beforeEach, describe, expect, it } from 'vitest';
import type { LaunchPrepAsk } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { onRowChange } from '../db/notify.ts';
import { expireLaunchApprovals, getLaunchApproval, LAUNCH_APPROVAL_TTL_MS, LAUNCH_MIRROR_LAUNCHING_MS, LAUNCH_PENDING_MAX, listLaunchApprovals, markLaunching, recoverLaunchingApprovals, revertStaleMirrorLaunching, removeLaunchApproval, replaceLaunchApprovalAsk, requestLaunchApproval } from './launchApprovals.ts';

const ASK: LaunchPrepAsk = { kind: 'memory', models: [{ model: 'qwen', uses: ['$session'], sizeBytes: 10 }], totalBytes: 20, limitBytes: 15, suggest: 'qwen', suggestRef: 'lmstudio/qwen' };
const ASK2: LaunchPrepAsk = { kind: 'unload-manual', model: 'qwen', want: 65_536, blocking: [] };
let db: Db;
const addSession = (id: string, title: string) => {
  db.prepare("insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device, custom_title) values (?, 'claude-code', ?, '/w', 'd', 1, 'd', ?)").run(id, `p-${id}`, title);
};
beforeEach(() => {
  db = openDb(':memory:');
  addSession('from', '調査役');
});
const req = (o: Partial<Parameters<typeof requestLaunchApproval>[1]> = {}) => requestLaunchApproval(db, { fromSessionId: 'from', launchedBy: 'session', args: { project_id: 'p1', agent: 'opencode', model: 'lmstudio/qwen', prompt: 'x' }, ask: ASK, now: 100, ...o }) as { outcome: string; id: string; created?: boolean };

describe('起動の承認待ち', () => {
  it('依頼は 1 行になり、依頼元の題名、起動のモデルを添えて一覧に出る', () => {
    const r = req();
    expect(r).toMatchObject({ outcome: 'pending', created: true });
    expect(listLaunchApprovals(db)).toEqual([{ id: r.id, from: '調査役', fromSessionId: 'from', device: null, agent: 'opencode', model: 'lmstudio/qwen', ask: ASK, requestedAt: 100, state: 'pending' }]);
  });
  it('同じ呼び出し元の同じ引数は、行を増やさず同じ id を返す（引数の並びの違いは同じとみなす）', () => {
    const a = req();
    const b = req({ args: { model: 'lmstudio/qwen', prompt: 'x', agent: 'opencode', project_id: 'p1' }, now: 200 });
    expect(b).toMatchObject({ id: a.id, created: false });
    expect(listLaunchApprovals(db)).toHaveLength(1);
  });
  it('引数か呼び出し元が違えば別の行になる。呼び出し元の無い起動どうしはまとまる', () => {
    const a = req();
    expect(req({ args: { project_id: 'p1', agent: 'opencode', prompt: 'y' } }).id).not.toBe(a.id);
    addSession('other', '別役');
    expect(req({ fromSessionId: 'other' }).id).not.toBe(a.id);
    const n1 = req({ fromSessionId: null, launchedBy: 'schedule' });
    expect(req({ fromSessionId: null, launchedBy: 'schedule' }).id).toBe(n1.id);
    expect(listLaunchApprovals(db).find((x) => x.id === n1.id)).toMatchObject({ from: null, fromSessionId: null });
  });
  it('起動先が他の PC なら、その PC の名前を device に出す', () => {
    db.prepare("insert into devices (id, name, platform, last_seen_at, updated_at, origin_device) values ('win', 'デスクトップ', 'win32', 1, 1, 'win')").run();
    const r = req({ deviceId: 'win' });
    expect(listLaunchApprovals(db).find((x) => x.id === r.id)!.device).toBe('デスクトップ');
  });
  it('上限に達したら、それ以上は積まない', () => {
    for (let i = 0; i < LAUNCH_PENDING_MAX; i++) expect(req({ args: { project_id: 'p1', n: i } }).outcome).toBe('pending');
    expect(req({ args: { project_id: 'p1', n: 999 } }).outcome).toBe('too_many');
  });
  it('問いを替えると同じ行の問いが新しくなり、起動中の行は答え待ちに戻る', () => {
    const r = req();
    expect(markLaunching(db, r.id)).toBe(true);
    expect(markLaunching(db, r.id)).toBe(false);
    expect(listLaunchApprovals(db)[0]!.state).toBe('launching');
    expect(replaceLaunchApprovalAsk(db, r.id, ASK2)).toBe(true);
    expect(listLaunchApprovals(db)[0]).toMatchObject({ id: r.id, ask: ASK2, state: 'pending' });
  });
  it('起動中の行に同じ引数の依頼が来ても、行を増やさずまとめる', () => {
    const r = req();
    markLaunching(db, r.id);
    expect(req()).toMatchObject({ id: r.id, created: false });
  });
  it('行から引数と依頼元を読める。外せば無くなる', () => {
    const r = req();
    expect(getLaunchApproval(db, r.id)).toMatchObject({ id: r.id, fromSessionId: 'from', launchedBy: 'session', args: { project_id: 'p1' }, state: 'pending' });
    removeLaunchApproval(db, r.id);
    expect(getLaunchApproval(db, r.id)).toBeUndefined();
  });
  it('24 時間を過ぎた行は掃除して返す。起動中の行も過ぎれば掃除する', () => {
    const a = req({ now: 0 });
    const b = req({ args: { project_id: 'p1', n: 2 }, now: 10 });
    markLaunching(db, b.id);
    expect(expireLaunchApprovals(db, LAUNCH_APPROVAL_TTL_MS - 1)).toEqual([]);
    const gone = expireLaunchApprovals(db, LAUNCH_APPROVAL_TTL_MS + 5);
    expect(gone.map((g) => g.id)).toEqual([a.id]);
    expect(listLaunchApprovals(db).map((x) => x.id)).toEqual([b.id]);
  });
  it('書き込みは行の変化として通知する（画面へ配るため）', () => {
    const seen: string[] = [];
    const off = onRowChange((c) => { if (c.table === 'launch_approvals') seen.push(c.rowId); });
    const r = req();
    markLaunching(db, r.id);
    removeLaunchApproval(db, r.id);
    off();
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(new Set(seen)).toEqual(new Set([r.id]));
  });
});

describe('起動中のまま残った行の回復（#882）', () => {
  it('起動時の回復は、起動中の行を全部答え待ちに戻し、行の変更を配る', () => {
    const a = req();
    const b = req({ args: { project_id: 'p1', n: 2 }, deviceId: null, peerRequestId: 'o1' });
    const c = req({ args: { project_id: 'p1', n: 3 }, deviceId: 'win', peerRequestId: 'o2' });
    const d = req({ args: { project_id: 'p1', n: 4 } });
    for (const x of [a, b, c]) markLaunching(db, x.id);
    const touched: string[] = [];
    const off = onRowChange((ev) => { if (ev.table === 'launch_approvals') touched.push(ev.rowId); });
    const rows = recoverLaunchingApprovals(db);
    off();
    expect(rows.map((r) => r.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(touched.sort()).toEqual([a.id, b.id, c.id].sort());
    for (const x of [a, b, c, d]) expect(getLaunchApproval(db, x.id)!.state).toBe('pending');
  });
  it('送った側の写しは、起動中になって一定時間を過ぎたら答え待ちに戻す。手元の行と新しい写しは戻さない', () => {
    const mirror = req({ deviceId: 'win', peerRequestId: 'o1' });
    const fresh = req({ args: { project_id: 'p1', n: 2 }, deviceId: 'win', peerRequestId: 'o2' });
    const local = req({ args: { project_id: 'p1', n: 3 } });
    markLaunching(db, mirror.id, 1_000);
    markLaunching(db, fresh.id, 1_000 + LAUNCH_MIRROR_LAUNCHING_MS - 1);
    markLaunching(db, local.id, 1_000);
    const rows = revertStaleMirrorLaunching(db, 1_000 + LAUNCH_MIRROR_LAUNCHING_MS);
    expect(rows.map((r) => r.id)).toEqual([mirror.id]);
    expect(getLaunchApproval(db, mirror.id)!.state).toBe('pending');
    expect(getLaunchApproval(db, fresh.id)!.state).toBe('launching');
    expect(getLaunchApproval(db, local.id)!.state).toBe('launching');
  });
});
