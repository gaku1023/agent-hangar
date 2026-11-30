import { describe, expect, it } from 'vitest';
import {
  deriveEpochKeys,
  openPeerResult,
  randomEpochKey,
  type EpochKeys,
  type LiveSessionDto,
  type PeerKeyring,
  type PeerLaunchResult,
} from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { ensureSession } from '../indexer/write.ts';
import { softDeleteShared } from '../db/shared.ts';
import { forgetSpawnsOf, getSpawn, recordSpawn } from '../sessions/spawns.ts';
import { setSessionState } from '../sessions/states.ts';
import { CloudError } from '../sync/client.ts';
import { PEER_RELAY_KEEP_MS, PEER_REPLY_MAX, PeerRelay } from './relay.ts';

const T0 = 1_800_000_000_000;

async function ringOf(): Promise<PeerKeyring> {
  const keys = new Map<number, EpochKeys>([[1, await deriveEpochKeys(1, randomEpochKey())]]);
  return { current: () => keys.get(1)!, at: (n) => keys.get(n) ?? null };
}

const entry = (sessionId: string, status: LiveSessionDto['status'], over: Partial<LiveSessionDto> = {}): LiveSessionDto => ({ sessionId, status, name: null, nameSource: null, cwd: '/w', pid: 1, ...over });

/** pc-b（この PC）の会話 1 つを、pc-a の親 parent-1 から起動されたものとして組む。 */
async function setup(o: { db?: Db } = {}) {
  const db = o.db ?? openDb(':memory:');
  const ring = await ringOf();
  let now = T0;
  let live: LiveSessionDto[] = [];
  let loginScreen = false;
  let reply: { text: string; ts: number | null } | null = null;
  let summary: { summary: string | null; status: string | null } = { summary: '要約', status: 'working' };
  const id = ensureSession(db, 'u-child', '/w', 'pc-b');
  const failing = { on: false, status: 503 };
  const posted: { rid: string; seq: number; sealed: string }[] = [];
  const api = {
    postResult: async (rid: string, body: { seq: number; sealed: string }) => {
      if (failing.on) throw new CloudError(failing.status, 'x');
      posted.push({ rid, seq: body.seq, sealed: body.sealed });
      return { ok: true as const, duplicate: false };
    },
  };
  const make = (d: Db = db) => new PeerRelay({
    db: d, deviceId: 'pc-b', now: () => now, live: () => live, ring: async () => ring, api: () => api, canProcess: () => true,
    lastReply: () => reply, describe: () => ({ title: '子の会話', ...summary }), needsLogin: () => loginScreen,
  });
  const relay = make();
  const start = (hasPrompt = true) => {
    recordSpawn(db, 'pc-b', id, 'parent-1', now, { parentDeviceId: 'pc-a', childDeviceId: 'pc-b' });
    relay.onStarted({ requestId: 'req-1', from: 'pc-a', parentSessionId: 'parent-1', sessionId: id, title: '子の会話', hasPrompt });
  };
  /** 送った結果の封を開く。 */
  const results = async (): Promise<(PeerLaunchResult & { seq: number })[]> =>
    Promise.all(posted.map(async (p) => ({ ...(await openPeerResult(ring, { requestId: p.rid, from: 'pc-a', to: 'pc-b' }, p.seq, p.sealed)), seq: p.seq })));
  return {
    db, id, relay, make, start, results, failing, posted, ring,
    setLive: (l: LiveSessionDto[]) => { live = l; },
    setLoginScreen: (b: boolean) => { loginScreen = b; },
    setReply: (r: typeof reply) => { reply = r; },
    setSummary: (s: typeof summary) => { summary = s; },
    setNow: (t: number) => { now = t; },
    now: () => now,
    flush: async () => { await relay.flush(); },
  };
}

describe('PeerRelay', () => {
  it('起動の prompt のターンが idle で止まると、最後の返答と要約つきの結果が 1 件（テスト 9）', async () => {
    const t = await setup();
    t.start();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: '終わりました', ts: T0 + 3000 });
    t.setNow(T0 + 4000);
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    const r = await t.results();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ seq: 1, sessionId: t.id, title: '子の会話', reason: 'idle', summary: '要約', status: 'working', lastReply: '終わりました', truncated: false });
    // もう一度見ても、同じ止まりは書かない。
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(1);
  });

  it('ログインを求める画面で止まった子は、一度も busy を経ていなくても question で返し、本文でログインが必要と伝える', async () => {
    const t = await setup();
    t.start();
    t.setLoginScreen(true);
    t.setLive([entry('u-child', 'waiting', { waitingFor: 'other', statusAt: T0 - 1 })]);
    t.relay.check();
    t.relay.check();
    await t.flush();
    const rs = await t.results();
    expect(rs.map((r) => r.reason)).toEqual(['question']);
    expect(rs[0]!.lastReply).toContain('ログイン');
  });

  it('待ちが other でも画面がログインを求めていなければ、始まっていない子は返さない', async () => {
    const t = await setup();
    t.start();
    t.setLive([entry('u-child', 'waiting', { waitingFor: 'other', statusAt: T0 - 1 })]);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toEqual([]);
  });

  it('返答が本文に載るのを少し待ち、待っても載らなければ空の返答で書く', async () => {
    const t = await setup();
    t.start();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setLive([entry('u-child', 'idle')]);
    t.setNow(T0 + 1000);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(0);
    t.setNow(T0 + 7000);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toMatchObject([{ reason: 'idle', lastReply: '' }]);
  });

  it('裏だけが動く間は本体が入力を受け付けているので、idle として終わりを書く（SM1）', async () => {
    const t = await setup();
    t.start();
    t.setReply({ text: '済み', ts: T0 + 1000 });
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setNow(T0 + 2000);
    t.setLive([entry('u-child', 'busy', { aside: { shell: false, agents: 1 } })]);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toMatchObject([{ reason: 'idle', lastReply: '済み' }]);
  });

  it('質問と許可で止まると理由つきで書き、そのあと idle でもう 1 件（テスト 9）', async () => {
    const t = await setup();
    t.start();
    t.setReply({ text: 'どちらにしますか', ts: T0 + 1000 });
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setNow(T0 + 2000);
    t.setLive([entry('u-child', 'waiting', { waitingFor: 'question' })]);
    t.relay.check();
    t.relay.check();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setLive([entry('u-child', 'waiting', { waitingFor: 'permission' })]);
    t.setNow(T0 + 3000);
    t.relay.check();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setLive([entry('u-child', 'idle')]);
    t.setReply({ text: '済み', ts: T0 + 3500 });
    t.relay.check();
    await t.flush();
    expect((await t.results()).map((r) => [r.seq, r.reason])).toEqual([[1, 'question'], [2, 'permission'], [3, 'idle']]);
  });

  it('利用者が直接打ったターンは返らず、send で入れたターンは返る（テスト 10）', async () => {
    const t = await setup();
    t.start();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: '一回目', ts: T0 + 1000 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(1);
    // 利用者が直接打った
    t.setNow(T0 + 10_000);
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: '利用者のターンの返答', ts: T0 + 11_000 });
    t.setLive([entry('u-child', 'idle', { statusAt: T0 + 11_000 })]);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(1);
    // 呼び出し元の send
    t.setNow(T0 + 20_000);
    expect(t.relay.arm(t.id)).toBe(true);
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: 'send の返答', ts: T0 + 21_000 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    const r = await t.results();
    expect(r.map((x) => [x.seq, x.lastReply])).toEqual([[1, '一回目'], [2, 'send の返答']]);
  });

  it('prompt なしの起動は印を付けない', async () => {
    const t = await setup();
    t.start(false);
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setLive([entry('u-child', 'idle')]);
    t.setReply({ text: 'x', ts: T0 + 100 });
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(0);
  });

  it('始まりが見えないまま猶予を過ぎた印は外す（ターンにならない入力）', async () => {
    const t = await setup();
    t.start();
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    t.setNow(T0 + 10 * 60_000);
    t.relay.check();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: '利用者のターン', ts: T0 + 10 * 60_000 + 1 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(0);
  });

  it('長い返答は 6000 字で切り、truncated を真にする（テスト 13）', async () => {
    const t = await setup();
    t.start();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: 'あ'.repeat(PEER_REPLY_MAX + 500), ts: T0 + 100 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    const [r] = await t.results();
    expect([...r!.lastReply]).toHaveLength(PEER_REPLY_MAX);
    expect(r!.truncated).toBe(true);
  });

  it('終了と削除で ended を 1 度だけ書き、結び付きを閉じる。その後は何も書かない（テスト 12）', async () => {
    const t = await setup();
    t.start();
    t.setReply({ text: '最後', ts: T0 + 100 });
    t.relay.onEnded(t.id);
    t.relay.onEnded(t.id);
    await t.flush();
    expect(await t.results()).toMatchObject([{ seq: 1, reason: 'ended', lastReply: '最後' }]);
    expect(getSpawn(t.db, 'pc-b', t.id)).toMatchObject({ relay: 'off' });
    // その後の登録の変化と、削除の前の呼びは書かない。
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    t.relay.onEnded(t.id);
    await t.flush();
    expect(await t.results()).toHaveLength(1);
  });

  it('プロセスの終わりは stopped を 1 件書き、結び付きは残す。再開して send が入ればまた返る（D15）', async () => {
    const t = await setup();
    t.start();
    t.setReply({ text: '途中', ts: T0 + 100 });
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.relay.onProcessEnded(t.id);
    t.relay.onProcessEnded('nope');
    await t.flush();
    expect(await t.results()).toMatchObject([{ seq: 1, reason: 'stopped', lastReply: '途中' }]);
    expect(getSpawn(t.db, 'pc-b', t.id)).toMatchObject({ relay: 'on' });
    // 印は外れている。再開後に利用者が直接打ったターンは返らない。
    t.setNow(T0 + 10_000);
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: '利用者', ts: T0 + 10_500 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(1);
    // 呼び出し元の send は返る。
    t.setNow(T0 + 20_000);
    t.relay.arm(t.id);
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: '再開後', ts: T0 + 20_500 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    expect((await t.results()).map((r) => [r.seq, r.reason, r.lastReply])).toEqual([[1, 'stopped', '途中'], [2, 'idle', '再開後']]);
  });

  it('Done にすると ended を 1 度だけ書いて切る。Active に戻しても返さない', async () => {
    const t = await setup();
    t.start();
    t.setReply({ text: '最後', ts: T0 + 100 });
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(0);
    setSessionState(t.db, 'pc-b', t.id, { status: 'done', setBy: 'user' });
    t.relay.check();
    t.relay.check();
    await t.flush();
    expect(await t.results()).toMatchObject([{ seq: 1, reason: 'ended', lastReply: '最後' }]);
    expect(getSpawn(t.db, 'pc-b', t.id)).toMatchObject({ relay: 'off' });
    setSessionState(t.db, 'pc-b', t.id, { status: null, setBy: 'user' });
    t.relay.arm(t.id);
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    t.relay.onProcessEnded(t.id);
    await t.flush();
    expect(await t.results()).toHaveLength(1);
  });

  it('同じ PC の中の入れ子と、頼まれていない会話では何も書かない', async () => {
    const t = await setup();
    const other = ensureSession(t.db, 'u-other', '/w', 'pc-b');
    recordSpawn(t.db, 'pc-b', other, 'parent-9', T0);
    t.relay.onEnded(other);
    t.relay.onEnded('nope');
    await t.flush();
    expect(await t.results()).toHaveLength(0);
  });

  it('seq は再起動をまたいで重複しない（新しい PeerRelay が続きから採る）', async () => {
    const t = await setup();
    t.start();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: '1', ts: T0 + 100 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    const again = t.make();
    again.arm(t.id);
    t.setLive([entry('u-child', 'busy')]);
    again.check();
    t.setReply({ text: '2', ts: T0 + 200 });
    t.setLive([entry('u-child', 'idle')]);
    again.check();
    await again.flush();
    expect((await t.results()).map((r) => r.seq)).toEqual([1, 2]);
  });

  it('書けなかった結果は同じ seq で送り直す。到着した分は二度送らない', async () => {
    const t = await setup();
    t.start();
    t.failing.on = true;
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    t.setReply({ text: 'a', ts: T0 + 100 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    expect(t.posted).toHaveLength(0);
    t.failing.on = false;
    await t.flush();
    await t.flush();
    expect(t.posted.map((p) => p.seq)).toEqual([1]);
  });

  it('Worker が恒久的に断った結果（404）は送り直さない', async () => {
    const t = await setup();
    t.start();
    t.failing.on = true;
    t.failing.status = 404;
    t.relay.onEnded(t.id);
    await t.flush();
    t.failing.on = false;
    await t.flush();
    expect(t.posted).toHaveLength(0);
  });

  it('頼まれた PC の結び付きを切り離すと（relay が off）、止まりを書かない', async () => {
    const t = await setup();
    t.start();
    t.setLive([entry('u-child', 'busy')]);
    t.relay.check();
    const { closeSpawn } = await import('../sessions/spawns.ts');
    closeSpawn(t.db, 'pc-b', t.id, T0);
    t.setReply({ text: 'x', ts: T0 + 100 });
    t.setLive([entry('u-child', 'idle')]);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(0);
  });

  it('起動から 7 日を過ぎて Done にしても、ended が到着する（掃除が先に行を消さない）', async () => {
    const t = await setup();
    t.start();
    t.setNow(T0 + PEER_RELAY_KEEP_MS + 60_000);
    setSessionState(t.db, 'pc-b', t.id, { status: 'done', setBy: 'user' });
    t.relay.check();
    await t.flush();
    expect(await t.results()).toMatchObject([{ seq: 1, reason: 'ended' }]);
  });

  it('送れないまま残った ended は、送れるまで行を消さずに送り直す', async () => {
    const t = await setup();
    t.start();
    t.failing.on = true;
    t.setNow(T0 + PEER_RELAY_KEEP_MS + 60_000);
    t.relay.onEnded(t.id);
    await t.flush();
    t.setNow(T0 + PEER_RELAY_KEEP_MS + 3_600_000);
    t.failing.on = false;
    await t.flush();
    expect(await t.results()).toMatchObject([{ seq: 1, reason: 'ended' }]);
  });

  it('終わってから保持の期間を過ぎた行と控えは消す。到達しないまま期間を過ぎた控えも消す', async () => {
    const t = await setup();
    t.start();
    t.relay.onEnded(t.id);
    await t.flush();
    t.setNow(T0 + PEER_RELAY_KEEP_MS + 1);
    await t.flush();
    expect(t.db.prepare('select count(*) c from peer_relay').get()).toEqual({ c: 0 });
    expect(t.db.prepare('select count(*) c from peer_relay_out').get()).toEqual({ c: 0 });
    const u = await setup();
    u.start();
    u.failing.on = true;
    u.relay.onEnded(u.id);
    await u.flush();
    u.setNow(T0 + PEER_RELAY_KEEP_MS + 1);
    await u.flush();
    expect(u.db.prepare('select count(*) c from peer_relay').get()).toEqual({ c: 0 });
    expect(u.db.prepare('select count(*) c from peer_relay_out').get()).toEqual({ c: 0 });
  });

  it('結び付きが先に消えた（起動元の PC が子を消した）なら、結び付きの行を閉じて何も書かない', async () => {
    const t = await setup();
    t.start();
    forgetSpawnsOf(t.db, 'pc-a', t.id);
    t.relay.check();
    await t.flush();
    expect(await t.results()).toHaveLength(0);
    expect(t.db.prepare('select ended, armed_at from peer_relay').get()).toEqual({ ended: 1, armed_at: null });
    expect(t.relay.arm(t.id)).toBe(false);
  });

  it('結び付きが残ったまま会話が消えていれば、ended を書いて閉じる', async () => {
    const t = await setup();
    t.start();
    softDeleteShared(t.db, 'sessions', t.id, 'pc-b');
    t.relay.check();
    await t.flush();
    expect(await t.results()).toMatchObject([{ seq: 1, reason: 'ended' }]);
    expect(getSpawn(t.db, 'pc-b', t.id)).toMatchObject({ relay: 'off' });
  });
});
