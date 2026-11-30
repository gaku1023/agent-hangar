import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deriveEpochKeys, PEER_LAUNCH_TTL_MS, randomEpochKey, sealPeerAnswer, sealPeerResult,
  type LiveSessionDto, type PeerKeyring, type PeerLaunchApi, type PeerLaunchResult, type PeerRoute,
} from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { softDeleteShared, upsertShared } from '../db/shared.ts';
import { ensureSession } from '../indexer/write.ts';
import { acceptsResultFrom, forgetSpawn, getSpawn } from '../sessions/spawns.ts';
import { listLaunchApprovals, requestLaunchApproval } from '../sessions/launchApprovals.ts';
import { FakeCloudClient } from '../../test/fake-cloud.ts';
import { getPeerRequest, PEER_DELIVERY_MAX_PER_CALLER, PEER_OUTBOX_KEEP_MS, PEER_REQUEST_ANSWER_MS, PEER_DELIVERY_NOTICE_MS, PeerOutbox, recordPeerRequest, SCREEN_CALLER } from './outbox.ts';

const ME = 'pc-a';
const PEER = 'pc-b';
const REQ = 'req-1';
const route: PeerRoute = { requestId: REQ, from: ME, to: PEER };
const SEALED = '1.c2VhbGVk';

let db: Db;
let clock: { t: number };
let a: FakeCloudClient;
let b: FakeCloudClient;
let ring: PeerKeyring;
let live: LiveSessionDto[];
let injected: { id: string; text: string }[];
let notices: { id: string | null; text: string; anchor: string | null }[];
let injectOk: boolean;
/** 呼び出し元の画面が、知らせを打ってよい状態か（確認が無く、入力欄が空）。 */
let screen: boolean;
/** 保留の見直しの時計に積まれた処理（試験の中では自分で回す）。 */
let later: (() => void)[];
let caller: string;
let ob: PeerOutbox;
let api: PeerLaunchApi;

const entry = (sessionId: string, status: LiveSessionDto['status'], over: Partial<LiveSessionDto> = {}): LiveSessionDto => ({ sessionId, status, name: null, nameSource: null, cwd: '/w', pid: 1, ...over });

async function ringOf(): Promise<PeerKeyring> {
  const keys = await deriveEpochKeys(1, randomEpochKey());
  return { current: () => keys, at: (n) => (n === 1 ? keys : null) };
}

/** 頼みを置き、記録するところまで。 */
async function place(id = REQ): Promise<void> {
  await a.peerLaunch.put({ id, to: PEER, sealed: SEALED });
  recordPeerRequest(db, { requestId: id, to: PEER, callerSessionId: caller, now: clock.t });
}
/** 他の PC が受け取って started と答えたところまで。 */
async function started(sessionId = 'child-1', id = REQ): Promise<void> {
  await b.peerLaunch.claim(id);
  await b.peerLaunch.answer(id, true, await sealPeerAnswer(ring, { ...route, requestId: id }, { ok: true, sessionId, title: 'worker' }));
}
async function refused(reason: 'project-missing' | 'account-logged-out', id = REQ): Promise<void> {
  await b.peerLaunch.claim(id);
  await b.peerLaunch.answer(id, false, await sealPeerAnswer(ring, { ...route, requestId: id }, { ok: false, reason }));
}
async function result(seq: number, over: Partial<PeerLaunchResult> = {}, r: PeerRoute = route): Promise<void> {
  const body: PeerLaunchResult = { v: 1, at: clock.t, sessionId: 'child-1', title: 'worker', reason: 'idle', summary: '要約です', status: 'in_progress', lastReply: '最後の返答です', truncated: false, ...over };
  await b.peerLaunch.postResult(r.requestId, { seq, sealed: await sealPeerResult(ring, r, seq, body) });
}

beforeEach(async () => {
  db = openDb(':memory:');
  clock = { t: 1_000_000 };
  a = new FakeCloudClient({ deviceId: ME, now: () => clock.t });
  b = a.asDevice(PEER);
  await b.pullChanges(0, 10);
  ring = await ringOf();
  caller = ensureSession(db, 'u1', '/w', ME);
  live = [entry('u1', 'idle')];
  injected = [];
  notices = [];
  injectOk = true;
  screen = true;
  later = [];
  api = a.peerLaunch;
  ob = new PeerOutbox({
    db, deviceId: ME, api: () => api, ring: () => ring, live: () => live,
    inject: async (id, text) => { if (injectOk) injected.push({ id, text }); return injectOk; },
    notify: (id, text, anchor) => { notices.push({ id, text, anchor: anchor ?? null }); },
    deviceName: (id) => (id === PEER ? 'Mac' : null),
    now: () => clock.t,
    screenReady: async () => screen,
    timers: {
      setTimeout: ((fn: () => void) => { later.push(fn); return later.length as never; }) as unknown as typeof setTimeout,
      clearTimeout: (() => {}) as unknown as typeof clearTimeout,
      setInterval, clearInterval,
    },
  });
});
afterEach(() => { db.close(); });

describe('PeerOutbox の画面からの頼み（呼び出し元の会話が無い）', () => {
  let toasts: { level: string; message: string }[];
  beforeEach(() => {
    toasts = [];
    ob = new PeerOutbox({
      db, deviceId: ME, api: () => api, ring: () => ring, live: () => live,
      inject: async (id, text) => { injected.push({ id, text }); return true; },
      notify: (id, text, anchor) => { notices.push({ id, text, anchor: anchor ?? null }); },
      toast: (level, message) => { toasts.push({ level, message }); },
      deviceName: (id) => (id === PEER ? 'Mac' : null),
      now: () => clock.t,
    });
  });
  const placeScreen = async (id = REQ) => {
    await a.peerLaunch.put({ id, to: PEER, sealed: SEALED });
    recordPeerRequest(db, { requestId: id, to: PEER, callerSessionId: SCREEN_CALLER, now: clock.t });
  };

  it('started は画面の通知カードで知らせ、結び付きも結果の保留も作らない。頼みは終わる', async () => {
    await placeScreen();
    await started('child-9');
    await ob.sync();
    expect(toasts).toEqual([{ level: 'info', message: expect.stringContaining('Mac') }]);
    expect(getSpawn(db, ME, 'child-9')).toBeNull();
    expect(getPeerRequest(db, REQ)).toMatchObject({ state: 'done', child_session_id: 'child-9' });
    expect(injected).toEqual([]);
    expect(notices).toEqual([]);
    await ob.sync();
    expect(toasts).toHaveLength(1);
  });

  it('断りの答えは、入力にせず画面の通知カード（error）で理由を知らせる', async () => {
    await placeScreen();
    await refused('project-missing');
    await ob.sync();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ level: 'error' });
    expect(toasts[0]!.message).toContain('Mac');
    expect(toasts[0]!.message).toContain('ディレクトリがありません');
    expect(injected).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('wake の断りと期限切れは通知カードを出さず、頼みだけ終える（呼ぶ側がローカルに切り替える）。受け取られれば done', async () => {
    const W = 'req-wake';
    await a.peerLaunch.put({ id: W, to: PEER, sealed: SEALED });
    recordPeerRequest(db, { requestId: W, to: PEER, callerSessionId: SCREEN_CALLER, now: clock.t, op: 'wake', childSessionId: 'child-1' });
    await b.peerLaunch.claim(W);
    await b.peerLaunch.answer(W, false, await sealPeerAnswer(ring, { requestId: W, from: ME, to: PEER }, { ok: false, reason: 'launch-failed' }));
    await ob.sync();
    expect(getPeerRequest(db, W)).toMatchObject({ state: 'refused', reason: 'launch-failed' });
    const W2 = 'req-wake2';
    await a.peerLaunch.put({ id: W2, to: PEER, sealed: SEALED });
    recordPeerRequest(db, { requestId: W2, to: PEER, callerSessionId: SCREEN_CALLER, now: clock.t, op: 'wake', childSessionId: 'child-1' });
    clock.t += PEER_LAUNCH_TTL_MS + 1_000;
    await ob.tick();
    expect(getPeerRequest(db, W2)!.state).toBe('expired');
    expect(toasts).toEqual([]);
    const W3 = 'req-wake3';
    await a.peerLaunch.put({ id: W3, to: PEER, sealed: SEALED });
    recordPeerRequest(db, { requestId: W3, to: PEER, callerSessionId: SCREEN_CALLER, now: clock.t, op: 'wake', childSessionId: 'child-1' });
    await b.peerLaunch.claim(W3);
    await b.peerLaunch.answer(W3, true, await sealPeerAnswer(ring, { requestId: W3, from: ME, to: PEER }, { ok: true, sessionId: 'child-1', title: 't' }));
    await ob.sync();
    expect(getPeerRequest(db, W3)!.state).toBe('done');
    expect(toasts).toEqual([]);
  });

  it('受け取られないまま期限を過ぎたら、画面の通知カードで知らせる', async () => {
    await placeScreen();
    await ob.tick();
    clock.t += PEER_LAUNCH_TTL_MS + 1_000;
    await ob.tick();
    expect(toasts).toEqual([{ level: 'error', message: expect.stringContaining('Mac') }]);
    expect(injected).toEqual([]);
  });
});

describe('PeerOutbox の答え', () => {
  it('started なら、結び付きを子の PC つきで残し、その子の結果を受けてよくなる', async () => {
    await place();
    await started();
    await ob.sync();
    expect(getSpawn(db, ME, 'child-1')).toMatchObject({ parentId: caller, parentDeviceId: ME, childDeviceId: PEER, relay: 'on' });
    expect(acceptsResultFrom(db, ME, 'child-1', PEER)).toBe(true);
    // 起動に成功した答えは入力にしない（呼び出し元の create_session は started を返す）。
    expect(injected).toEqual([]);
  });

  it('断りの答えは、理由つきで呼び出し元に入る。結び付きは作らない', async () => {
    await place();
    await refused('project-missing');
    await ob.sync();
    expect(getSpawn(db, ME, 'child-1')).toBeNull();
    expect(injected).toHaveLength(1);
    expect(injected[0]!.id).toBe(caller);
    expect(injected[0]!.text).toContain('Mac');
    expect(injected[0]!.text).toContain('ディレクトリがありません');
    await ob.sync();
    expect(injected).toHaveLength(1);
  });

  it('準備の問いの写し（#882）は、元の頼みに答えが付くか終わったら消す', async () => {
    const mirror = (id: string) => requestLaunchApproval(db, { fromSessionId: caller, launchedBy: 'session', args: { agent: 'opencode', peerRequestId: id }, ask: { kind: 'unload-manual', model: 'm', want: 1, blocking: [] }, now: clock.t, deviceId: PEER, peerRequestId: id });
    await place('r-ok');
    await place('r-ng');
    await place('r-late');
    for (const id of ['r-ok', 'r-ng', 'r-late']) mirror(id);
    expect(listLaunchApprovals(db)).toHaveLength(3);
    await started('child-1', 'r-ok');
    await refused('project-missing', 'r-ng');
    await ob.sync();
    expect(listLaunchApprovals(db).map((r) => r.id)).toHaveLength(1);
    await b.peerLaunch.claim('r-late');
    clock.t += PEER_REQUEST_ANSWER_MS + 1;
    await ob.tick();
    expect(listLaunchApprovals(db)).toHaveLength(0);
  });

  it('常時接続が無くても、30 秒ごとの取得（tick）で到着する。受け取られないまま期限を過ぎたら expired が入る（受け入れ 15）', async () => {
    await place();
    await ob.tick();
    expect(injected).toEqual([]);
    clock.t += PEER_LAUNCH_TTL_MS + 1_000;
    await ob.tick();
    expect(injected).toHaveLength(1);
    expect(injected[0]!.text).toContain('タイムアウトしました');
    await ob.tick();
    expect(injected).toHaveLength(1);
  });

  it('start() は間隔ごとに tick を回し、止められる', async () => {
    const ticks: (() => void)[] = [];
    let cleared = 0;
    const timers = {
      setTimeout, clearTimeout,
      setInterval: ((fn: () => void) => { ticks.push(fn); return 1 as never; }) as unknown as typeof setInterval,
      clearInterval: (() => { cleared += 1; }) as unknown as typeof clearInterval,
    };
    const o = new PeerOutbox({ db, deviceId: ME, api: () => api, ring: () => ring, live: () => live, inject: async (id, text) => { injected.push({ id, text }); return true; }, notify: () => {}, now: () => clock.t, timers });
    await place();
    await refused('account-logged-out');
    const stop = o.start();
    expect(ticks).toHaveLength(1);
    ticks[0]!();
    await vi_waitFor(() => injected.length === 1);
    stop();
    expect(cleared).toBe(1);
  });
});

async function vi_waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

describe('PeerOutbox の結果の送り込み（D14）', () => {
  beforeEach(async () => {
    await place();
    await started();
  });

  it('idle で止まったら、他の PC 名・会話の名前と ID・要約・最後の返答が 1 通で入る（受け入れ 9）', async () => {
    await result(1);
    await ob.sync();
    expect(injected).toHaveLength(1);
    const t = injected[0]!.text;
    expect(injected[0]!.id).toBe(caller);
    for (const s of ['Mac', 'worker', 'child-1', '要約です', '最後の返答です', '入力を待っています']) expect(t).toContain(s);
    expect(t).not.toContain('途中までです');
  });

  it('質問と許可で止まったときは、理由つきで入る', async () => {
    await result(1, { reason: 'question', lastReply: 'どちらにしますか' });
    await result(2, { reason: 'permission', lastReply: '' });
    await ob.sync();
    const t = injected.map((x) => x.text).join('\n');
    expect(t).toContain('答えを待っています');
    expect(t).toContain('許可を待っています');
  });

  it('切った最後の返答は、切ったと分かる（受け入れ 13）', async () => {
    await result(1, { truncated: true });
    await ob.sync();
    expect(injected[0]!.text).toContain('途中までです');
  });

  it('呼び出し元がターンの最中なら保留、止まってから 1 通にまとめて入る（受け入れ 11）', async () => {
    live = [entry('u1', 'busy')];
    await result(1, { lastReply: '一つ目' });
    await result(2, { lastReply: '二つ目' });
    await ob.sync();
    expect(injected).toEqual([]);
    expect(notices).toEqual([]);
    // 許可待ちもターンの途中。
    live = [entry('u1', 'waiting', { waitingFor: 'permission' })];
    await ob.flush();
    expect(injected).toEqual([]);
    live = [entry('u1', 'idle')];
    await ob.flush();
    expect(injected).toHaveLength(1);
    expect(injected[0]!.text).toContain('一つ目');
    expect(injected[0]!.text).toContain('二つ目');
    await ob.flush();
    expect(injected).toHaveLength(1);
  });

  it('止められていれば、保留したまま未読と通知で 1 度だけ知らせ、再開したら渡す', async () => {
    live = [];
    await result(1);
    await ob.sync();
    await ob.flush();
    expect(injected).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.id).toBe(caller);
    expect(notices[0]!.text).toContain('Mac');
    expect(notices[0]!.text).toContain('再開');
    live = [entry('u1', 'idle')];
    await ob.flush();
    expect(injected).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  it('入力の口が配信できなかったら、保留したままにして次に渡す', async () => {
    injectOk = false;
    await result(1);
    await ob.sync();
    expect(injected).toEqual([]);
    injectOk = true;
    await ob.flush();
    expect(injected).toHaveLength(1);
  });

  it('呼び出し元が消されていれば、入力にせず利用者への通知だけ。繰り返さない（受け入れ 11）', async () => {
    upsertShared(db, 'sessions', { id: 'child-1', provider: 'claude-code', provider_session_id: 'uc', cwd: '/w', home_device: PEER }, PEER);
    softDeleteShared(db, 'sessions', caller, ME);
    await result(1);
    await ob.sync();
    await ob.flush();
    expect(injected).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.id).toBeNull();
    // 軸は、起動した会話（OS とスマホの通知がそれを開く）。
    expect(notices[0]!.anchor).toBe('child-1');
    expect(notices[0]!.text).toContain('存在しない');
    // 2 回目以降の報告では通知しない。
    await result(2, { lastReply: '二つ目' });
    await ob.sync();
    expect(notices).toHaveLength(1);
    expect(injected).toEqual([]);
  });
});

describe('PeerOutbox の確認と打ちかけ（知らせが利用者の答えを奪わない）', () => {
  beforeEach(async () => {
    await place();
    await started();
  });

  it('呼び出し元が質問を出している（登録の waiting）間は打たず、閉じたら 1 回だけ打つ', async () => {
    live = [entry('u1', 'waiting', { waitingFor: 'question' })];
    await result(1);
    await ob.sync();
    await ob.flush();
    expect(injected).toEqual([]);
    // 登録に名前の無い確認（dialog open など）も同じ。
    live = [entry('u1', 'waiting', { waitingFor: 'other' })];
    await ob.flush();
    expect(injected).toEqual([]);
    live = [entry('u1', 'idle')];
    await ob.flush();
    await ob.flush();
    expect(injected).toHaveLength(1);
  });

  it('登録が idle でも、画面に確認が出ているか入力欄に打ちかけがあれば打たない。消えたら 1 回だけ打つ', async () => {
    screen = false;
    await result(1);
    await ob.sync();
    await ob.flush();
    expect(injected).toEqual([]);
    // 打てない間は、短い間隔で見直す。
    expect(later.length).toBeGreaterThan(0);
    screen = true;
    later.shift()!();
    await vi_waitFor(() => injected.length === 1);
    await ob.flush();
    expect(injected).toHaveLength(1);
  });

  it('保留した複数の知らせは、到着した順のまま 1 通で入る', async () => {
    screen = false;
    await result(1, { lastReply: '一つ目' });
    await ob.sync();
    await result(2, { lastReply: '二つ目' });
    await ob.sync();
    await result(3, { lastReply: '三つ目' });
    await ob.sync();
    expect(injected).toEqual([]);
    screen = true;
    await ob.flush();
    expect(injected).toHaveLength(1);
    const t = injected[0]!.text;
    expect(t.indexOf('一つ目')).toBeLessThan(t.indexOf('二つ目'));
    expect(t.indexOf('二つ目')).toBeLessThan(t.indexOf('三つ目'));
  });

  it('画面が読めなければ（投げたら）打たず、時間がたっても捨てない', async () => {
    let throws = true;
    const n: string[] = [];
    const o = new PeerOutbox({
      db, deviceId: ME, api: () => api, ring: () => ring, live: () => live, now: () => clock.t,
      inject: async (id, text) => { injected.push({ id, text }); return true; },
      notify: (_id, text) => { n.push(text); },
      screenReady: async () => { if (throws) throw new Error('no pane'); return true; },
      timers: { setTimeout: (() => 0) as unknown as typeof setTimeout, clearTimeout, setInterval, clearInterval },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await result(1);
      await o.sync();
      clock.t += PEER_DELIVERY_NOTICE_MS * 5;
      await o.flush();
      expect(injected).toEqual([]);
      expect(n).toHaveLength(1);
      throws = false;
      await o.flush();
      expect(injected).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('打てないまま長引いても捨てず、利用者に 1 度だけ知らせ、打てるようになったら渡す。作業中と確認の間は数えない', async () => {
    screen = false;
    await result(1, { lastReply: '一つ目' });
    await ob.sync();
    // 確認が出ている間は数えない。
    live = [entry('u1', 'waiting', { waitingFor: 'question' })];
    clock.t += PEER_DELIVERY_NOTICE_MS * 3;
    await ob.flush();
    live = [entry('u1', 'idle')];
    await ob.flush();
    clock.t += PEER_DELIVERY_NOTICE_MS - 1;
    await ob.flush();
    expect(notices).toEqual([]);
    clock.t += 1;
    await ob.flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.id).toBe(caller);
    expect(notices[0]!.text).toBe('Mac の「worker」からの報告を保留しています。質問に答えるか入力欄を空にすると、この会話に送信します。');
    // 知らせたあとは短い間隔の読み直しをやめ、繰り返し知らせない。
    const queued = later.length;
    clock.t += PEER_DELIVERY_NOTICE_MS * 10;
    await ob.flush();
    expect(later.length).toBe(queued);
    expect(notices).toHaveLength(1);
    expect(injected).toEqual([]);
    screen = true;
    await ob.flush();
    expect(injected).toHaveLength(1);
    expect(injected[0]!.text).toContain('一つ目');
  });

  it('保留が上限を超えたら、古いものは利用者に知らせてから外し、ログに残す。止められている間も同じ', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      live = [];
      const n = PEER_DELIVERY_MAX_PER_CALLER + 2;
      for (let i = 1; i <= n; i++) await result(i, { lastReply: `返答-${i}-終` });
      await ob.sync();
      expect(warn).toHaveBeenCalledTimes(2);
      // 止められている間は 1 件ずつ知らせる。外した 2 件は、外したと知らせる。
      expect(notices).toHaveLength(n);
      const dropped = notices.filter((x) => x.text === '保留の件数が上限を超えたため、Mac の「worker」からの古い報告を削除しました。');
      expect(dropped).toHaveLength(2);
      expect(notices.filter((x) => x.text.includes('再開すると、この会話に送信します'))).toHaveLength(n - 2);
      live = [entry('u1', 'idle')];
      for (let i = 0; i < 20; i++) await ob.flush();
      const all = injected.map((x) => x.text).join('\n');
      expect(all).not.toContain('返答-1-終');
      expect(all).not.toContain('返答-2-終');
      expect(all).toContain('返答-3-終');
      expect(all).toContain(`返答-${n}-終`);
    } finally {
      warn.mockRestore();
    }
  });

  it('画面で止めている間だけ読み直しの時計を積み、保留が空になったら積まない', async () => {
    screen = false;
    await result(1);
    await ob.sync();
    expect(later).toHaveLength(1);
    // 時計は 1 本だけ持つ。
    await ob.flush();
    expect(later).toHaveLength(1);
    screen = true;
    later.shift()!();
    await vi_waitFor(() => injected.length === 1);
    await ob.flush();
    expect(later).toEqual([]);
  });

  it('再起動を挟んでも、DB に保留した知らせは新しい送り込みから渡る', async () => {
    screen = false;
    await result(1, { lastReply: '再起動前' });
    await ob.sync();
    expect(injected).toEqual([]);
    const next = new PeerOutbox({
      db, deviceId: ME, api: () => api, ring: () => ring, live: () => live, now: () => clock.t,
      inject: async (id, text) => { injected.push({ id, text }); return true; },
      notify: () => {},
      screenReady: async () => true,
      timers: { setTimeout: (() => 0) as unknown as typeof setTimeout, clearTimeout, setInterval, clearInterval },
    });
    await next.flush();
    expect(injected).toHaveLength(1);
    expect(injected[0]!.text).toContain('再起動前');
  });

  it('呼び出し元ごとに独立して止める。一方が確認の間も、もう一方には渡る', async () => {
    const other = ensureSession(db, 'u2', '/w', ME);
    live = [entry('u1', 'idle'), entry('u2', 'idle')];
    const blocked = new Set([caller]);
    const o = new PeerOutbox({
      db, deviceId: ME, api: () => api, ring: () => ring, live: () => live, now: () => clock.t,
      inject: async (id, text) => { injected.push({ id, text }); return true; },
      notify: () => {},
      screenReady: async (id) => !blocked.has(id),
      timers: { setTimeout: (() => 0) as unknown as typeof setTimeout, clearTimeout, setInterval, clearInterval },
    });
    const id2 = 'req-2';
    await a.peerLaunch.put({ id: id2, to: PEER, sealed: SEALED });
    recordPeerRequest(db, { requestId: id2, to: PEER, callerSessionId: other, now: clock.t });
    await started('child-2', id2);
    await result(1);
    await result(1, { sessionId: 'child-2', lastReply: '二つ目の会話' }, { ...route, requestId: id2 });
    await o.sync();
    expect(injected.map((x) => x.id)).toEqual([other]);
    blocked.clear();
    await o.flush();
    expect(injected.map((x) => x.id)).toEqual([other, caller]);
  });
});

describe('PeerOutbox の終わりと二重の防ぎ', () => {
  beforeEach(async () => {
    await place();
    await started();
  });

  it('ended は 1 度だけ入り、結び付きが切れて、その後の結果は入らない（受け入れ 12）', async () => {
    await result(1);
    await result(2, { reason: 'ended', lastReply: '' });
    await result(3, { lastReply: 'また来た' });
    await ob.sync();
    const t = injected.map((x) => x.text).join('\n');
    expect(t.match(/終了しました/g)).toHaveLength(1);
    expect(t).not.toContain('また来た');
    expect(getSpawn(db, ME, 'child-1')).toMatchObject({ relay: 'off' });
    await result(4, { lastReply: 'さらに来た' });
    await ob.sync();
    expect(injected.map((x) => x.text).join('\n')).not.toContain('さらに来た');
  });

  it('stopped は入るが、結び付きは切れず、その後の結果も入る', async () => {
    await result(1, { reason: 'stopped', lastReply: '' });
    await result(2, { lastReply: '再開後の返答' });
    await ob.sync();
    const t = injected.map((x) => x.text).join('\n');
    expect(t).toContain('再開後の返答');
    expect(getSpawn(db, ME, 'child-1')).toMatchObject({ relay: 'on' });
  });

  it('同じ seq は二度入れない。取得の起点を戻しても、口が after を無視して返し直しても（受け入れ 20）', async () => {
    await result(1);
    await ob.sync();
    expect(injected).toHaveLength(1);
    db.prepare("delete from sync_state where key = 'peerOutboxSince'").run();
    api = { ...a.peerLaunch, results: async (id, _after) => a.peerLaunch.results(id, 0) };
    await ob.sync();
    await ob.sync();
    expect(injected).toHaveLength(1);
    await result(2, { lastReply: '二つ目' });
    await ob.sync();
    expect(injected).toHaveLength(2);
    expect(injected[1]!.text).toContain('二つ目');
  });

  it('結び付きが無い子（切り離した後）の結果は捨てる。連番は進めるので、止まらない', async () => {
    await ob.sync();
    forgetSpawn(db, ME, 'child-1');
    await result(1, { lastReply: '切り離し後' });
    await ob.sync();
    expect(injected).toEqual([]);
    expect((db.prepare('select received_seq from peer_outbox where request_id = ?').get(REQ) as { received_seq: number }).received_seq).toBe(1);
  });

  it('答えと違う会話の結果は捨てる', async () => {
    await result(1, { sessionId: 'someone-else', lastReply: 'なりすまし' });
    await ob.sync();
    expect(injected).toEqual([]);
  });

  it('開けない封（向きの違う AAD）は捨てて連番を進め、後の結果は入る', async () => {
    await result(1, { lastReply: '偽の封' }, { requestId: REQ, from: PEER, to: ME });
    await result(2, { lastReply: '本物' });
    await ob.sync();
    expect(injected).toHaveLength(1);
    expect(injected[0]!.text).toContain('本物');
    expect(injected[0]!.text).not.toContain('偽の封');
  });

  it('知らない世代の封は、連番を進めずに残し、鍵が到着したら入る', async () => {
    const other = await ringOf();
    const real = ring;
    ring = { current: () => real.current(), at: () => null };
    await result(1);
    await ob.sync();
    expect(injected).toEqual([]);
    ring = real;
    void other;
    await ob.sync();
    expect(injected).toHaveLength(1);
  });

  it('頼みの行を作る前の ID や、記録に無い頼みの状態は無視する', async () => {
    await a.peerLaunch.put({ id: 'not-mine', to: PEER, sealed: SEALED });
    await ob.sync();
    expect(injected).toEqual([]);
  });
});

describe('PeerOutbox の send と stop の答え', () => {
  const SEND = 'req-send';
  const sendRoute: PeerRoute = { requestId: SEND, from: ME, to: PEER };
  const placeSend = async (op: 'send' | 'stop' = 'send'): Promise<void> => {
    await a.peerLaunch.put({ id: SEND, to: PEER, sealed: SEALED });
    recordPeerRequest(db, { requestId: SEND, to: PEER, callerSessionId: caller, now: clock.t, op, childSessionId: 'child-1' });
    await b.peerLaunch.claim(SEND);
  };
  beforeEach(async () => {
    await place();
    await started();
    await ob.sync();
  });

  it('受け取られれば、結び付きも入力も作らず終わる', async () => {
    await placeSend();
    await b.peerLaunch.answer(SEND, true, await sealPeerAnswer(ring, sendRoute, { ok: true, sessionId: 'child-1', title: 'worker' }));
    await ob.sync();
    expect(db.prepare('select state, op from peer_outbox where request_id = ?').get(SEND)).toEqual({ state: 'done', op: 'send' });
    expect(injected).toEqual([]);
    expect(getSpawn(db, ME, 'child-1')!.childDeviceId).toBe(PEER);
  });

  it('断られれば、その理由を呼び出し元に入力で返す。起動した会話の結び付きには触れない', async () => {
    await placeSend();
    await b.peerLaunch.answer(SEND, false, await sealPeerAnswer(ring, sendRoute, { ok: false, reason: 'not-spawned-by-caller' }));
    await ob.sync();
    expect(db.prepare('select state, reason from peer_outbox where request_id = ?').get(SEND)).toEqual({ state: 'refused', reason: 'not-spawned-by-caller' });
    expect(injected).toHaveLength(1);
    expect(injected[0]!.id).toBe(caller);
    expect(getSpawn(db, ME, 'child-1')).not.toBeNull();
  });

  it('期限が切れても、同じく入力で返す', async () => {
    await a.peerLaunch.put({ id: SEND, to: PEER, sealed: SEALED });
    recordPeerRequest(db, { requestId: SEND, to: PEER, callerSessionId: caller, now: clock.t, op: 'stop', childSessionId: 'child-1' });
    clock.t += PEER_LAUNCH_TTL_MS + 1000;
    await ob.sync();
    expect(db.prepare('select state from peer_outbox where request_id = ?').get(SEND)).toEqual({ state: 'expired' });
    expect(injected).toHaveLength(1);
  });
});

describe('PeerOutbox の期限と掃除', () => {
  it('受け取られたまま答えが来ない頼みは、答えの期限を過ぎたら expired を入れる。1 度だけ', async () => {
    await place();
    await b.peerLaunch.claim(REQ);
    await ob.tick();
    clock.t += PEER_REQUEST_ANSWER_MS - 1_000;
    await ob.tick();
    expect(injected).toEqual([]);
    clock.t += 2_000;
    await ob.tick();
    expect(getPeerRequest(db, REQ)?.state).toBe('expired');
    expect(injected).toHaveLength(1);
    expect(injected[0]!.text).toContain('タイムアウトしました');
    // 期限の後に答えが来ても、起動した会話として結び付けない。
    await b.peerLaunch.answer(REQ, true, await sealPeerAnswer(ring, route, { ok: true, sessionId: 'child-1', title: 'worker' }));
    await ob.tick();
    expect(getSpawn(db, ME, 'child-1')).toBeNull();
    expect(injected).toHaveLength(1);
  });

  it('子が消されて結び付きが切れたら、started の頼みを終える', async () => {
    await place();
    await started();
    await ob.sync();
    forgetSpawn(db, ME, 'child-1');
    await ob.tick();
    expect(getPeerRequest(db, REQ)?.state).toBe('done');
  });

  it('呼び出し元が消えて結び付きが切れたときは、最初の報告を待ち、保持の期間を過ぎたら終える', async () => {
    await place();
    await started();
    await ob.sync();
    softDeleteShared(db, 'sessions', caller, ME);
    forgetSpawn(db, ME, 'child-1');
    await ob.tick();
    expect(getPeerRequest(db, REQ)?.state).toBe('started');
    clock.t += PEER_OUTBOX_KEEP_MS + 1;
    await ob.tick();
    expect(getPeerRequest(db, REQ)?.state).toBe('done');
  });

  it('渡し終えた保留と、終わった頼みの記録は、保持の期間を過ぎたら消す', async () => {
    await place();
    await refused('project-missing');
    await ob.sync();
    expect(injected).toHaveLength(1);
    clock.t += PEER_OUTBOX_KEEP_MS + 1;
    await ob.tick();
    expect(db.prepare('select count(*) c from peer_deliveries').get()).toEqual({ c: 0 });
    expect(getPeerRequest(db, REQ)).toBeNull();
  });

  it('渡せないまま保持の期間を過ぎた保留は外し、あとで再開しても入れない', async () => {
    live = [];
    await place();
    await refused('project-missing');
    await ob.sync();
    expect(injected).toEqual([]);
    clock.t += PEER_OUTBOX_KEEP_MS + 1;
    await ob.tick();
    live = [entry('u1', 'idle')];
    await ob.tick();
    expect(injected).toEqual([]);
    expect(db.prepare('select count(*) c from peer_deliveries where delivered_at is null').get()).toEqual({ c: 0 });
  });
});

describe('PeerOutbox のミュートの子の知らせ（enqueueSilent）', () => {
  it('親が入力を待つとき渡す。画面の都合で打てない間は待ち、利用者には知らせない', async () => {
    ob.enqueueSilent(caller, 'child-x', '子が止まりました');
    await ob.flush();
    expect(injected).toEqual([{ id: caller, text: '子が止まりました' }]);
    ob.enqueueSilent(caller, 'child-x', '2 件目');
    screen = false;
    clock.t += PEER_DELIVERY_NOTICE_MS + 1;
    await ob.flush();
    expect(injected).toHaveLength(1);
    expect(notices).toEqual([]);
    screen = true;
    await ob.flush();
    expect(injected.map((i) => i.text)).toEqual(['子が止まりました', '2 件目']);
  });

  it('親が忙しい間は待ち、親が止まれば溜めずに捨てる。利用者には知らせない', async () => {
    live = [entry('u1', 'busy')];
    ob.enqueueSilent(caller, 'child-x', 'a');
    await ob.flush();
    expect(injected).toEqual([]);
    live = [];
    await ob.flush();
    expect(notices).toEqual([]);
    live = [entry('u1', 'idle')];
    await ob.flush();
    expect(injected).toEqual([]);
  });
});

describe('PeerOutbox の任意の文（enqueueText）', () => {
  const held = '起動の結果を保留しています';
  const gone = '起動の結果の送信先が消えました';
  it('呼び出し元が入力を待つとき、文を渡す。同じ鍵の続けての文は 1 通にまとめる', async () => {
    ob.enqueueText(caller, 'launch-approval:a1', '起動しました', { held, gone });
    ob.enqueueText(caller, 'launch-approval:a1', '2 件目', { held, gone });
    await ob.flush();
    expect(injected).toEqual([{ id: caller, text: '起動しました\n\n2 件目' }]);
  });
  it('呼び出し元が作業中なら待ち、止まっていれば 1 度だけ利用者に知らせて保留する', async () => {
    live = [entry('u1', 'busy')];
    ob.enqueueText(caller, 'launch-approval:a2', '失敗しました', { held, gone });
    await ob.flush();
    expect(injected).toEqual([]);
    live = [];
    await ob.flush();
    await ob.flush();
    expect(notices).toEqual([{ id: caller, text: held, anchor: null }]);
    live = [entry('u1', 'idle')];
    await ob.flush();
    expect(injected).toEqual([{ id: caller, text: '失敗しました' }]);
  });
  it('呼び出し元が消えていれば、入力にせず gone の文を利用者に知らせる', async () => {
    db.prepare('update sessions set deleted_at = 1 where id = ?').run(caller);
    ob.enqueueText(caller, 'launch-approval:a3', '起動しました', { held, gone });
    await ob.flush();
    expect(injected).toEqual([]);
    expect(notices).toEqual([{ id: null, text: gone, anchor: null }]);
  });
});
