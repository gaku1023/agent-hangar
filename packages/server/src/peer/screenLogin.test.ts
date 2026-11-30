import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveEpochKeys, openPeerLaunch, randomEpochKey, type DeviceStatus, type PeerKeyring, type PeerLaunchApi, type PeerLoginBody } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { FakeCloudClient } from '../../test/fake-cloud.ts';
import { PEER_ONLINE_MS, type PeerCallDeps } from './caller.ts';
import { getPeerRequest, SCREEN_CALLER } from './outbox.ts';
import { LOGIN_WAIT_MS, loginOnPeer } from './screenLogin.ts';

const ME = 'pc-a';
const PEER = 'pc-b';
const T0 = 10_000_000;

const status = (over: Partial<DeviceStatus> = {}): DeviceStatus => ({ accounts: [], agents: ['claude-code'], lan_ips: [], ssh_host_key: null, hangar_version: '9.9.9', ...over });

let db: Db;
let a: FakeCloudClient;
let ring: PeerKeyring;
let peer: PeerCallDeps;
let t: number;
let syncs: number;
let onSync: (() => void) | null;

const putPeer = (over: { status?: DeviceStatus | null; lastSeen?: number } = {}) => {
  upsertShared(db, 'devices', { id: PEER, name: 'Mac', platform: 'darwin', last_seen_at: over.lastSeen ?? T0 - 60_000, status: over.status === null ? null : JSON.stringify(over.status ?? status()) }, PEER);
};
const run = (body: Partial<PeerLoginBody> = {}) => loginOnPeer({
  db, deviceId: ME, peer, language: () => 'ja',
  sync: async () => { syncs++; onSync?.(); },
  sleep: async (ms) => { t += ms; },
}, { deviceId: PEER, account: 'work', op: 'start', ...body });
const answer = (state: 'done' | 'refused' | 'expired', reason: string | null = null) => () => { db.prepare('update peer_outbox set state = ?, reason = ? where request_id = ?').run(state, reason, 'req-1'); };

beforeEach(async () => {
  t = T0; syncs = 0; onSync = null;
  db = openDb(':memory:');
  a = new FakeCloudClient({ deviceId: ME, now: () => t });
  await a.asDevice(PEER).wire.pullChanges(0, 10);
  const keys = await deriveEpochKeys(1, randomEpochKey());
  ring = { current: () => keys, at: (n) => (n === 1 ? keys : null) };
  upsertShared(db, 'devices', { id: ME, name: 'Win', platform: 'win32', last_seen_at: T0 }, ME);
  const api: PeerLaunchApi = a.peerLaunch;
  peer = { link: () => ({ api, ring: async () => ring }), workerOk: () => true, now: () => t, version: '1.0.0', newId: () => 'req-1' };
  putPeer();
});
afterEach(() => { db.close(); });

const pulled = async () => {
  const put = (await a.asDevice(PEER).wire.pullChanges(0, 10)).peerLaunches ?? [];
  return openPeerLaunch(ring, { requestId: 'req-1', from: ME, to: PEER }, put[0]!.sealed);
};

describe('loginOnPeer', () => {
  it('開始は親の空の login を封じて置き、答えが ok なら ok を返す', async () => {
    onSync = answer('done');
    expect(await run()).toEqual({ ok: true });
    expect(getPeerRequest(db, 'req-1')).toMatchObject({ caller_session_id: SCREEN_CALLER, to_device: PEER, op: 'login' });
    expect(await pulled()).toMatchObject({ op: 'login', parentSessionId: '', agent: 'claude-code', account: 'work', prompt: '' });
  });

  it('コードは prompt にコード、loginUrl に URL を入れて置く。中止は login-cancel', async () => {
    onSync = answer('done');
    expect(await run({ op: 'code', code: 'abc-1', url: 'https://x.test/a' })).toEqual({ ok: true });
    expect(getPeerRequest(db, 'req-1')?.op).toBe('login-code');
    expect(await pulled()).toMatchObject({ op: 'login-code', prompt: 'abc-1', loginUrl: 'https://x.test/a' });
    db.prepare('delete from peer_outbox').run();
    expect(await run({ op: 'cancel' })).toEqual({ ok: true });
    expect(getPeerRequest(db, 'req-1')?.op).toBe('login-cancel');
  });

  it('断りは理由の印と、PC の名前つきの文で返す', async () => {
    onSync = answer('refused', 'refused-by-setting');
    expect(await run()).toEqual({ ok: false, reason: 'refused-by-setting', message: 'Mac が他の PC からの起動を受けない設定です' });
    db.prepare('delete from peer_outbox').run();
    onSync = answer('refused', 'code-rejected');
    expect(await run({ op: 'code', code: 'x', url: 'https://x.test/a' })).toMatchObject({ ok: false, reason: 'code-rejected' });
    db.prepare('delete from peer_outbox').run();
    onSync = answer('refused', 'launch-failed');
    expect(await run()).toMatchObject({ ok: false, reason: 'launch-failed', message: 'Mac でのログイン処理に失敗しました' });
  });

  it('期限切れ（expired）は expired と文で返す', async () => {
    onSync = answer('expired');
    expect(await run()).toEqual({ ok: false, reason: 'expired', message: 'Mac が受信する前に、リクエストの有効期限が切れました' });
  });

  it('答えが無ければ、開始と中止は 25 秒、コードは 50 秒で timeout にし、途中で何度も同期を回す', async () => {
    expect(await run()).toEqual({ ok: false, reason: 'timeout', message: 'Mac から応答がありません' });
    expect(t - T0).toBeGreaterThanOrEqual(LOGIN_WAIT_MS.start);
    expect(t - T0).toBeLessThan(LOGIN_WAIT_MS.code);
    expect(syncs).toBeGreaterThanOrEqual(3);
    db.prepare('delete from peer_outbox').run();
    t = T0;
    expect(await run({ op: 'code', code: 'x', url: 'https://x.test/a' })).toMatchObject({ ok: false, reason: 'timeout' });
    expect(t - T0).toBeGreaterThanOrEqual(LOGIN_WAIT_MS.code);
    expect(LOGIN_WAIT_MS).toEqual({ start: 25_000, code: 50_000, cancel: 25_000 });
  });

  it('送る前の断り（引けない、黙っている、版が古い、Worker が古い）は、送らずに返す', async () => {
    expect(await run({ deviceId: 'nobody' })).toMatchObject({ ok: false, reason: 'device-unknown' });
    putPeer({ lastSeen: T0 - PEER_ONLINE_MS - 1 });
    expect(await run()).toEqual({ ok: false, reason: 'device-offline', message: 'Mac に接続できません' });
    putPeer({ status: status({ hangar_version: '0.0.1' }) });
    expect(await run()).toEqual({ ok: false, reason: 'device-outdated', message: 'Mac の hangar が古いため、操作できません' });
    putPeer();
    peer = { ...peer, workerOk: () => false };
    expect(await run()).toEqual({ ok: false, reason: 'worker-outdated', message: 'クラウドの Worker が古いため、Mac に送信できません' });
    peer = { ...peer, workerOk: () => true, link: () => null };
    expect(await run()).toMatchObject({ ok: false, reason: 'device-offline' });
    expect(getPeerRequest(db, 'req-1')).toBeNull();
  });

  it('形が違えば TypeError：PC か名前が空、op が違う、コードが空', async () => {
    await expect(run({ deviceId: '' })).rejects.toThrow(TypeError);
    await expect(run({ account: ' ' })).rejects.toThrow(TypeError);
    await expect(run({ op: 'nope' as never })).rejects.toThrow(TypeError);
    await expect(run({ op: 'code', code: '' })).rejects.toThrow(TypeError);
    await expect(run({ op: 'code' })).rejects.toThrow(TypeError);
    // URL が無いと、相手でやり直した後の別の画面にコードを打ちうるので、コードには URL を必須にする。
    await expect(run({ op: 'code', code: 'abc-1' })).rejects.toThrow(TypeError);
  });
});
