import type { PeerChatOpIn, PeerChatOpResult } from '@agent-hangar/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { issueMcpSecret } from '../runs/secrets.ts';
import type { PeerAsks } from '../orchestrator/peerAsks.ts';
import { callTool, ToolError, type ToolDeps } from './tools.ts';

/**
 * 統括が、同期している別の PC で動いている会話に send_to_session・list_pending_asks・answer_ask を効かせる入口。
 * 運ぶ道（peer chat の見る側）は偽の口に置き換え、何を頼んだかだけを見る。
 */

let db: Db;
let deps: ToolDeps;
let ops: { sessionId: string; op: PeerChatOpIn }[];
let opResult: PeerChatOpResult;
let peerAnswers: { askId: string; by: string; userTurn: boolean }[];

const ORCH = { sessionId: 'orch', sessionSecret: true };
const OTHER = { sessionId: 'plain', sessionSecret: true };

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("insert into devices (id, name, platform, last_seen_at, updated_at, origin_device) values ('d', 'Mac', 'darwin', 1, 1, 'd'), ('win', 'Win', 'win32', 1, 1, 'win')").run();
  for (const id of ['orch', 'plain', 'remote']) db.prepare("insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device) values (?, 'claude-code', ?, '/w', 'd', 1, 'd')").run(id, `u-${id}`);
  db.prepare("insert into runs (id, session_id, device_id, kind, tmux_name, started_at, heartbeat_at, launch_params, updated_at, origin_device, live_status) values ('r-remote', 'remote', 'win', 'start', 'hangar-remote', 1, 1, '{}', 1, 'win', 'busy')").run();
  issueMcpSecret(db, 'orch', 1);
  ops = [];
  opResult = { ok: true, queueId: 'q1' };
  peerAnswers = [];
  const peerAsks: PeerAsks = {
    list: async () => [{ ask_id: 'peer-1', session_id: 'remote', title: 'Windows の会話', project: null, kind: 'permission', tool: 'Bash', input: 'ls', description: null, options: [{ key: '1', label: 'Yes' }], answerable: true, since: 1, device: 'Win' }],
    owns: (id) => id === 'peer-1',
    answer: async (args, userTurn) => { peerAnswers.push({ askId: args.askId, by: args.by, userTurn }); return { ok: true, label: 'Yes' }; },
  };
  deps = {
    db, deviceId: 'd', port: 4177, live: () => [], usage: () => ({ fiveHour: null, sevenDay: null, updatedAt: null }),
    runs: { start: () => { throw new Error('not in this test'); }, sendInput: async () => { throw new Error('must not type locally'); }, aliveRun: () => ({ id: 'r-remote', deviceId: 'win' } as never), kill: () => { throw new Error('must not kill locally'); } },
    settings: () => ({ orchestrator: { enabled: true, sessionId: 'orch', model: 'sonnet', effort: 'medium' } }),
    orchestratorAsks: { list: () => ({ asks: [], policy: { text: null, auto_tools: [] } }), answer: async () => ({ ok: true, label: 'local' }), userTurn: () => true },
    orchestratorPeerAsks: peerAsks,
    peerViewer: {
      open: async () => ({ ok: false, reason: 'unreachable' }),
      unwatch: () => {},
      op: async (sessionId, op) => { ops.push({ sessionId, op }); return opResult; },
    },
  };
});

describe('send_to_session', () => {
  it('統括は、別の PC で動いている会話へ peer chat の send で送る', async () => {
    const r = await callTool(deps, ORCH, 'send_to_session', { session_id: 'remote', text: '続けて' });
    expect(r).toEqual({ session_id: 'remote', device: 'Win', sent_chars: 3, submitted: true });
    expect(ops).toEqual([{ sessionId: 'remote', op: { t: 'send', text: '続けて' } }]);
  });

  it('統括でない会話からは、今までどおり断る', async () => {
    await expect(callTool(deps, OTHER, 'send_to_session', { session_id: 'remote', text: '続けて' })).rejects.toBeInstanceOf(ToolError);
    expect(ops).toEqual([]);
  });

  it('submit: false は断る', async () => {
    await expect(callTool(deps, ORCH, 'send_to_session', { session_id: 'remote', text: 'x', submit: false })).rejects.toThrow(/submit/);
  });

  it('元の PC が設定で断れば、その旨を返す', async () => {
    opResult = { ok: false, reason: 'refused-by-setting' };
    await expect(callTool(deps, ORCH, 'send_to_session', { session_id: 'remote', text: 'x' })).rejects.toThrow(/Win/);
  });

  it('同期したロックが許可待ちでも、元の PC の保留に任せて送る（ロックは遅れるので、答えた直後の送信を断らない）', async () => {
    db.prepare("update runs set live_status = 'waiting', live_reason = 'permission' where id = 'r-remote'").run();
    const r = await callTool(deps, ORCH, 'send_to_session', { session_id: 'remote', text: 'x' });
    expect(r).toMatchObject({ session_id: 'remote', submitted: true });
    expect(ops).toEqual([{ sessionId: 'remote', op: { t: 'send', text: 'x' } }]);
  });
});

describe('list_pending_asks と answer_ask', () => {
  it('一覧に別の PC の確認を足す', async () => {
    const r = await callTool(deps, ORCH, 'list_pending_asks', {}) as { asks: { ask_id: string; device?: string }[] };
    expect(r.asks.map((a) => [a.ask_id, a.device])).toEqual([['peer-1', 'Win']]);
  });

  it('別の PC の確認の答えは、別の PC の芯へ回す', async () => {
    const r = await callTool(deps, ORCH, 'answer_ask', { ask_id: 'peer-1', option: '1', by: 'user' });
    expect(r).toEqual({ ok: true, label: 'Yes' });
    expect(peerAnswers).toEqual([{ askId: 'peer-1', by: 'user', userTurn: true }]);
  });

  it('手元の確認は今までどおり手元の芯へ', async () => {
    const r = await callTool(deps, ORCH, 'answer_ask', { ask_id: 'local-1', option: '1', by: 'user' });
    expect(r).toEqual({ ok: true, label: 'local' });
    expect(peerAnswers).toEqual([]);
  });
});
