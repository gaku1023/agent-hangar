import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveEpochKeys, openPeerChatBlob, openPeerLaunch, randomEpochKey, type DeviceStatus, type PeerKeyring, type PeerLaunchApi, type PeerLaunchBody } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { FakeCloudClient } from '../../test/fake-cloud.ts';
import { PEER_ONLINE_MS, type PeerCallDeps } from './caller.ts';
import { getPeerRequest, SCREEN_CALLER } from './outbox.ts';
import { launchFromScreen, listPeersForScreen } from './screenLaunch.ts';

const ME = 'pc-a';
const PEER = 'pc-b';
const NOW = 10_000_000;

const status = (over: Partial<DeviceStatus> = {}): DeviceStatus => ({
  accounts: [{ agent: 'claude-code', name: 'Work', logged_in: true }, { agent: 'claude-code', name: 'Out', logged_in: false }, { agent: 'codex', name: 'Sub', logged_in: true }],
  agents: ['claude-code', 'codex'], lan_ips: [], ssh_host_key: null, hangar_version: '9.9.9', ...over,
});

let db: Db;
let a: FakeCloudClient;
let ring: PeerKeyring;
let workerOk: boolean;
let peer: PeerCallDeps;

const putPeer = (over: { status?: DeviceStatus | null; lastSeen?: number } = {}) => {
  upsertShared(db, 'devices', { id: PEER, name: 'Mac', platform: 'darwin', last_seen_at: over.lastSeen ?? NOW - 60_000, status: over.status === null ? null : JSON.stringify(over.status ?? status()) }, PEER);
};
const body = (over: Partial<PeerLaunchBody> = {}): PeerLaunchBody => ({ device: 'Mac', projectId: 'p1', scratch: false, agent: 'claude-code', prompt: '見出しを直して', ...over });
const run = (b: PeerLaunchBody) => launchFromScreen({ db, deviceId: ME, peer, language: () => 'ja' }, b);

beforeEach(async () => {
  db = openDb(':memory:');
  a = new FakeCloudClient({ deviceId: ME, now: () => NOW });
  await a.asDevice(PEER).wire.pullChanges(0, 10);
  const keys = await deriveEpochKeys(1, randomEpochKey());
  ring = { current: () => keys, at: (n) => (n === 1 ? keys : null) };
  workerOk = true;
  upsertShared(db, 'devices', { id: ME, name: 'Win', platform: 'win32', last_seen_at: NOW }, ME);
  upsertShared(db, 'projects', { id: 'p1', name: 'alpha', status: 'active', is_scratch: 0 }, ME);
  upsertShared(db, 'projects', { id: 'p2', name: 'beta', status: 'active', is_scratch: 0 }, ME);
  upsertShared(db, 'project_roots', { id: 'r1', project_id: 'p1', device_id: PEER, path: '/w/alpha', resolved: 1 }, PEER);
  upsertShared(db, 'project_roots', { id: 'r2', project_id: 'p2', device_id: ME, path: 'C:/w/beta', resolved: 1 }, ME);
  const api: PeerLaunchApi = a.peerLaunch;
  peer = { link: () => ({ api, ring: async () => ring }), workerOk: () => workerOk, now: () => NOW, version: '1.0.0', newId: () => 'req-1' };
  putPeer();
});
afterEach(() => { db.close(); });

describe('listPeersForScreen', () => {
  it('接続先の様子（アカウント、エージェント、ディレクトリのあるプロジェクト、頼めるか）を返す。自分は含めない', () => {
    expect(listPeersForScreen(db, ME, peer, NOW)).toEqual([{
      id: PEER, name: 'Mac', platform: 'darwin', state: 'ready',
      accounts: [{ name: 'Work', agent: 'claude-code', loggedIn: true }, { name: 'Out', agent: 'claude-code', loggedIn: false }, { name: 'Sub', agent: 'codex', loggedIn: true }],
      agents: ['claude-code', 'codex'], projects: ['p1'], paths: { p1: '/w/alpha' },
    }]);
  });
  it('last_seen_at が古いと offline、様子の欄が無い PC と版が足りない PC は outdated、Worker の版が足りなければ worker-outdated', () => {
    putPeer({ lastSeen: NOW - PEER_ONLINE_MS - 1 });
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.state).toBe('offline');
    putPeer({ status: null });
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.state).toBe('outdated');
    putPeer({ status: status({ hangar_version: '0.1.0' }) });
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.state).toBe('outdated');
    putPeer();
    workerOk = false;
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.state).toBe('worker-outdated');
    putPeer({ status: null });
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.state).toBe('worker-outdated');
  });
  it('接続先が opencode の一覧を載せていれば、そのまま渡す（#698）。載せていなければ欄を省く', () => {
    const opencode = { modes: [{ id: 'build', description: null }], models: [{ id: 'opencode/a', label: 'A', group: 'Zen', provider: 'opencode', tools: true, context: null, cost: null }], providers: [{ id: 'opencode', name: 'Zen', where: 'remote' as const }], defaultModel: 'lmstudio/q' };
    putPeer({ status: status({ agents: ['claude-code', 'opencode'], opencode }) });
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.opencode).toEqual(opencode);
    putPeer();
    expect(listPeersForScreen(db, ME, peer, NOW)[0]).not.toHaveProperty('opencode');
  });
  it('消えたプロジェクトと、未解決のディレクトリは数えない', () => {
    db.prepare("update project_roots set resolved = 0 where id = 'r1'").run();
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.projects).toEqual([]);
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.paths).toEqual({});
  });
});

describe('launchFromScreen', () => {
  it('頼みを封じて置き、親の会話が空の頼みとして記録する。承認は通らない（D8）', async () => {
    const r = await run(body({ projectId: 'p1', account: 'Work', model: 'sonnet', permissionMode: 'acceptEdits', name: '直す' }));
    expect(r).toEqual({ status: 'requested', requestId: 'req-1', device: 'Mac' });
    const row = getPeerRequest(db, 'req-1');
    expect(row).toMatchObject({ caller_session_id: SCREEN_CALLER, to_device: PEER, op: 'launch', state: 'requested' });
    const put = (await a.asDevice(PEER).wire.pullChanges(0, 10)).peerLaunches ?? [];
    expect(put).toHaveLength(1);
    const opened = await openPeerLaunch(ring, { requestId: 'req-1', from: ME, to: PEER }, put[0]!.sealed);
    expect(opened).toMatchObject({ parentSessionId: '', projectId: 'p1', scratch: false, agent: 'claude-code', account: 'Work', model: 'sonnet', permissionMode: 'acceptEdits', prompt: '見出しを直して', name: '直す' });
  });

  it('ほかのプロジェクトも、クイックセッションも、承認なしで置く。クイックはディレクトリを見ない', async () => {
    expect((await run(body({ projectId: 'p2' }))).status).toBe('refused');
    upsertShared(db, 'project_roots', { id: 'r3', project_id: 'p2', device_id: PEER, path: '/w/beta', resolved: 1 }, PEER);
    expect((await run(body({ projectId: 'p2' }))).status).toBe('requested');
    expect((await run({ ...body(), projectId: null, scratch: true })).status).toBe('requested');
  });

  it('置く前に断る：device-unknown、device-offline、device-outdated、project-missing、account-missing、account-logged-out、agent-missing', async () => {
    const refusal = async (b: PeerLaunchBody) => { const r = await run(b); return r.status === 'refused' ? r.reason : r.status; };
    expect(await refusal(body({ device: 'Nobody' }))).toBe('device-unknown');
    expect(await refusal(body({ projectId: 'p2' }))).toBe('project-missing');
    expect(await refusal(body({ account: 'Ghost' }))).toBe('account-missing');
    expect(await refusal(body({ account: 'Out' }))).toBe('account-logged-out');
    // 名前は同じでもエージェントが違えば別のアカウント。
    expect(await refusal(body({ account: 'Sub' }))).toBe('account-missing');
    expect(await refusal(body({ agent: 'codex', account: 'Sub' }))).toBe('requested');
    expect(await refusal(body({ agent: 'opencode' }))).toBe('agent-missing');
    putPeer({ lastSeen: NOW - PEER_ONLINE_MS - 1 });
    expect(await refusal(body())).toBe('device-offline');
    putPeer({ status: null });
    expect(await refusal(body())).toBe('device-outdated');
    // 断ったものは何も置かない。
    expect((await a.asDevice(PEER).wire.pullChanges(0, 10)).peerLaunches ?? []).toHaveLength(1);
  });

  it('断りには画面に出す文を付ける', async () => {
    const r = await run(body({ projectId: 'p2' }));
    expect(r).toMatchObject({ status: 'refused', reason: 'project-missing', message: expect.stringContaining('Mac') });
  });

  it('形の合わない本体は投げる（呼び手は 400 にする）', async () => {
    await expect(run({ ...body(), agent: 'nope' as never })).rejects.toThrow();
    await expect(run({ ...body(), projectId: null, scratch: false })).rejects.toThrow();
    await expect(run({ ...body(), projectId: 'p1', scratch: true })).rejects.toThrow();
  });
});

describe('起動を受けない PC', () => {
  it('state は refusing。画面からの起動は送らずに断る。つながらなければ offline を先に言う', async () => {
    putPeer({ status: { ...status(), accepts_launch: false } });
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.state).toBe('refusing');
    expect(await run(body())).toMatchObject({ status: 'refused', reason: 'refused-by-setting' });
    expect((await a.peerLaunch.outbox(0)).launches).toHaveLength(0);
    putPeer({ status: { ...status(), accepts_launch: false }, lastSeen: NOW - PEER_ONLINE_MS - 1 });
    expect(listPeersForScreen(db, ME, peer, NOW)[0]!.state).toBe('offline');
  });
});

describe('添付の画像', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  let puts: { askId: string; n: number; to: string; sealed: Uint8Array }[];
  let canPut: boolean;
  const withImages = () => {
    puts = [];
    canPut = true;
    peer = {
      ...peer,
      images: {
        readImage: (ref) => (ref.endsWith('.png') ? { bytes: PNG, mime: 'image/png' } : null),
        putBlob: () => (canPut ? async (askId, n, to, sealed) => { puts.push({ askId, n, to, sealed }); } : null),
      },
    };
    putPeer({ status: status({ launch_images: true }) });
  };

  it('画像を封じて頼みの ID の下に置き、頼みに images を載せる。接続先は同じ封を開ける', async () => {
    withImages();
    const r = await run(body({ images: ['/h/drops/1-0-a.png', '/h/drops/1-1-b.png'] }));
    expect(r).toEqual({ status: 'requested', requestId: 'req-1', device: 'Mac' });
    expect(puts.map((p) => [p.askId, p.n, p.to])).toEqual([['req-1', 0, PEER], ['req-1', 1, PEER]]);
    const route = { requestId: 'req-1', from: ME, to: PEER };
    expect(await openPeerChatBlob(ring, route, 1, puts[1]!.sealed)).toEqual(PNG);
    const put = (await a.asDevice(PEER).wire.pullChanges(0, 10)).peerLaunches ?? [];
    const opened = await openPeerLaunch(ring, route, put[0]!.sealed);
    expect(opened.images).toEqual([{ n: 0, mime: 'image/png', bytes: PNG.byteLength }, { n: 1, mime: 'image/png', bytes: PNG.byteLength }]);
  });

  it('画像を受け取れない版の PC（launch_images が無い）には、黙って落とさず断る。何も置かない', async () => {
    withImages();
    putPeer();
    const r = await run(body({ images: ['/h/drops/1-0-a.png'] }));
    expect(r).toMatchObject({ status: 'refused', reason: 'device-outdated', message: expect.stringContaining('Mac') });
    expect(puts).toEqual([]);
    expect((await a.peerLaunch.outbox(0)).launches).toHaveLength(0);
  });

  it('読めない添付（画像でない、保存先の外）と、5 枚以上は断る。画像の口が無ければ worker-outdated', async () => {
    withImages();
    expect(await run(body({ images: ['/h/drops/1-0-a.log'] }))).toMatchObject({ status: 'refused', reason: 'image-missing', message: expect.stringContaining('PNG・JPEG・WebP') });
    expect(await run(body({ images: ['1.png', '2.png', '3.png', '4.png', '5.png'] }))).toMatchObject({ status: 'refused', reason: 'image-missing' });
    canPut = false;
    expect(await run(body({ images: ['/h/drops/1-0-a.png'] }))).toMatchObject({ status: 'refused', reason: 'worker-outdated' });
    expect(puts).toEqual([]);
  });

  it('画像が無ければ、今までどおり images を載せない', async () => {
    withImages();
    await run(body());
    const put = (await a.asDevice(PEER).wire.pullChanges(0, 10)).peerLaunches ?? [];
    const opened = await openPeerLaunch(ring, { requestId: 'req-1', from: ME, to: PEER }, put[0]!.sealed);
    expect(opened).not.toHaveProperty('images');
  });
});
