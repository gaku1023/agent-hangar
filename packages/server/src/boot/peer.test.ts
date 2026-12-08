import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveEpochKeys, randomEpochKey, sealPeerAnswer, sealPeerResult, type LiveSessionDto, type PeerKeyring, type PeerLaunchResult, type PeerRoute } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { ensureSession } from '../indexer/write.ts';
import { onUnread } from '../live/unread.ts';
import { softDeleteShared, upsertShared } from '../db/shared.ts';
import { recordPeerRequest } from '../peer/outbox.ts';
import { FakeCloudClient } from '../../test/fake-cloud.ts';
import { bootPeer, callerScreenReady } from './peer.ts';

const ME = 'pc-a';
const PEER = 'pc-b';
const route: PeerRoute = { requestId: 'req-1', from: ME, to: PEER };
const NOW = 5_000_000;

let db: Db;
let a: FakeCloudClient;
let b: FakeCloudClient;
let ring: PeerKeyring;
let caller: string;
let live: LiveSessionDto[];
let canCarry: boolean;
let sent: { tmux: string; text: string; submit: boolean }[];
let parts: ReturnType<typeof bootPeer>;
let toasts: unknown[];

beforeEach(async () => {
  db = openDb(':memory:');
  a = new FakeCloudClient({ deviceId: ME, now: () => NOW });
  b = a.asDevice(PEER);
  await b.pullChanges(0, 10);
  const keys = await deriveEpochKeys(1, randomEpochKey());
  ring = { current: () => keys, at: (n) => (n === 1 ? keys : null) };
  caller = ensureSession(db, 'u1', '/w', ME);
  db.prepare('insert into runs (id, session_id, device_id, kind, tmux_name, started_at, heartbeat_at, launch_params, updated_at, origin_device) values (?,?,?,?,?,?,?,?,?,?)').run('run-1', caller, ME, 'start', 'hangar-run-1', 1, NOW, '{}', 1, ME);
  live = [{ sessionId: 'u1', status: 'idle', name: null, nameSource: null, cwd: '/w', pid: 1 }];
  canCarry = true;
  sent = [];
  toasts = [];
  parts = bootPeer({
    home: { db, home: '/nonexistent-hangar-home', device: { id: ME, name: 'Win' } as never, settings: { current: {} } as never, language: () => 'ja' },
    runs: { runs: { start: vi.fn(), sendInput: async (tmux: string, text: string, submit: boolean) => { sent.push({ tmux, text, submit }); } } as never, accounts: {} as never, claudeBin: () => null },
    delivery: { live: { current: () => live, onChange: () => () => {} }, hub: { broadcast: (ev: unknown) => { toasts.push(ev); } } },
    sync: {
      engine: { on: () => () => {} } as never,
      canCarryPeer: () => canCarry,
      peerLink: () => (canCarry ? { api: a.peerLaunch, ring: async () => ring, reread: async () => {} } : null),
    },
    now: () => NOW,
    setInterval: (() => ({ unref() {} })) as never,
  });
});
afterEach(() => { parts?.stop(); db.close(); });

async function placeAndRespond(): Promise<void> {
  await a.peerLaunch.put({ id: 'req-1', to: PEER, sealed: '1.c2VhbGVk' });
  recordPeerRequest(db, { requestId: 'req-1', to: PEER, callerSessionId: caller, now: NOW });
  await b.peerLaunch.claim('req-1');
  await b.peerLaunch.answer('req-1', true, await sealPeerAnswer(ring, route, { ok: true, sessionId: 'child-1', title: 'worker' }));
  const body: PeerLaunchResult = { v: 1, at: NOW, sessionId: 'child-1', title: 'worker', reason: 'idle', summary: '要約です', status: null, lastReply: '最後の返答です', truncated: false };
  await b.peerLaunch.postResult('req-1', { seq: 1, sealed: await sealPeerResult(ring, route, 1, body) });
}

describe('bootPeer の呼ぶ側', () => {
  it('常時接続の result で取得を回し、呼び出し元の画面へ入力として送り込む', async () => {
    await placeAndRespond();
    parts.onBell('result', 'req-1');
    await vi.waitFor(() => { expect(sent).toHaveLength(1); });
    expect(sent[0]).toMatchObject({ tmux: 'hangar-run-1', submit: true });
    expect(sent[0]!.text).toContain('最後の返答です');
  });

  it('頼みが来た知らせ（launch）では取得しない', async () => {
    await placeAndRespond();
    parts.onBell('launch', 'req-1');
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(0);
  });

  it('Worker の版が足りなければ取得しない', async () => {
    await placeAndRespond();
    canCarry = false;
    parts.onBell('result', 'req-1');
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(0);
  });

  it('呼び出し元の run が無ければ入力にせず保留したままにする', async () => {
    await placeAndRespond();
    db.prepare('update runs set ended_at = 1 where id = ?').run('run-1');
    parts.onBell('result', 'req-1');
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(0);
  });
  it('呼び出し元が消えていれば、起動した会話を軸に OS とスマホの通知を ask で出し、画面の通知カードだけにしない（D14）', async () => {
    const child = 'child-1';
    upsertShared(db, 'sessions', { id: child, provider: 'claude-code', provider_session_id: 'uc', cwd: '/w', home_device: PEER }, PEER);
    await placeAndRespond();
    softDeleteShared(db, 'sessions', caller, ME);
    const got: { id: string; sent: string[]; meta: unknown }[] = [];
    const off = onUnread((id, _t, _c, s, meta) => { got.push({ id, sent: s, meta }); });
    try {
      parts.onBell('result', 'req-1');
      await vi.waitFor(() => { expect(got).toHaveLength(1); });
    } finally { off(); }
    expect(got[0]).toMatchObject({ id: child, meta: { kind: 'ask', immediate: true } });
    expect(got[0]!.sent).toEqual(expect.arrayContaining(['os', 'phone']));
    expect(got[0]!.sent).not.toContain('unread');
    expect(sent).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('軸にする会話がこの PC に無ければ、画面の通知カードに落とす', async () => {
    await placeAndRespond();
    softDeleteShared(db, 'sessions', caller, ME);
    parts.onBell('result', 'req-1');
    await vi.waitFor(() => { expect(toasts).toHaveLength(1); });
  });
});

describe('callerScreenReady（知らせを打つ前に呼び出し元の画面を読む）', () => {
  const RULE = '─'.repeat(40);
  const EMPTY = [RULE, '❯ ', RULE, 'footer'].join('\n');
  const DRAFT = [RULE, '❯ hello', RULE, 'footer'].join('\n');
  const QUESTION = [' ☐ 向き', ' どちらにしますか', '❯ 1. 案 A', '  2. 案 B', '  3. Type something.', RULE, '  4. Chat about this', 'Enter to select · Esc to cancel'].join('\n');
  const ready = (capture: (name: string) => Promise<string | null>, panes = true) =>
    callerScreenReady({ db, deviceId: ME, now: () => NOW, panes: () => (panes ? { captureStyled: capture } : null) });

  it('確認が無く入力欄が空なら true、打ちかけか確認があれば false', async () => {
    const names: string[] = [];
    expect(await ready(async (n) => { names.push(n); return EMPTY; })(caller)).toBe(true);
    expect(names).toEqual(['hangar-run-1']);
    expect(await ready(async () => DRAFT)(caller)).toBe(false);
    expect(await ready(async () => QUESTION)(caller)).toBe(false);
  });

  it('Claude Code でない会話は画面を読まずに true（登録の状態だけで決める）', async () => {
    db.prepare("update sessions set provider = 'codex' where id = ?").run(caller);
    let read = 0;
    expect(await ready(async () => { read += 1; return DRAFT; })(caller)).toBe(true);
    expect(read).toBe(0);
  });

  it('この PC で動いていない、画面の裏が無い、画面が読めないときは false', async () => {
    expect(await ready(async () => EMPTY, false)(caller)).toBe(false);
    expect(await ready(async () => null)(caller)).toBe(false);
    expect(await ready(async () => EMPTY)('no-such-session')).toBe(false);
    db.prepare('delete from runs').run();
    expect(await ready(async () => EMPTY)(caller)).toBe(false);
  });

  it('画面の読み出しが投げたら、そのまま投げる（PeerOutbox が保留したままにする）', async () => {
    await expect(ready(async () => { throw new Error('pane gone'); })(caller)).rejects.toThrow('pane gone');
  });
});
