import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PeerChatItem, PeerChatViewDto } from '@agent-hangar/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { issueMcpSecret } from '../runs/secrets.ts';
import { itemLines } from './peerScreenTools.ts';
import { callTool, ToolError, type ToolDeps } from './tools.ts';
import { noteTurnStart, waitForSessionTool, type WaitClock } from './waitTool.ts';

/**
 * 統括が、同期している別の PC で動いている会話に read_session_screen と wait_for_session を効かせる入口。
 * 見る側（peer chat）は偽の口に置き換え、ロックは runs の行で動かす。
 */

let db: Db;
let deps: ToolDeps;
let opens: string[];
let afters: (string | null | undefined)[];
let view: PeerChatViewDto;

const ORCH = { sessionId: 'orch', sessionSecret: true };
const OTHER = { sessionId: 'plain', sessionSecret: true };

const item = (over: Partial<PeerChatItem> & Pick<PeerChatItem, 'kind' | 'text'>): PeerChatItem => ({ uuid: `u${Math.random()}`, at: 1, ...over });
const ok = (items: PeerChatItem[], status: 'busy' | 'idle' | 'waiting' = 'idle'): PeerChatViewDto => ({
  ok: true, device: { deviceId: 'win', deviceName: 'Win' }, startedAfter: null,
  update: { sessionId: 'remote', link: 'p2p' as never, replace: true, status, items, queued: [], cursor: null },
});
const setLive = (live: string, at: number, reason: string | null = null) => db.prepare('update runs set live_status = ?, live_at = ?, live_reason = ? where id = ?').run(live, at, reason, 'r-remote');

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("insert into devices (id, name, platform, last_seen_at, updated_at, origin_device) values ('d', 'Mac', 'darwin', 1, 1, 'd'), ('win', 'Win', 'win32', 1, 1, 'win')").run();
  for (const id of ['orch', 'plain', 'remote']) db.prepare("insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device) values (?, 'claude-code', ?, '/w', 'd', 1, 'd')").run(id, `u-${id}`);
  db.prepare("insert into runs (id, session_id, device_id, kind, tmux_name, started_at, heartbeat_at, launch_params, updated_at, origin_device, live_status, live_at) values ('r-remote', 'remote', 'win', 'start', 'hangar-remote', 1, 1, '{}', 1, 'win', 'idle', 1)").run();
  issueMcpSecret(db, 'orch', 1);
  opens = [];
  afters = [];
  view = ok([item({ kind: 'user', text: '調べて' }), item({ kind: 'tool', text: '', tool: { name: 'Bash', summary: 'ls', ok: true } }), item({ kind: 'assistant', text: '終わりました\n2 行目', at: 3000 })]);
  deps = {
    db, deviceId: 'd', port: 4177, live: () => [], usage: () => ({ fiveHour: null, sevenDay: null, updatedAt: null }),
    runs: { start: () => { throw new Error('not in this test'); }, readScreen: () => { throw new Error('must not read locally'); }, aliveRun: () => ({ id: 'r-remote', deviceId: 'win' } as never), kill: () => { throw new Error('no'); } },
    settings: () => ({ orchestrator: { enabled: true, sessionId: 'orch', model: 'sonnet', effort: 'medium' } }),
    peerViewer: {
      open: async (sessionId, o) => { opens.push(sessionId); afters.push(o.after); return view; },
      unwatch: () => {},
      op: async () => ({ ok: true, queueId: 'q' }),
    },
  };
});

describe('itemLines', () => {
  it('項目を端末に似せた行にする。思考は載せず、確認は選択肢と答えも出す', () => {
    expect(itemLines(item({ kind: 'thinking', text: 'x' }))).toEqual([]);
    expect(itemLines(item({ kind: 'assistant', text: 'a\nb' }))).toEqual(['⏺ a', 'b']);
    expect(itemLines(item({ kind: 'permission', text: '', ask: { askId: 'k', kind: 'permission', tool: 'Bash', input: 'rm x', options: [{ key: '1', label: 'Yes' }, { key: '3', label: 'No' }], multi: false, allowText: false } }))).toEqual(['? Bash: rm x', '  1. Yes', '  3. No']);
  });
});

describe('read_session_screen（別の PC）', () => {
  it('統括は、見る側で読んだ最近の項目を screen に入れて返す（source は transcript）', async () => {
    const r = await callTool(deps, ORCH, 'read_session_screen', { session_id: 'remote' });
    expect(r).toEqual({ session_id: 'remote', device: 'Win', source: 'transcript', status: 'idle', waiting_for: null, screen: '❯ 調べて\n⏺ Bash(ls)\n⏺ 終わりました\n2 行目' });
  });

  it('手元の同期のコピーの続きではなく、頭から（元の PC の末尾から）読む。コピーが追いついた会話でも空にしない', async () => {
    await callTool(deps, ORCH, 'read_session_screen', { session_id: 'remote' });
    expect(afters).toEqual([null]);
  });

  it('lines は末尾の行数で切る', async () => {
    const r = await callTool(deps, ORCH, 'read_session_screen', { session_id: 'remote', lines: 2 }) as { screen: string };
    expect(r.screen).toBe('⏺ 終わりました\n2 行目');
  });

  it('答えていない確認があれば waiting_for に種類を入れる', async () => {
    view = ok([item({ kind: 'question', text: 'どれ？', ask: { askId: 'q', kind: 'question', input: 'どれ？', options: [{ key: '1', label: 'A' }], multi: false, allowText: true } })], 'waiting');
    const r = await callTool(deps, ORCH, 'read_session_screen', { session_id: 'remote' }) as { waiting_for: string | null; status: string };
    expect(r).toMatchObject({ waiting_for: 'question', status: 'waiting' });
  });

  it('元の PC につながらなければ断る', async () => {
    view = { ok: false, reason: 'unreachable' };
    await expect(callTool(deps, ORCH, 'read_session_screen', { session_id: 'remote' })).rejects.toThrow(/Win/);
  });

  it('統括でない会話からは、今までどおり断り、見る側も開かない', async () => {
    await expect((async () => callTool(deps, OTHER, 'read_session_screen', { session_id: 'remote' }))()).rejects.toBeInstanceOf(ToolError);
    expect(opens).toEqual([]);
  });
});

describe('wait_for_session（別の PC）', () => {
  const clockAt = (start: number, onSleep: (t: number) => void = () => {}): WaitClock => {
    let t = start;
    return { now: () => t, sleep: async (ms) => { t += ms; onSleep(t); }, pollMs: 1000 };
  };

  it('統括は、送った後に busy を見て idle になったら finished で、最後の返答を添える', async () => {
    noteTurnStart(db, 'remote', { at: 1000 });
    setLive('idle', 500);
    const clock = clockAt(1000, (t) => { if (t === 2000) setLive('busy', 1500); if (t === 4000) setLive('idle', 3500); });
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 60 }, clock);
    expect(r).toMatchObject({ session_id: 'remote', device: 'Win', state: 'finished', status: 'idle', turn_started: true, last_message: '終わりました\n2 行目' });
    expect(opens).toEqual(['remote']);
  });

  it('送る前のターンの idle は終わりと読まず、猶予の間は待つ。busy を見逃しても、送った後の idle なら finished', async () => {
    view = ok([item({ kind: 'assistant', text: '前の返答', at: 500 })]);
    noteTurnStart(db, 'remote', { at: 1000 });
    setLive('idle', 500);
    const clock = clockAt(1000, (t) => { if (t === 5000) setLive('idle', 4000); });
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 60 }, clock);
    expect(r).toMatchObject({ state: 'finished', turn_started: true, waited_seconds: 4 });
  });

  it('3 秒より短いターンはロックに書かれない。同期したトランスクリプトに送った後の返答が来たら、猶予を待たずに finished', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerwait-'));
    const p = path.join(dir, 'copy.jsonl');
    const line = (o: Record<string, unknown>) => JSON.stringify({ uuid: `u-${Math.random()}`, isSidechain: false, ...o });
    fs.writeFileSync(p, `${line({ type: 'assistant', timestamp: new Date(500).toISOString(), message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: '前' }] } })}\n`);
    db.prepare("insert into transcript_files (path, session_id, agent_id, size, mtime, indexed_bytes, indexer_version, device_id, agent) values (?, 'remote', null, 1, 1, 1, 1, 'win', 'claude-code')").run(p);
    noteTurnStart(db, 'remote', { at: 1000 });
    setLive('idle', 500);
    const clock = clockAt(1000, (t) => {
      if (t === 3000) fs.appendFileSync(p, `${line({ type: 'user', timestamp: new Date(1100).toISOString(), message: { role: 'user', content: '足して' } })}\n${line({ type: 'assistant', timestamp: new Date(1500).toISOString(), message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: '84' }] } })}\n`);
    });
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 60 }, clock);
    expect(r).toMatchObject({ state: 'finished', turn_started: true, waited_seconds: 2 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ロックにもコピーにも出ない短いターンは、猶予の間に見る側で数回だけ覗き、送った後の返答があれば finished', async () => {
    view = ok([item({ kind: 'user', text: '足して', at: 1100 }), item({ kind: 'assistant', text: '84', at: 1500 })]);
    noteTurnStart(db, 'remote', { at: 1000 });
    setLive('idle', 500);
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 60 }, clockAt(1000));
    expect(r).toMatchObject({ state: 'finished', turn_started: true, last_message: '84', waited_seconds: 3 });
    expect(opens).toEqual(['remote']);
  });

  it('覗くのは猶予の間に 3 回まで。返答が無ければ猶予の後に turn_started: false', async () => {
    view = ok([item({ kind: 'assistant', text: '前の返答', at: 500 })]);
    noteTurnStart(db, 'remote', { at: 1000 });
    setLive('idle', 500);
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 60 }, clockAt(1000));
    expect(r).toMatchObject({ state: 'finished', turn_started: false });
    expect(opens.length).toBe(4);
  });

  it('入力待ちになったら waiting で、確認の中身を見る側から添える', async () => {
    view = ok([item({ kind: 'permission', text: '', ask: { askId: 'k', kind: 'permission', tool: 'Bash', input: 'rm x', options: [{ key: '1', label: 'Yes' }], multi: false, allowText: false } })], 'waiting');
    setLive('waiting', 10, 'permission');
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 60 }, clockAt(1000));
    expect(r).toMatchObject({ state: 'waiting', status: 'waiting', waiting: { kind: 'permission', text: 'Bash: rm x' } });
  });

  it('送った時刻より古い返答は last_message に出さない（送る前のターンの返答）', async () => {
    view = ok([item({ kind: 'assistant', text: '前の返答', at: 500 })]);
    noteTurnStart(db, 'remote', { at: 1000 });
    setLive('idle', 500);
    const clock = clockAt(1000, (t) => { if (t === 3000) setLive('idle', 2500); });
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 60 }, clock);
    expect(r).toMatchObject({ state: 'finished', last_message: null });
  });

  it('動いたまま上限に来たら timeout。待つ間は見る側を開かない', async () => {
    setLive('busy', 10);
    let opened = 0;
    const clock = clockAt(1000, () => { opened = Math.max(opened, opens.length); });
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 5 }, clock);
    expect(r).toMatchObject({ state: 'timeout', status: 'busy' });
    expect(opened).toBe(0);
  });

  it('ロックが消えたら failed（not_running）', async () => {
    setLive('busy', 10);
    const clock = clockAt(1000, (t) => { if (t === 3000) db.prepare("update runs set ended_at = 2 where id = 'r-remote'").run(); });
    const r = await waitForSessionTool(deps, ORCH, { session_id: 'remote', timeout_seconds: 60 }, clock);
    expect(r).toMatchObject({ state: 'failed', reason: 'not_running', status: null });
  });

  it('統括でない会話からは、今までどおり断る', async () => {
    await expect(waitForSessionTool(deps, OTHER, { session_id: 'remote' }, clockAt(1000))).rejects.toBeInstanceOf(ToolError);
  });
});
