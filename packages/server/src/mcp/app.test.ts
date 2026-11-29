import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { t as tt } from '@agent-hangar/shared';
import { VERSION } from '../boot/options.ts';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { IndexerService } from '../indexer/service.ts';
import { claudeTranscriptSource } from '../provider/claude-code/transcript/source.ts';
import { assignSessions } from '../projects/registry.ts';
import { copyFixtureClaudeDir, SESSION_ALPHA } from '../../test/fixtures.ts';
import { ALWAYS_LOADED_TOOLS, createMcpApp } from './app.ts';
import { TOOL_NAMES } from './tools.ts';

let dir: string;
let home: string;
let db: Db;
let alphaId: string;
let app: ReturnType<typeof createMcpApp>;
const TOKEN = 'tok';
const H = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

beforeEach(async () => {
  dir = copyFixtureClaudeDir();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-mcpapp-'));
  db = openDb(':memory:');
  await new IndexerService({ db, deviceId: 'd', transcript: claudeTranscriptSource({ claudeDir: dir }), isRunning: () => false }).fullScan();
  upsertShared(db, 'projects', { id: 'p1', name: 'alpha', status: 'active', is_scratch: 0 }, 'd');
  upsertShared(db, 'project_roots', { id: 'r1', project_id: 'p1', device_id: 'd', path: '/Users/me/workspace/alpha', resolved: 1 }, 'd');
  assignSessions(db, 'd');
  alphaId = (db.prepare('select id from sessions where provider_session_id = ?').get(SESSION_ALPHA) as { id: string }).id;
  app = createMcpApp({ db, deviceId: 'd', port: 4177, token: TOKEN, live: () => [], runs: { start: () => { throw new Error('not in this test'); } },
    usage: () => ({ fiveHour: null, sevenDay: null, updatedAt: null }) });
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

/** JSON でも SSE でも 1 件目の JSON-RPC 応答を取り出す。 */
async function rpc(path: string, method: string, params: unknown, id = 1, headers: Record<string, string> = H): Promise<{ status: number; body: { result?: Record<string, unknown>; error?: { message: string } } }> {
  const res = await app.request(path, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  const text = await res.text();
  if (!res.ok) return { status: res.status, body: {} };
  const ct = res.headers.get('content-type') ?? '';
  const json = ct.includes('text/event-stream') ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())[0]! : text;
  return { status: res.status, body: JSON.parse(json) };
}
const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } };

describe('createMcpApp', () => {
  it('認証：トークン無しは 401、Origin 違いは 403', async () => {
    expect((await app.request('/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await app.request('/', { method: 'POST', headers: { ...H, origin: 'https://evil.example' }, body: '{}' })).status).toBe(403);
  });
  it('Origin 無しは通し、開発用の 5173 は通さない', async () => {
    // MCP クライアントは Origin を送らないので、無い要求を弾いてはいけない。
    expect((await rpc('/', 'initialize', INIT)).status).toBe(200);
    expect((await rpc('/', 'initialize', INIT, 1, { ...H, origin: 'http://127.0.0.1:4177' })).status).toBe(200);
    expect((await app.request('/', { method: 'POST', headers: { ...H, origin: 'http://localhost:5173' }, body: '{}' })).status).toBe(403);
  });
  it('wait_for_session だけ SSE で答え、ほかのツールは JSON で答える', async () => {
    const call = (name: string, args: unknown) => app.request('/', { method: 'POST', headers: H, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const wait = await call('wait_for_session', { session_id: alphaId, timeout_seconds: 0 });
    expect(wait.headers.get('content-type')).toContain('text/event-stream');
    const data = (await wait.text()).split('\n').find((l) => l.startsWith('data:') && l.includes('result'))!;
    const parsed = JSON.parse(data.slice(5)) as { result: { content: { text: string }[] } };
    expect(JSON.parse(parsed.result.content[0]!.text)).toMatchObject({ session_id: alphaId, state: 'failed', reason: 'not_running' });
    expect((await call('list_projects', {})).headers.get('content-type')).toContain('application/json');
  });
  it('wait_for_session は、呼び手が進みの印を付けたら待つ間に進みを流す', async () => {
    const busy = createMcpApp({ db, deviceId: 'd', port: 4177, token: TOKEN, waitProgressMs: 50, runs: { start: () => { throw new Error('not in this test'); } }, usage: () => ({ fiveHour: null, sevenDay: null, updatedAt: null }),
      live: () => [{ sessionId: SESSION_ALPHA, status: 'busy', name: null, nameSource: null, cwd: '/x', pid: 1 }] });
    const res = await busy.request('/', { method: 'POST', headers: H, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_session', arguments: { session_id: alphaId, timeout_seconds: 1 }, _meta: { progressToken: 7 } } }) });
    const events = (await res.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)) as { method?: string; params?: { progressToken?: number }; result?: unknown });
    const beats = events.filter((e) => e.method === 'notifications/progress');
    expect(beats.length).toBeGreaterThan(2);
    expect(beats[0]!.params!.progressToken).toBe(7);
    expect(events.at(-1)!.result).toBeDefined();
  });
  it('initialize と tools/list', async () => {
    const init = await rpc('/', 'initialize', INIT);
    expect(init.status).toBe(200);
    expect((init.body.result!.serverInfo as { name: string }).name).toBe('agent-hangar');
    // MCP で名乗る版も、/health と同じアプリの版である。
    expect((init.body.result!.serverInfo as { version: string }).version).toBe(VERSION);
    const list = await rpc('/', 'tools/list', {}, 2);
    const tools = list.body.result!.tools as { name: string; description: string }[];
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    // 説明文は先頭が `agent-hangar:` である。含むだけの検査では、途中に紛れ込んでも通ってしまう。
    for (const t of tools) expect(t.description, t.name).toMatch(/^agent-hangar:/);
  });
  it('list_projects と list_sessions の説明は、セッション別 URL でも共通の URL と同じ', async () => {
    const desc = async (path: string, name: string) => ((await rpc(path, 'tools/list', {}, 2)).body.result!.tools as { name: string; description: string }[]).find((t) => t.name === name)!.description;
    for (const name of ['list_projects', 'list_sessions']) expect(await desc(`/s/${alphaId}`, name), name).toBe(await desc('/', name));
  });
  it('毎ターン使う 4 本だけを、遅延させずに最初から読み込ませる（_meta の anthropic/alwaysLoad）', async () => {
    const list = await rpc('/', 'tools/list', {}, 2);
    const tools = list.body.result!.tools as { name: string; _meta?: Record<string, unknown> }[];
    const always = tools.filter((t) => t._meta?.['anthropic/alwaysLoad'] === true).map((t) => t.name).sort();
    expect(always).toEqual([...ALWAYS_LOADED_TOOLS].sort());
    expect(always).toEqual(['notify_user', 'propose_session_status', 'set_session_summary', 'set_turn_intent']);
    // ほかのツールには印を付けない（偽の印も付けない）。付けると、そのぶんだけ毎回の要求が太る。
    for (const t of tools.filter((x) => !always.includes(x.name))) expect(t._meta?.['anthropic/alwaysLoad'], t.name).toBeUndefined();
  });
  it('tools/call は結果を text に包む', async () => {
    const r = await rpc('/', 'tools/call', { name: 'list_projects', arguments: {} }, 3);
    const content = r.body.result!.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]!.text)[0].name).toBe('alpha');
    const bad = await rpc('/', 'tools/call', { name: 'get_project', arguments: { project_id: 'nope' } }, 4);
    expect(bad.body.result!.isError).toBe(true);
  });
  it('GET の SSE は開かず 405 を返す。鍵の検査は先に済ませる', async () => {
    // 開いたままの GET が切れると、Claude Code はサーバが落ちたと見て、15 秒ほど繋ぎ直しを試した後に諦める。
    // hangar は状態を持たないので、GET の流れで送るものが無い。開かなければ、サーバを起動し直した後の次の呼び出しがそのまま通る。
    const get = (p: string, headers: Record<string, string>) => app.request(p, { method: 'GET', headers });
    const sse = { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' };
    for (const p of ['/', `/s/${alphaId}`]) {
      const res = await get(p, sse);
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST, DELETE');
      expect(res.headers.get('content-type') ?? '').not.toContain('text/event-stream');
      expect((await get(p, { accept: 'text/event-stream' })).status).toBe(401);
    }
    // POST はこれまでどおり通る。
    expect((await rpc('/', 'initialize', INIT)).status).toBe(200);
  });
  it('セッション別 URL では session_id を省ける。無いセッションは 404', async () => {
    const r = await rpc(`/s/${alphaId}`, 'tools/call', { name: 'set_turn_intent', arguments: { text: 'from mcp' } }, 5);
    expect(JSON.parse((r.body.result!.content as { text: string }[])[0]!.text)).toMatchObject({ ok: true, session_id: alphaId });
    expect((await app.request('/s/nope', { method: 'POST', headers: H, body: '{}' })).status).toBe(404);
  });
  it('set_turn_intent は to を引数に持たない。古い呼び出しが to を付けても断られず、書ける', async () => {
    const list = await rpc('/', 'tools/list', {}, 14);
    const tool = (list.body.result!.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[]).find((t) => t.name === 'set_turn_intent')!;
    expect(Object.keys(tool.inputSchema.properties)).not.toContain('to');
    const r = await rpc(`/s/${alphaId}`, 'tools/call', { name: 'set_turn_intent', arguments: { text: 'old call', to: ['os'] } }, 15);
    expect(r.body.result!.isError).not.toBe(true);
    expect(JSON.parse((r.body.result!.content as { text: string }[])[0]!.text)).toMatchObject({ ok: true });
  });
  it('set_notify_preference の説明は OS の名前を固定せず、引数の説明と重ならない', async () => {
    const list = await rpc('/', 'tools/list', {}, 16);
    const tool = (list.body.result!.tools as { name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }[]).find((t) => t.name === 'set_notify_preference')!;
    expect(tool.description).not.toMatch(/Mac/);
    expect(tool.inputSchema.properties.whileFocused!.description).not.toMatch(/Mac/);
    expect(tool.description).not.toContain('notify on the Mac');
  });
  it('セッションのノート（set_session_memo）はツールごと無い。古い一覧を持つ Claude が呼んでも、書かずに isError で返る', async () => {
    const list = await rpc('/', 'tools/list', {}, 12);
    expect((list.body.result!.tools as { name: string }[]).map((t) => t.name)).not.toContain('set_session_memo');
    const r = await rpc(`/s/${alphaId}`, 'tools/call', { name: 'set_session_memo', arguments: { text: 'from mcp' } }, 13);
    expect(r.body.result!.isError).toBe(true);
    expect(db.prepare('select count(*) n from session_notes').get()).toEqual({ n: 0 });
  });
  it('対になるツールの名前は、説明の頭 120 字に書く（opencode の Code Mode の一覧は説明を 120 字で切り、引数の多いツールを載せない）', async () => {
    const PAIRS: [string, 'mcp.tool.waitForSession' | 'mcp.tool.readSessionScreen' | 'mcp.tool.stopSession', string[]][] = [
      ['wait_for_session', 'mcp.tool.waitForSession', ['send_to_session', 'create_session']],
      ['read_session_screen', 'mcp.tool.readSessionScreen', ['send_to_session']],
      ['stop_session', 'mcp.tool.stopSession', ['resume_session']],
    ];
    const list = await rpc('/', 'tools/list', {}, 2);
    const tools = list.body.result!.tools as { name: string; description: string }[];
    for (const [name, key, partners] of PAIRS) {
      const heads = [tools.find((t) => t.name === name)!.description, ...(['ja', 'en'] as const).map((l) => `agent-hangar: ${tt(l, key)}`)].map((d) => d.slice(0, 117));
      for (const h of heads) for (const p of partners) expect(h, `${name} → ${p}`).toContain(p);
    }
  });
  it('propose_session_status の説明文は、聞かずに confirmed を立てないよう求める', async () => {
    const list = await rpc('/', 'tools/list', {}, 6);
    const tools = list.body.result!.tools as { name: string; description: string }[];
    expect(tools.find((t) => t.name === 'propose_session_status')!.description).toBe('agent-hangar: このセッション（session_id を渡せば他のセッション）のステータス（Done か Paused）を提案する。ユーザーが会話の中で選んだときだけ confirmed を true にする。ユーザーに聞かずに true にしてはいけない。confirmed なしの提案は、会話が終了した時点で hangar が確定する（リマインダーの日付が過ぎた Paused の提案は破棄する）。PC の再起動などで中断した会話では確定しない。');
  });
  it('propose_session_status の引数には説明が載る', async () => {
    const list = await rpc('/', 'tools/list', {}, 7);
    const tools = list.body.result!.tools as { name: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
    const props = tools.find((t) => t.name === 'propose_session_status')!.inputSchema.properties;
    expect(props.note!.description).toBe('根拠の一文。必須（1〜200 字）');
    expect(props.return_on!.description).toBe('リマインダーの日付。YYYY-MM-DD（この PC の暦。過去の日は不可）。confirmed なしの paused では必須。confirmed: true の paused では任意で、省くと日付なし（ホームの「今日」には表示しない）');
    expect(props.return_time!.description).toBe('リマインダーの時刻。HH:MM（24 時間、00:00〜23:59、この PC の時刻）。確認する時刻に意味があるときだけ渡す。省くと「その日のうち」になる。return_on と合わせて過去になる時点は不可');
    expect(props.confirmed!.description).toBe('ユーザーが会話の中で選んだときだけ true');
  });
  it('search_sessions は provider を引数に持たず、古い呼び手が渡しても断らない', async () => {
    const list = await rpc('/', 'tools/list', {}, 8);
    const tools = list.body.result!.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
    expect(Object.keys(tools.find((t) => t.name === 'search_sessions')!.inputSchema.properties).sort()).toEqual(['file', 'limit', 'project_id', 'query', 'since', 'sort', 'until']);
    const r = await rpc('/', 'tools/call', { name: 'search_sessions', arguments: { query: 'チャンネル', provider: 'claude-code' } }, 9);
    expect(r.body.result!.isError).toBeUndefined();
    const content = r.body.result!.content as { text: string }[];
    expect(JSON.parse(content[0]!.text).hits.length).toBeGreaterThan(0);
  });
  it('update_project の add_todos は、文字列と { text, note } の混ざった配列を MCP の層で断らない', async () => {
    const r = await rpc('/', 'tools/call', { name: 'update_project', arguments: { project_id: 'p1', add_todos: ['a', { text: 'b', note: '理由' }, { text: 'c' }] } }, 10);
    expect(r.body.result!.isError).toBeUndefined();
    const todos = JSON.parse((r.body.result!.content as { text: string }[])[0]!.text).todos as { text: string; suggestion: unknown }[];
    expect(todos.map((t) => [t.text, t.suggestion])).toEqual([['a', { note: null }], ['b', { note: '理由' }], ['c', { note: null }]]);
  });
  it('update_project の append_memo は、やめた引数として MCP の層が捨てる。エラーにも notice にもせず、ほかの項目は書く', async () => {
    const r = await rpc('/', 'tools/call', { name: 'update_project', arguments: { project_id: 'p1', append_memo: '追記' } }, 11);
    expect(r.body.result!.isError).toBeUndefined();
    const body = JSON.parse((r.body.result!.content as { text: string }[])[0]!.text) as { notice?: string };
    expect(body.notice).toBeUndefined();
  });
});

describe('言語', () => {
  let language: 'ja' | 'en';
  const JAPANESE = /[\u3040-\u30ff\u4e00-\u9fff]/;
  const textOf = (r: Awaited<ReturnType<typeof rpc>>) => (r.body.result!.content as { text: string }[])[0]!.text;
  beforeEach(() => {
    language = 'en';
    app = createMcpApp({ db, deviceId: 'd', port: 4177, token: TOKEN, live: () => [], runs: { start: () => { throw new Error('not in this test'); } },
      usage: () => ({ fiveHour: null, sevenDay: null, updatedAt: null }), language: () => language });
  });

  it('英語では、ツールの説明と引数の説明がすべて英語になる', async () => {
    const list = await rpc('/', 'tools/list', {}, 2);
    const tools = list.body.result!.tools as { name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) {
      expect(t.description, t.name).toMatch(/^agent-hangar: [A-Z]/);
      expect(JAPANESE.test(JSON.stringify(t)), t.name).toBe(false);
    }
    const propose = tools.find((t) => t.name === 'propose_session_status')!;
    expect(propose.description).toBe('agent-hangar: Suggests a status for this session, or for another session when session_id is given (Done or Paused). Set confirmed to true only when the user chose it in the conversation. Never set it to true without asking the user. hangar confirms a suggestion made without confirmed when the session exits (a Paused suggestion whose reminder date has passed is discarded). It is not confirmed when the session was interrupted, for example by a PC restart.');
    expect(propose.inputSchema.properties.return_on!.description).toBe('Reminder date. YYYY-MM-DD (local calendar; past dates are not allowed). Required for paused without confirmed. Optional for paused with confirmed: true; leave it out for no date (it then does not show under Today on Home)');
  });

  it('英語では、ツールの失敗が英語で返り、下の層の検査の文も同じ言語で出る', async () => {
    const missing = await rpc('/', 'tools/call', { name: 'get_project', arguments: { project_id: 'nope' } }, 3);
    expect(missing.body.result!.isError).toBe(true);
    expect(textOf(missing)).toBe('Project not found: nope');
    expect(textOf(await rpc('/', 'tools/call', { name: 'update_project', arguments: { project_id: 'p1', propose_done: [{ todo_id: 'x', note: ' ' }] } }, 4))).toBe('The note (one-sentence reason) in propose_done is empty');
    expect(textOf(await rpc(`/s/${alphaId}`, 'tools/call', { name: 'propose_session_status', arguments: { status: 'paused', note: 'x', return_time: '10:00' } }, 5))).toBe('Give the reminder time together with a date');
    expect(textOf(await rpc(`/s/${alphaId}`, 'tools/call', { name: 'set_turn_intent', arguments: { session_id: 'other', text: 'x' } }, 6))).toBe(`This MCP URL is for session ${alphaId} only. You cannot specify another session_id`);
  });

  it('言語は要求のたびに読む', async () => {
    const call = () => rpc('/', 'tools/call', { name: 'get_project', arguments: { project_id: 'nope' } }, 7);
    expect(textOf(await call())).toBe('Project not found: nope');
    language = 'ja';
    expect(textOf(await call())).toBe('プロジェクトが見つかりません: nope');
  });
});
