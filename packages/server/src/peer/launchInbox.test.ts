import { describe, expect, it, vi } from 'vitest';
import {
  LAUNCH_PREP_ASK_CODE,
  deriveEpochKeys,
  type LaunchPrepAsk,
  openPeerAnswer,
  PEER_LAUNCH_TTL_MS,
  randomEpochKey,
  sealPeerChatBlob,
  sealPeerLaunch,
  type EpochKeys,
  type LaunchParams,
  type PeerKeyring,
  type PeerLaunchAnswer,
  type PeerLaunchRequest,
} from '@agent-hangar/shared';
import { openDb } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import type { LaunchResult } from '../runs/manager.ts';
import { getSpawn, recordSpawn } from '../sessions/spawns.ts';
import { CloudError } from '../sync/client.ts';
import { RunError } from '../runs/errors.ts';
import { recordPeerRequest } from './outbox.ts';
import { findPeerLaunchApproval, getLaunchApproval, listLaunchApprovals } from '../sessions/launchApprovals.ts';
import { FakeCloudClient } from '../../test/fake-cloud.ts';
import { PEER_ANSWER_RESEND_WINDOW_MS, PeerLaunchInbox, type PeerAccount, type PeerLaunchInboxDeps } from './launchInbox.ts';

const T0 = 1_800_000_000_000;

async function ringOf(epochs: Record<number, string>, cur: number): Promise<PeerKeyring> {
  const keys = new Map<number, EpochKeys>();
  for (const [n, k] of Object.entries(epochs)) keys.set(Number(n), await deriveEpochKeys(Number(n), k));
  return { current: () => keys.get(cur)!, at: (n) => keys.get(n) ?? null };
}

const request = (over: Partial<PeerLaunchRequest> = {}): PeerLaunchRequest => ({
  v: 1, createdAt: T0, parentSessionId: 'parent-1', projectId: 'project-a', scratch: false, agent: 'claude-code', account: '', permissionMode: 'acceptEdits', model: 'sonnet', prompt: 'TODO の先頭をやって', ...over,
});

const started = (sessionId: string): LaunchResult => ({ run: { id: 'run-1', sessionId } as LaunchResult['run'], sessionId, tabs: [] });

const ACCOUNTS: Record<string, PeerAccount> = { 'claude-code:work': { id: 'acc-work', loggedIn: true }, 'claude-code:out': { id: 'acc-out', loggedIn: false }, 'codex:cx': { id: 'acc-cx', loggedIn: true } };

async function setup(o: { start?: (p: LaunchParams) => LaunchResult | Promise<LaunchResult>; ownRing?: PeerKeyring; canProcess?: () => boolean; db?: ReturnType<typeof openDb>; hasAgent?: PeerLaunchInboxDeps['hasAgent']; control?: PeerLaunchInboxDeps['control']; onStarted?: PeerLaunchInboxDeps['onStarted']; onPrepHeld?: PeerLaunchInboxDeps['onPrepHeld']; onPrepMirrored?: PeerLaunchInboxDeps['onPrepMirrored']; accept?: PeerLaunchInboxDeps['accept']; login?: PeerLaunchInboxDeps['login']; images?: PeerLaunchInboxDeps['images'] } = {}) {
  const db = o.db ?? openDb(':memory:');
  const key = randomEpochKey();
  const callerRing = await ringOf({ 1: key }, 1);
  const ring = o.ownRing ?? callerRing;
  let now = T0;
  const a = new FakeCloudClient({ deviceId: 'pc-a', now: () => now });
  const b = a.asDevice('pc-b');
  await b.pullChanges(0, 10);
  const start = vi.fn(o.start ?? (() => started('s-new')));
  const reread = vi.fn(async () => {});
  const inbox = new PeerLaunchInbox({
    db, api: b.peerLaunch, ring: async () => ring, reread, deviceId: 'pc-b', start,
    hasProjectHere: (id) => id === 'project-a',
    accountByName: (agent, name) => ACCOUNTS[`${agent}:${name}`] ?? null,
    hasAgent: o.hasAgent ?? (() => true),
    canProcess: o.canProcess ?? (() => true),
    now: () => now,
    ...(o.control ? { control: o.control } : {}),
    ...(o.accept ? { accept: o.accept } : {}),
    ...(o.login ? { login: o.login } : {}),
    ...(o.images ? { images: o.images } : {}),
    ...(o.onStarted ? { onStarted: o.onStarted } : {}),
    ...(o.onPrepHeld ? { onPrepHeld: o.onPrepHeld } : {}),
    ...(o.onPrepMirrored ? { onPrepMirrored: o.onPrepMirrored } : {}),
  });
  /** pc-a が頼みを置き、pc-b の pull で到着する形を返す。 */
  const post = async (id: string, req: PeerLaunchRequest, sealWith: PeerKeyring = callerRing) => {
    await a.peerLaunch.put({ id, to: 'pc-b', sealed: await sealPeerLaunch(sealWith, { requestId: id, from: 'pc-a', to: 'pc-b' }, req) });
    return (await b.pullChanges(0, 10)).peerLaunches ?? [];
  };
  const answerOf = async (id: string): Promise<PeerLaunchAnswer> => {
    const out = (await a.peerLaunch.outbox(0)).launches.find((l) => l.id === id)!;
    return openPeerAnswer(callerRing, { requestId: id, from: 'pc-a', to: 'pc-b' }, out.sealedAnswer!);
  };
  return { db, a, b, start, reread, inbox, post, answerOf, callerRing, setNow: (t: number) => { now = t; } };
}

describe('PeerLaunchInbox', () => {
  it('同じプロジェクトに起動して started と session_id を答え、結び付きを書く（テスト 2）', async () => {
    const { db, inbox, post, start, answerOf } = await setup();
    await inbox.receive(await post('l1', request()));
    expect(start).toHaveBeenCalledWith({ projectId: 'project-a', launchedBy: 'session', permissionMode: 'acceptEdits', model: 'sonnet', prompt: 'TODO の先頭をやって' });
    expect(await answerOf('l1')).toEqual({ ok: true, sessionId: 's-new', title: 'TODO の先頭をやって' });
    expect(getSpawn(db, 'pc-b', 's-new')).toMatchObject({ parentId: 'parent-1', parentDeviceId: 'pc-a', childDeviceId: 'pc-b' });
    expect(db.prepare('select result, session_id, answered from peer_launches where id = ?').get('l1')).toEqual({ result: 'started', session_id: 's-new', answered: 1 });
  });

  it('画面から人が頼んだ起動（親の会話が空）は、起動して started と答えるが、結び付きも結果の監視も作らない', async () => {
    const onStarted = vi.fn();
    const { db, inbox, post, start, answerOf } = await setup({ onStarted });
    await inbox.receive(await post('l1', request({ parentSessionId: '' })));
    expect(start).toHaveBeenCalledTimes(1);
    // 人が頼んだ起動なので、人のいない起動元は付けない。
    expect(start.mock.calls[0]![0].launchedBy).toBeUndefined();
    expect(await answerOf('l1')).toEqual({ ok: true, sessionId: 's-new', title: 'TODO の先頭をやって' });
    expect(getSpawn(db, 'pc-b', 's-new')).toBeNull();
    expect(onStarted).not.toHaveBeenCalled();
    // send と stop は、起動した会話が要るので、親が空では受けない。
    await inbox.receive(await post('l2', request({ parentSessionId: '', op: 'send', targetSessionId: 's-new', prompt: 'x' })));
    expect(await answerOf('l2')).toEqual({ ok: false, reason: 'bad-payload' });
  });

  it('auto_approve と permission_mode はそのまま通す（D10）。opencode と Codex の欄も組む', async () => {
    const { inbox, post, start } = await setup();
    await inbox.receive(await post('l1', request({ permissionMode: 'bypassPermissions', effort: 'high' })));
    await inbox.receive(await post('l2', request({ agent: 'opencode', permissionMode: '', model: '', mode: 'build', autoApprove: true })));
    await inbox.receive(await post('l3', request({ agent: 'codex', permissionMode: '', mode: 'full-access', model: '' })));
    expect(start.mock.calls[0]![0]).toMatchObject({ permissionMode: 'bypassPermissions', effort: 'high' });
    expect(start.mock.calls[1]![0]).toEqual({ projectId: 'project-a', launchedBy: 'session', agent: 'opencode', mode: 'build', autoApprove: true, prompt: 'TODO の先頭をやって' });
    expect(start.mock.calls[2]![0]).toEqual({ projectId: 'project-a', launchedBy: 'session', agent: 'codex', mode: 'full-access', prompt: 'TODO の先頭をやって' });
  });

  it('silent の頼みは、起動した会話をミュートする。付いていなければしない', async () => {
    const db = openDb(':memory:');
    for (const id of ['s-new', 's-two']) upsertShared(db, 'sessions', { id, provider: 'claude-code', provider_session_id: `u-${id}`, cwd: '/w', home_device: 'pc-b' }, 'pc-b');
    let n = 0;
    const { inbox, post } = await setup({ db, start: () => started(n++ === 0 ? 's-new' : 's-two') });
    await inbox.receive(await post('m1', request({ silent: true })));
    await inbox.receive(await post('m2', request({})));
    const mutedAt = (id: string) => (db.prepare('select muted_at from session_states where session_id = ?').get(id) as { muted_at: number | null } | undefined)?.muted_at ?? null;
    expect(mutedAt('s-new')).not.toBeNull();
    expect(mutedAt('s-two')).toBeNull();
  });

  it('Claude Code の permissionMode default は受けて、start に default を渡す', async () => {
    const { inbox, post, start, answerOf } = await setup();
    await inbox.receive(await post('d1', request({ permissionMode: 'default' })));
    expect(await answerOf('d1')).toEqual({ ok: true, sessionId: 's-new', title: 'TODO の先頭をやって' });
    expect(start.mock.calls[0]![0]).toMatchObject({ projectId: 'project-a', permissionMode: 'default' });
  });

  it('断る理由（テスト 4）：project-missing、account-missing、account-logged-out、agent-missing、bad-payload、expired', async () => {
    const { inbox, post, start, answerOf, setNow } = await setup({ hasAgent: (a) => a === 'claude-code' });
    await inbox.receive(await post('p', request({ projectId: 'nowhere' })));
    await inbox.receive(await post('am', request({ account: 'nobody' })));
    await inbox.receive(await post('lo', request({ account: 'out' })));
    await inbox.receive(await post('ag', request({ agent: 'opencode', permissionMode: '' })));
    await inbox.receive(await post('bp', request({ permissionMode: 'rm -rf' })));
    await inbox.receive(await post('bp2', request({ agent: 'opencode', account: 'work', permissionMode: '' })));
    expect(await answerOf('p')).toEqual({ ok: false, reason: 'project-missing' });
    expect(await answerOf('am')).toEqual({ ok: false, reason: 'account-missing', detail: 'nobody' });
    expect(await answerOf('lo')).toEqual({ ok: false, reason: 'account-logged-out', detail: 'out' });
    expect(await answerOf('ag')).toEqual({ ok: false, reason: 'agent-missing' });
    expect(await answerOf('bp')).toEqual({ ok: false, reason: 'bad-payload' });
    expect(await answerOf('bp2')).toEqual({ ok: false, reason: 'bad-payload' });
    // 時計のずれの余裕を超えて古い頼み。
    setNow(T0 + PEER_LAUNCH_TTL_MS + 6 * 60_000);
    const list = await post('ex', request({ createdAt: T0 }));
    await inbox.receive(list);
    expect(await answerOf('ex')).toEqual({ ok: false, reason: 'expired' });
    expect(start).not.toHaveBeenCalled();
  });

  it('アカウントを名前で突き合わせ、省かれていれば呼び出し元のアカウントの名前を使う（テスト 5）', async () => {
    const { inbox, post, start, answerOf } = await setup();
    await inbox.receive(await post('l1', request({ account: 'work' })));
    await inbox.receive(await post('l2', request({ account: '', callerAccount: 'work' })));
    await inbox.receive(await post('l3', request({ account: '', callerAccount: 'out' })));
    await inbox.receive(await post('l4', request({ account: '' })));
    expect(start.mock.calls[0]![0]).toMatchObject({ account: 'acc-work' });
    expect(start.mock.calls[1]![0]).toMatchObject({ account: 'acc-work' });
    expect(await answerOf('l3')).toMatchObject({ ok: false, reason: 'account-logged-out' });
    expect((start.mock.calls[2]![0] as LaunchParams).account).toBeUndefined();
  });

  it('起動された会話から別の PC への頼みは depth-exceeded（テスト 8）。申告でも同期で到着した結び付きでも断り、同じ PC の入れ子は影響しない', async () => {
    const { db, inbox, post, start, answerOf } = await setup();
    await inbox.receive(await post('l1', request({ spawnedRemotely: true })));
    expect(await answerOf('l1')).toEqual({ ok: false, reason: 'depth-exceeded' });
    // pc-a の会話 p-x は、pc-c から起動されたものと同期で到着している。
    recordSpawn(db, 'pc-a', 'p-x', 'q', T0, { parentDeviceId: 'pc-c', childDeviceId: 'pc-a' });
    await inbox.receive(await post('l2', request({ parentSessionId: 'p-x' })));
    expect(await answerOf('l2')).toEqual({ ok: false, reason: 'depth-exceeded' });
    // pc-a の中の入れ子（親も子も pc-a）は深さに数えない。
    recordSpawn(db, 'pc-a', 'p-y', 'q', T0, { parentDeviceId: 'pc-a', childDeviceId: 'pc-a' });
    await inbox.receive(await post('l3', request({ parentSessionId: 'p-y' })));
    expect(await answerOf('l3')).toMatchObject({ ok: true });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('claim が false なら起動せず、記録もしない', async () => {
    const { b, inbox, post, start, db } = await setup();
    const list = await post('l1', request());
    await b.peerLaunch.claim('l1');
    await inbox.receive(list);
    expect(start).not.toHaveBeenCalled();
    expect(db.prepare('select count(*) as n from peer_launches').get()).toEqual({ n: 0 });
  });

  it('同じ頼みを二度起動しない。同じ DB を使う作り直し（再起動）の後も', async () => {
    const first = await setup();
    const list = await first.post('l1', request());
    await first.inbox.receive(list);
    await first.inbox.receive(list);
    expect(first.start).toHaveBeenCalledTimes(1);
    const second = await setup({ db: first.db });
    await second.inbox.receive(list);
    expect(second.start).not.toHaveBeenCalled();
  });

  it('開けない封は bad-payload で答える（別の鍵、AAD の違う宛先）', async () => {
    const { inbox, post, answerOf, start } = await setup();
    const other = await ringOf({ 1: randomEpochKey() }, 1);
    await inbox.receive(await post('l1', request(), other));
    expect(await answerOf('l1')).toEqual({ ok: false, reason: 'bad-payload' });
    expect(start).not.toHaveBeenCalled();
  });

  it('知らない世代の頼みは keybox を読み直し、鍵が無ければ claim せずに残す', async () => {
    const key2 = randomEpochKey();
    const caller = await ringOf({ 1: randomEpochKey(), 2: key2 }, 2);
    const own = await ringOf({ 1: randomEpochKey() }, 1);
    const { b, reread, inbox, post, start } = await setup({ ownRing: own });
    const list = await post('l1', request(), caller);
    await inbox.receive(list);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    // 受け取られていない（Worker の行は pending のまま）。
    expect((await b.pullChanges(0, 10)).peerLaunches).toHaveLength(1);
  });

  it('答えを送れなかったときは記録を残し、resendAnswers が同じ封で送り直す。409 なら止める', async () => {
    const { b, inbox, post, answerOf, db, setNow } = await setup();
    let fail = true;
    const real = b.peerLaunch.answer;
    vi.spyOn(b.peerLaunch, 'answer').mockImplementation(async (...args) => { if (fail) throw new CloudError(503, 'x'); return real(...args); });
    await inbox.receive(await post('l1', request()));
    expect(db.prepare('select answered from peer_launches where id = ?').get('l1')).toEqual({ answered: 0 });
    fail = false;
    await inbox.resendAnswers();
    expect(await answerOf('l1')).toMatchObject({ ok: true });
    expect(db.prepare('select answered from peer_launches where id = ?').get('l1')).toEqual({ answered: 1 });
    // 送り直しの期間を過ぎたら送らない。
    db.prepare('insert into peer_launches (id, from_device, handled_at, result, sealed_answer, ok, answered) values (?, ?, ?, ?, ?, 1, 0)').run('old', 'pc-a', T0, 'started', '1.eA', );
    setNow(T0 + PEER_ANSWER_RESEND_WINDOW_MS + 1);
    const spy = vi.spyOn(b.peerLaunch, 'answer');
    spy.mockClear();
    await inbox.resendAnswers();
    expect(spy).not.toHaveBeenCalled();
  });

  it('起動に失敗したら launch-failed と理由を答え、結び付きは書かない', async () => {
    const { db, inbox, post, answerOf } = await setup({ start: () => { throw new Error('boom'); } });
    await inbox.receive(await post('l1', request()));
    expect(await answerOf('l1')).toEqual({ ok: false, reason: 'launch-failed', detail: 'boom' });
    expect(db.prepare('select count(*) as n from session_spawns').get()).toEqual({ n: 0 });
  });

  it('扱ってよくない（古い Worker、止まっている）あいだは claim せずに残す', async () => {
    let ok = false;
    const { b, inbox, post, start } = await setup({ canProcess: () => ok });
    const list = await post('l1', request());
    await inbox.receive(list);
    expect(start).not.toHaveBeenCalled();
    expect((await b.pullChanges(0, 10)).peerLaunches).toHaveLength(1);
    ok = true;
    await inbox.receive(list);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('onStarted に prompt の有無を渡す', async () => {
    const onStarted = vi.fn();
    const { inbox, post } = await setup({ onStarted });
    await inbox.receive(await post('l1', request()));
    await inbox.receive(await post('l2', request({ prompt: '' })));
    expect(onStarted.mock.calls.map((c) => [c[0].requestId, c[0].hasPrompt])).toEqual([['l1', true], ['l2', false]]);
  });

  describe('send と stop（D16、テスト 14 の受ける側）', () => {
    const sendReq = (over: Partial<PeerLaunchRequest> = {}): PeerLaunchRequest => request({ op: 'send', targetSessionId: 's-new', scratch: true, projectId: null, account: '', permissionMode: '', model: '', prompt: '続きをお願い', ...over });
    const stopReq = (over: Partial<PeerLaunchRequest> = {}): PeerLaunchRequest => sendReq({ op: 'stop', prompt: '', ...over });

    it('自分が起動した会話への send は入力を入れ、stop は止める。起動はしない', async () => {
      const control = { send: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      const { db, inbox, post, start, answerOf } = await setup({ control });
      await inbox.receive(await post('l1', request()));
      await inbox.receive(await post('s1', sendReq()));
      await inbox.receive(await post('t1', stopReq()));
      expect(start).toHaveBeenCalledTimes(1);
      expect(control.send).toHaveBeenCalledWith('s-new', '続きをお願い');
      expect(control.stop).toHaveBeenCalledWith('s-new');
      expect(await answerOf('s1')).toMatchObject({ ok: true, sessionId: 's-new' });
      expect(await answerOf('t1')).toMatchObject({ ok: true, sessionId: 's-new' });
      expect(db.prepare('select result, session_id from peer_launches where id = ?').get('s1')).toEqual({ result: 'send', session_id: 's-new' });
    });

    it('起動していない会話、別の親の会話、別の PC の親の会話は not-spawned-by-caller で断る', async () => {
      const control = { send: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      const { db, inbox, post, answerOf } = await setup({ control });
      await inbox.receive(await post('l1', request()));
      recordSpawn(db, 'pc-b', 's-local', 'parent-1', T0);
      recordSpawn(db, 'pc-b', 's-other-parent', 'parent-9', T0, { parentDeviceId: 'pc-a' });
      recordSpawn(db, 'pc-b', 's-other-pc', 'parent-1', T0, { parentDeviceId: 'pc-c' });
      for (const [i, target] of ['nowhere', 's-local', 's-other-parent', 's-other-pc'].entries()) {
        await inbox.receive(await post(`s${i}`, sendReq({ targetSessionId: target })));
        await inbox.receive(await post(`t${i}`, stopReq({ targetSessionId: target })));
        expect(await answerOf(`s${i}`)).toEqual({ ok: false, reason: 'not-spawned-by-caller' });
        expect(await answerOf(`t${i}`)).toEqual({ ok: false, reason: 'not-spawned-by-caller' });
      }
      expect(control.send).not.toHaveBeenCalled();
      expect(control.stop).not.toHaveBeenCalled();
    });

    it('人が画面から頼んだ停止（親の会話が空）は、結び付きが無くても止める。親の空の send は bad-payload で断る', async () => {
      const control = { send: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      const { inbox, post, start, answerOf } = await setup({ control });
      await inbox.receive(await post('t1', stopReq({ parentSessionId: '', targetSessionId: 's-any' })));
      await inbox.receive(await post('s1', sendReq({ parentSessionId: '', targetSessionId: 's-any' })));
      expect(control.stop).toHaveBeenCalledWith('s-any');
      expect(control.send).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(await answerOf('t1')).toMatchObject({ ok: true, sessionId: 's-any' });
      expect(await answerOf('s1')).toEqual({ ok: false, reason: 'bad-payload' });
    });

    it('画面からの停止でも、この PC で動いていなければ launch-failed と理由を答える', async () => {
      const control = { send: vi.fn(async () => {}), stop: vi.fn(async () => { throw new Error('the session is not running on this device'); }) };
      const { inbox, post, answerOf } = await setup({ control });
      await inbox.receive(await post('t1', stopReq({ parentSessionId: '', targetSessionId: 's-gone' })));
      expect(await answerOf('t1')).toEqual({ ok: false, reason: 'launch-failed', detail: 'the session is not running on this device' });
    });

    it('入力を入れられなければ launch-failed と理由を答える。bad-payload の形も断る', async () => {
      const control = { send: vi.fn(async () => { throw new Error('no pane'); }), stop: vi.fn(async () => {}) };
      const { inbox, post, answerOf } = await setup({ control });
      await inbox.receive(await post('l1', request()));
      await inbox.receive(await post('s1', sendReq()));
      await inbox.receive(await post('s2', sendReq({ prompt: '   ' })));
      await inbox.receive(await post('s3', sendReq({ targetSessionId: undefined })));
      expect(await answerOf('s1')).toEqual({ ok: false, reason: 'launch-failed', detail: 'no pane' });
      expect(await answerOf('s2')).toEqual({ ok: false, reason: 'bad-payload' });
      expect(await answerOf('s3')).toEqual({ ok: false, reason: 'bad-payload' });
    });

    it('wake は親が空でも通り、結び付きを問わず control.wake を呼ぶ。起動も send も stop もしない', async () => {
      const control = { send: vi.fn(async () => {}), stop: vi.fn(async () => {}), wake: vi.fn(async () => {}) };
      const { inbox, post, start, answerOf } = await setup({ control });
      await inbox.receive(await post('w1', stopReq({ op: 'wake', parentSessionId: '', targetSessionId: 's-paused' })));
      expect(control.wake).toHaveBeenCalledWith('s-paused');
      expect(control.stop).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(await answerOf('w1')).toMatchObject({ ok: true, sessionId: 's-paused' });
    });

    it('wake は作られてから 15 秒より古ければ expired で断り、起動しない', async () => {
      const control = { send: vi.fn(async () => {}), stop: vi.fn(async () => {}), wake: vi.fn(async () => {}) };
      const { inbox, post, answerOf, setNow } = await setup({ control });
      setNow(T0 + 15_001);
      await inbox.receive(await post('w1', stopReq({ op: 'wake', parentSessionId: '', targetSessionId: 's-paused' })));
      expect(control.wake).not.toHaveBeenCalled();
      expect(await answerOf('w1')).toEqual({ ok: false, reason: 'expired' });
    });

    it('wake は Paused でなければ（control.wake が投げれば）launch-failed、親が空の send と同じく wake の本文は空だけ許す', async () => {
      const control = { send: vi.fn(async () => {}), stop: vi.fn(async () => {}), wake: vi.fn(async () => { throw new Error('the session is not paused'); }) };
      const { inbox, post, answerOf } = await setup({ control });
      await inbox.receive(await post('w1', stopReq({ op: 'wake', parentSessionId: '', targetSessionId: 's-x' })));
      await inbox.receive(await post('w2', stopReq({ op: 'wake', parentSessionId: '', targetSessionId: 's-x', prompt: 'x' })));
      expect(await answerOf('w1')).toEqual({ ok: false, reason: 'launch-failed', detail: 'the session is not paused' });
      expect(await answerOf('w2')).toEqual({ ok: false, reason: 'bad-payload' });
    });

    it('wake の口が無ければ launch-failed', async () => {
      const control = { send: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      const { inbox, post, answerOf } = await setup({ control });
      await inbox.receive(await post('w1', stopReq({ op: 'wake', parentSessionId: '', targetSessionId: 's-x' })));
      expect(await answerOf('w1')).toEqual({ ok: false, reason: 'launch-failed', detail: 'unsupported' });
    });

    it('op の欄が無い頼みは今までどおり起動、知らない op は封じられない', async () => {
      const { inbox, post, start, answerOf } = await setup();
      await inbox.receive(await post('l1', request()));
      await inbox.receive(await post('l2', { ...request(), op: 'launch' }));
      expect(start).toHaveBeenCalledTimes(2);
      // 知らない op は、封じる側が断る（開く側も同じ検査で bad-payload にする）。
      await expect(post('l3', { ...request(), op: 'restart' as never })).rejects.toThrow();
      void answerOf;
    });
  });

  it('peer_launches の表は版 49 にある', () => {
    const db = openDb(':memory:');
    expect((db.prepare("select name from pragma_table_info('peer_launches')").all() as { name: string }[]).map((r) => r.name)).toEqual(['id', 'from_device', 'handled_at', 'result', 'sealed_answer', 'ok', 'answered', 'session_id', 'parent_session_id']);
    void upsertShared;
  });
});

describe('PeerLaunchInbox: 起動に添えた画像', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]);
  /** 頼んだ PC（pc-a）が置いた封を、宛先ごとに持つ。 */
  const blobsOf = () => {
    const store = new Map<string, Uint8Array>();
    const saved: { name: string; bytes: Uint8Array }[] = [];
    const removed: string[][] = [];
    const io: NonNullable<PeerLaunchInboxDeps['images']> = {
      fetch: async (askId, from, n) => { const b = store.get(`${askId}/${from}/${n}`); if (!b) throw new CloudError(404, 'not found'); return b; },
      save: (name, bytes) => { saved.push({ name, bytes }); return `/home/me/.agent-hangar/drops/1-0-${name}`; },
      remove: (paths) => { removed.push(paths); },
    };
    return { store, saved, removed, io };
  };

  it('画像を取って開き、drops に置いて、文の末尾にパスを足して起動する。題は元の文から作る', async () => {
    const x = blobsOf();
    const { inbox, post, start, answerOf, callerRing } = await setup({ images: x.io });
    const route = { requestId: 'l1', from: 'pc-a', to: 'pc-b' };
    x.store.set('l1/pc-a/0', await sealPeerChatBlob(callerRing, route, 0, PNG));
    x.store.set('l1/pc-a/1', await sealPeerChatBlob(callerRing, route, 1, PNG));
    await inbox.receive(await post('l1', request({ parentSessionId: '', prompt: 'これみて', images: [{ n: 0, mime: 'image/png', bytes: 5 }, { n: 1, mime: 'image/webp', bytes: 5 }] })));
    expect(x.saved.map((s) => s.name)).toEqual(['peer-1.png', 'peer-2.webp']);
    expect(x.saved[0]!.bytes).toEqual(PNG);
    expect(start.mock.calls[0]![0].prompt).toBe('これみて\n\n/home/me/.agent-hangar/drops/1-0-peer-1.png\n/home/me/.agent-hangar/drops/1-0-peer-2.webp');
    expect(await answerOf('l1')).toEqual({ ok: true, sessionId: 's-new', title: 'これみて' });
  });

  it('取れない画像が 1 枚でもあれば、置いた分を消して image-missing で断る。起動しない', async () => {
    const x = blobsOf();
    const { inbox, post, start, answerOf, callerRing } = await setup({ images: x.io });
    x.store.set('l1/pc-a/0', await sealPeerChatBlob(callerRing, { requestId: 'l1', from: 'pc-a', to: 'pc-b' }, 0, PNG));
    await inbox.receive(await post('l1', request({ parentSessionId: '', images: [{ n: 0, mime: 'image/png', bytes: 5 }, { n: 1, mime: 'image/png', bytes: 5 }] })));
    expect(start).not.toHaveBeenCalled();
    expect(x.removed).toEqual([['/home/me/.agent-hangar/drops/1-0-peer-1.png']]);
    expect(await answerOf('l1')).toEqual({ ok: false, reason: 'image-missing' });
  });

  it('別の頼みの封（宛先が違う）は開けないので断る。画像の口が無い組み立ても断る', async () => {
    const x = blobsOf();
    const { inbox, post, start, answerOf, callerRing } = await setup({ images: x.io });
    x.store.set('l1/pc-a/0', await sealPeerChatBlob(callerRing, { requestId: 'other', from: 'pc-a', to: 'pc-b' }, 0, PNG));
    await inbox.receive(await post('l1', request({ parentSessionId: '', images: [{ n: 0, mime: 'image/png', bytes: 5 }] })));
    expect(await answerOf('l1')).toEqual({ ok: false, reason: 'image-missing' });
    const bare = await setup();
    await bare.inbox.receive(await bare.post('l2', request({ parentSessionId: '', images: [{ n: 0, mime: 'image/png', bytes: 5 }] })));
    expect(await bare.answerOf('l2')).toEqual({ ok: false, reason: 'image-missing' });
    expect(start).not.toHaveBeenCalled();
    expect(bare.start).not.toHaveBeenCalled();
  });

  it('起動に失敗したら、置いた画像を消す', async () => {
    const x = blobsOf();
    const { inbox, post, answerOf, callerRing } = await setup({ images: x.io, start: () => { throw new Error('だめ'); } });
    x.store.set('l1/pc-a/0', await sealPeerChatBlob(callerRing, { requestId: 'l1', from: 'pc-a', to: 'pc-b' }, 0, PNG));
    await inbox.receive(await post('l1', request({ parentSessionId: '', images: [{ n: 0, mime: 'image/png', bytes: 5 }] })));
    expect(x.removed).toEqual([['/home/me/.agent-hangar/drops/1-0-peer-1.png']]);
    expect(await answerOf('l1')).toMatchObject({ ok: false, reason: 'launch-failed' });
  });
});

describe('PeerLaunchInbox: 受ける側の設定', () => {
  const noLaunch = () => ({ launch: false, send: true });

  it('起動を受けない設定なら、起こさずに refused-by-setting と答え、結び付きを作らない', async () => {
    const { db, inbox, post, start, answerOf } = await setup({ accept: noLaunch });
    await inbox.receive(await post('l1', request()));
    await inbox.receive(await post('l2', request({ parentSessionId: '' })));
    expect(start).not.toHaveBeenCalled();
    expect(await answerOf('l1')).toEqual({ ok: false, reason: 'refused-by-setting' });
    expect(await answerOf('l2')).toEqual({ ok: false, reason: 'refused-by-setting' });
    expect(db.prepare('select result from peer_launches where id = ?').get('l1')).toEqual({ result: 'refused-by-setting' });
  });

  it('起動を受けない設定なら wake も断る。stop と send は通る', async () => {
    const control = { send: vi.fn(async () => {}), stop: vi.fn(), wake: vi.fn() };
    const { db, inbox, post, answerOf } = await setup({ accept: noLaunch, control });
    recordSpawn(db, 'pc-b', 's-child', 'parent-1', T0, { parentDeviceId: 'pc-a' });
    await inbox.receive(await post('w1', request({ op: 'wake', targetSessionId: 's-child', parentSessionId: '', prompt: '' })));
    expect(await answerOf('w1')).toEqual({ ok: false, reason: 'refused-by-setting' });
    expect(control.wake).not.toHaveBeenCalled();
    await inbox.receive(await post('s1', request({ op: 'send', targetSessionId: 's-child', prompt: '続けて' })));
    await inbox.receive(await post('k1', request({ op: 'stop', targetSessionId: 's-child', prompt: '' })));
    expect(control.send).toHaveBeenCalledWith('s-child', '続けて');
    expect(control.stop).toHaveBeenCalledWith('s-child');
  });

  it('送信を受けない設定なら send を断る。起動と stop は通る', async () => {
    const control = { send: vi.fn(async () => {}), stop: vi.fn() };
    const { db, inbox, post, start, answerOf } = await setup({ accept: () => ({ launch: true, send: false }), control });
    recordSpawn(db, 'pc-b', 's-child', 'parent-1', T0, { parentDeviceId: 'pc-a' });
    await inbox.receive(await post('s1', request({ op: 'send', targetSessionId: 's-child', prompt: '続けて' })));
    expect(await answerOf('s1')).toEqual({ ok: false, reason: 'refused-by-setting' });
    expect(control.send).not.toHaveBeenCalled();
    await inbox.receive(await post('k1', request({ op: 'stop', targetSessionId: 's-child', prompt: '' })));
    expect(control.stop).toHaveBeenCalled();
    await inbox.receive(await post('l1', request()));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('設定は頼みのたびに読み直す', async () => {
    let launch = false;
    const { inbox, post, start } = await setup({ accept: () => ({ launch, send: true }) });
    await inbox.receive(await post('l1', request()));
    launch = true;
    await inbox.receive(await post('l2', request()));
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe('別の PC のアカウントのログインの頼み', () => {
  const loginReq = (over: Partial<PeerLaunchRequest> = {}): PeerLaunchRequest => request({ op: 'login', parentSessionId: '', projectId: null, scratch: true, account: 'work', permissionMode: '', model: '', prompt: '', ...over });
  const codeReq = (over: Partial<PeerLaunchRequest> = {}): PeerLaunchRequest => loginReq({ op: 'login-code', prompt: 'abc-123', loginUrl: 'https://claude.ai/login?x=1', ...over });
  const cancelReq = (over: Partial<PeerLaunchRequest> = {}): PeerLaunchRequest => loginReq({ op: 'login-cancel', ...over });
  const mk = (over: { start?: ReturnType<typeof vi.fn<(id: string) => 'started' | 'running' | 'no-claude'>>; cancel?: ReturnType<typeof vi.fn<(id: string) => boolean>> } = {}) => ({
    start: vi.fn<(id: string) => 'started' | 'running' | 'no-claude'>(() => 'started'),
    submit: vi.fn<(id: string, code: string, url?: string) => Promise<'ok' | 'rejected' | 'mismatch' | 'not-running'>>(async () => 'ok'),
    cancel: vi.fn<(id: string) => boolean>(() => true),
    ...over,
  });

  it('login は名前のアカウントでログインを始め、started でも running でも ok と答える。起動も結び付きも作らない', async () => {
    const login = mk();
    const { db, inbox, post, start, answerOf } = await setup({ login });
    await inbox.receive(await post('g1', loginReq()));
    expect(login.start).toHaveBeenCalledWith('acc-work');
    expect(await answerOf('g1')).toMatchObject({ ok: true });
    login.start.mockReturnValue('running');
    await inbox.receive(await post('g2', loginReq()));
    expect(await answerOf('g2')).toMatchObject({ ok: true });
    expect(start).not.toHaveBeenCalled();
    expect(db.prepare('select result from peer_launches where id = ?').get('g1')).toEqual({ result: 'login' });
  });

  it('名前のアカウントが無ければ account-missing、claude が無ければ agent-missing', async () => {
    const login = mk({ start: vi.fn<(id: string) => 'started' | 'running' | 'no-claude'>(() => 'no-claude') });
    const { inbox, post, answerOf } = await setup({ login });
    await inbox.receive(await post('g1', loginReq({ account: 'nobody' })));
    expect(await answerOf('g1')).toEqual({ ok: false, reason: 'account-missing', detail: 'nobody' });
    await inbox.receive(await post('g2', loginReq()));
    expect(await answerOf('g2')).toEqual({ ok: false, reason: 'agent-missing' });
    const none = await setup({ login: mk(), hasAgent: () => false });
    await none.inbox.receive(await none.post('g3', loginReq()));
    expect(await none.answerOf('g3')).toEqual({ ok: false, reason: 'agent-missing' });
  });

  it('起動を受けない設定なら login と login-code を断り、login-cancel は受ける', async () => {
    const login = mk();
    const { inbox, post, answerOf } = await setup({ login, accept: () => ({ launch: false, send: true }) });
    await inbox.receive(await post('g1', loginReq()));
    await inbox.receive(await post('g2', codeReq()));
    await inbox.receive(await post('g3', cancelReq()));
    expect(await answerOf('g1')).toEqual({ ok: false, reason: 'refused-by-setting' });
    expect(await answerOf('g2')).toEqual({ ok: false, reason: 'refused-by-setting' });
    expect(await answerOf('g3')).toMatchObject({ ok: true });
    expect(login.start).not.toHaveBeenCalled();
    expect(login.submit).not.toHaveBeenCalled();
    expect(login.cancel).toHaveBeenCalledWith('acc-work');
  });

  it('作られてから開始は 20 秒、コードと中止は 30 秒を超えた頼みは expired で断る', async () => {
    const login = mk();
    const { inbox, post, answerOf, setNow } = await setup({ login });
    setNow(T0 + 21_000);
    await inbox.receive(await post('g1', loginReq()));
    await inbox.receive(await post('g2', codeReq({ createdAt: T0 + 21_000 - 29_000 })));
    await inbox.receive(await post('g3', codeReq({ createdAt: T0 + 21_000 - 31_000 })));
    await inbox.receive(await post('g4', cancelReq()));
    // 相手が止まっている間に置かれた古い中止が、後で始めた別のログインを止めないようにする。
    await inbox.receive(await post('g5', cancelReq({ createdAt: T0 + 21_000 - 31_000 })));
    expect(await answerOf('g1')).toEqual({ ok: false, reason: 'expired' });
    expect(await answerOf('g2')).toMatchObject({ ok: true });
    expect(await answerOf('g3')).toEqual({ ok: false, reason: 'expired' });
    expect(await answerOf('g4')).toMatchObject({ ok: true });
    expect(await answerOf('g5')).toEqual({ ok: false, reason: 'expired' });
    expect(login.start).not.toHaveBeenCalled();
    expect(login.cancel).toHaveBeenCalledTimes(1);
  });

  it('login-code は URL とコードを渡し、結果を ok と断りの理由に写す', async () => {
    const results = ['ok', 'rejected', 'mismatch', 'not-running'] as const;
    const reasons = [null, 'code-rejected', 'code-mismatch', 'login-not-running'] as const;
    const login = mk();
    const { inbox, post, answerOf } = await setup({ login });
    for (let i = 0; i < results.length; i++) {
      login.submit.mockResolvedValueOnce(results[i]!);
      await inbox.receive(await post(`c${i}`, codeReq()));
      const ans = await answerOf(`c${i}`);
      if (reasons[i] === null) expect(ans).toMatchObject({ ok: true });
      else expect(ans).toEqual({ ok: false, reason: reasons[i] });
    }
    expect(login.submit).toHaveBeenCalledWith('acc-work', 'abc-123', 'https://claude.ai/login?x=1');
  });

  it('login-cancel は止めたかどうかによらず ok と答える', async () => {
    const login = mk({ cancel: vi.fn<(id: string) => boolean>(() => false) });
    const { inbox, post, answerOf } = await setup({ login });
    await inbox.receive(await post('x1', cancelReq()));
    expect(await answerOf('x1')).toMatchObject({ ok: true });
  });

  it('形が違えば bad-payload：親が空でない、claude-code でない、コードが空か長すぎる、login の本文が空でない', async () => {
    const login = mk();
    const { inbox, post, answerOf } = await setup({ login });
    const bad: [string, PeerLaunchRequest][] = [
      ['b1', loginReq({ parentSessionId: 'p' })],
      ['b2', loginReq({ agent: 'codex' })],
      ['b3', codeReq({ prompt: '   ' })],
      ['b4', codeReq({ prompt: 'x'.repeat(201) })],
      ['b5', loginReq({ prompt: 'x' })],
      ['b6', cancelReq({ prompt: 'x' })],
      ['b7', loginReq({ account: '' })],
      ['b8', codeReq({ loginUrl: undefined })],
    ];
    for (const [id, r] of bad) await inbox.receive(await post(id, r));
    for (const [id] of bad) expect(await answerOf(id)).toEqual({ ok: false, reason: 'bad-payload' });
    expect(login.start).not.toHaveBeenCalled();
  });

  it('login の口が無ければ launch-failed', async () => {
    const { inbox, post, answerOf } = await setup();
    await inbox.receive(await post('g1', loginReq()));
    expect(await answerOf('g1')).toEqual({ ok: false, reason: 'launch-failed', detail: 'unsupported' });
  });
});

describe('起動前の準備の問い（#882、別の PC を指定した起動）', () => {
  const ASK: LaunchPrepAsk = { kind: 'unload-manual', model: 'qwen', want: 65536, blocking: [{ instanceId: 'i1', model: 'llama', sizeBytes: 10, context: null }] };
  const ASK2: LaunchPrepAsk = { ...ASK, model: 'qwen-2' };
  const asked = (ask: LaunchPrepAsk) => new RunError(409, 'asked', { code: LAUNCH_PREP_ASK_CODE }, ask);
  const oc = () => request({ agent: 'opencode', account: '', permissionMode: '', model: 'lmstudio/qwen', name: '調べ物' });
  const outboxOf = async (a: { peerLaunch: { outbox(since: number): Promise<{ launches: { id: string; status: string }[] }> } }, id: string) => (await a.peerLaunch.outbox(0)).launches.find((l) => l.id === id);

  it('起動先：承認待ちの作成時刻は、元の頼みの作成時刻にそろえる（24 時間の期限の起点）', async () => {
    const { db, inbox, post } = await setup({ start: () => { throw asked(ASK); } });
    await inbox.receive(await post('l1', oc()));
    expect(findPeerLaunchApproval(db, 'l1', null)!.requestedAt).toBe(T0);
  });

  it('起動先：回復した行は、元の頼みがまだ保留中なら送った側へ問いを送り直し、保留が無ければ送らない', async () => {
    const onPrepHeld = vi.fn();
    const { db, inbox, post } = await setup({ start: () => { throw asked(ASK); }, onPrepHeld });
    await inbox.receive(await post('l1', oc()));
    onPrepHeld.mockClear();
    const row = findPeerLaunchApproval(db, 'l1', null)!;
    inbox.resendHeldAsk(row);
    expect(onPrepHeld).toHaveBeenCalledWith(expect.objectContaining({ approvalId: row.id, requestId: 'l1', from: 'pc-a', ask: ASK }));
    onPrepHeld.mockClear();
    db.prepare("update peer_launches set result = 'expired' where id = 'l1'").run();
    inbox.resendHeldAsk(row);
    expect(onPrepHeld).not.toHaveBeenCalled();
  });

  it('起動先：準備が問いを出したら、答えを保留して承認待ちを作り、送った側へ知らせる口を呼ぶ', async () => {
    const onPrepHeld = vi.fn();
    const { db, a, inbox, post } = await setup({ start: () => { throw asked(ASK); }, onPrepHeld });
    await inbox.receive(await post('l1', oc()));
    expect((await outboxOf(a, 'l1'))?.status).toBe('claimed');
    expect(db.prepare('select result, answered, sealed_answer from peer_launches where id = ?').get('l1')).toEqual({ result: 'held', answered: 0, sealed_answer: null });
    const row = findPeerLaunchApproval(db, 'l1', null)!;
    expect(row).toMatchObject({ state: 'pending', deviceId: null, fromSessionId: null, agent: 'opencode', model: 'lmstudio/qwen', ask: ASK });
    expect(onPrepHeld).toHaveBeenCalledWith(expect.objectContaining({ approvalId: row.id, requestId: 'l1', from: 'pc-a', ask: ASK }));
    // 同じ頼みを読み直しても、行は増えない。
    await inbox.receive(await post('l1', oc()));
    expect(listLaunchApprovals(db)).toHaveLength(1);
  });

  it('画面から頼んだ起動（親の会話が空）は、今までどおり launch-failed で答える', async () => {
    const { db, inbox, post, answerOf } = await setup({ start: () => { throw asked(ASK); } });
    await inbox.receive(await post('l1', { ...oc(), parentSessionId: '' }));
    expect(await answerOf('l1')).toMatchObject({ ok: false, reason: 'launch-failed' });
    expect(listLaunchApprovals(db)).toHaveLength(0);
  });

  it('起動先で答えると、答えを添えて起動し、元の頼みに started を答え、承認待ちを消す', async () => {
    const onStarted = vi.fn();
    let n = 0;
    const { db, inbox, post, start, answerOf } = await setup({ start: () => { if (n++ === 0) throw asked(ASK); return started('s-new'); }, onStarted });
    await inbox.receive(await post('l1', oc()));
    const row = findPeerLaunchApproval(db, 'l1', null)!;
    expect(await inbox.answerHeld(row.id, { choice: { unload: ['i1'] } })).toBe('launched');
    expect(start.mock.calls[1]![0]).toMatchObject({ projectId: 'project-a', agent: 'opencode', prepChoice: { unload: ['i1'] } });
    expect(await answerOf('l1')).toEqual({ ok: true, sessionId: 's-new', title: 'TODO の先頭をやって' });
    expect(getLaunchApproval(db, row.id)).toBeUndefined();
    expect(getSpawn(db, 'pc-b', 's-new')).toMatchObject({ parentId: 'parent-1', parentDeviceId: 'pc-a' });
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(db.prepare('select result, answered from peer_launches where id = ?').get('l1')).toEqual({ result: 'started', answered: 1 });
    // 2 回目の答えは受けない。
    expect(await inbox.answerHeld(row.id, { cancel: true })).toBe('missing');
  });

  it('起動し直して別の問いが出たら、同じ行の問いを替えて送った側へ知らせ直す。失敗なら理由を答える', async () => {
    const onPrepHeld = vi.fn();
    let n = 0;
    const { db, inbox, post, answerOf } = await setup({ start: () => { n++; if (n === 1) throw asked(ASK); if (n === 2) throw asked(ASK2); throw new Error('no memory'); }, onPrepHeld });
    await inbox.receive(await post('l1', oc()));
    const id = findPeerLaunchApproval(db, 'l1', null)!.id;
    expect(await inbox.answerHeld(id, { choice: {} })).toBe('asked');
    expect(getLaunchApproval(db, id)).toMatchObject({ state: 'pending', ask: ASK2 });
    expect(onPrepHeld).toHaveBeenCalledTimes(2);
    expect(await inbox.answerHeld(id, { choice: { skip: true } })).toBe('failed');
    expect(await answerOf('l1')).toEqual({ ok: false, reason: 'launch-failed', detail: 'no memory' });
    expect(getLaunchApproval(db, id)).toBeUndefined();
  });

  it('中止は prep-cancelled、期限切れは expired で元の頼みに答える', async () => {
    const { db, inbox, post, answerOf } = await setup({ start: () => { throw asked(ASK); } });
    await inbox.receive(await post('l1', oc()));
    await inbox.receive(await post('l2', { ...oc(), name: '別' }));
    expect(await inbox.answerHeld(findPeerLaunchApproval(db, 'l1', null)!.id, { cancel: true })).toBe('cancelled');
    expect(await answerOf('l1')).toEqual({ ok: false, reason: 'prep-cancelled' });
    const row = findPeerLaunchApproval(db, 'l2', null)!;
    await inbox.expireHeld(row);
    expect(await answerOf('l2')).toEqual({ ok: false, reason: 'expired' });
  });

  it('送った側からの答え（prep-answer）で起動する。送った PC でなければ断り、承認待ちは残す', async () => {
    let n = 0;
    const { db, a, b, inbox, post, start, answerOf, callerRing } = await setup({ start: () => { if (n++ === 0) throw asked(ASK); return started('s-new'); } });
    await inbox.receive(await post('l1', oc()));
    const id = findPeerLaunchApproval(db, 'l1', null)!.id;
    const reply = (over: Partial<PeerLaunchRequest> = {}): PeerLaunchRequest => ({ ...request({ parentSessionId: '', projectId: null, scratch: true, agent: 'opencode', account: '', permissionMode: '', model: '', prompt: '' }), op: 'prep-answer', prepFor: 'l1', prepChoice: { skip: true }, ...over });
    // 第三の PC（pc-c）が名乗っても受けない。
    const c = a.asDevice('pc-c');
    await c.peerLaunch.put({ id: 'x1', to: 'pc-b', sealed: await sealPeerLaunch(callerRing, { requestId: 'x1', from: 'pc-c', to: 'pc-b' }, reply()) });
    await inbox.receive((await b.pullChanges(0, 10)).peerLaunches ?? []);
    expect(getLaunchApproval(db, id)).toMatchObject({ state: 'pending' });
    expect(start).toHaveBeenCalledTimes(1);
    await inbox.receive(await post('r1', reply()));
    expect(await answerOf('r1')).toEqual({ ok: true, sessionId: '', title: '' });
    // 答えの起動は受け取りの後に順に走る。
    await inbox.resendAnswers();
    expect(start.mock.calls[1]![0]).toMatchObject({ prepChoice: { skip: true } });
    expect(await answerOf('l1')).toMatchObject({ ok: true, sessionId: 's-new' });
    expect(getLaunchApproval(db, id)).toBeUndefined();
  });

  it('送った側：自分が置いた起動の頼みへの問い（prep-ask）なら写しを作り、問いが替われば同じ行を替える', async () => {
    const onPrepMirrored = vi.fn();
    const { db, inbox, post } = await setup({ onPrepMirrored });
    // pc-b が pc-a に頼んだ起動 o1 の問いが、pc-a から到着する。
    recordPeerRequest(db, { requestId: 'o1', to: 'pc-a', callerSessionId: 'caller-1', now: T0 });
    const ask = (over: Partial<PeerLaunchRequest> = {}): PeerLaunchRequest => ({ ...request({ parentSessionId: '', projectId: null, scratch: true, agent: 'opencode', account: '', permissionMode: '', model: 'lmstudio/qwen', prompt: '', name: '調べ物' }), op: 'prep-ask', prepFor: 'o1', prepAsk: ASK, ...over });
    await inbox.receive(await post('q1', ask()));
    const row = findPeerLaunchApproval(db, 'o1', 'pc-a')!;
    expect(row).toMatchObject({ state: 'pending', deviceId: 'pc-a', fromSessionId: 'caller-1', agent: 'opencode', model: 'lmstudio/qwen', ask: ASK });
    expect(onPrepMirrored).toHaveBeenCalledWith(expect.objectContaining({ approvalId: row.id, created: true, callerSessionId: 'caller-1', name: '調べ物' }));
    await inbox.receive(await post('q2', ask({ prepAsk: ASK2 })));
    expect(listLaunchApprovals(db)).toHaveLength(1);
    expect(getLaunchApproval(db, row.id)).toMatchObject({ ask: ASK2 });
    // 自分の頼みでないもの（記録の無い頼み）には写しを作らない。
    await inbox.receive(await post('q3', ask({ prepFor: 'other' })));
    expect(listLaunchApprovals(db)).toHaveLength(1);
  });
});
