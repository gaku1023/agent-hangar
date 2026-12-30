import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../db/open.ts';
import { RunError } from '../../runs/manager.ts';
import { SESSION_ALPHA } from '../../../test/fixtures.ts';
import { EditorMissingError } from '../../external/open.ts';
import { upsertShared } from '../../db/shared.ts';
import { recordPeers } from '../../sync/peers.ts';
import { writeAnswer, writeAsk } from '../../sync/takeoverRows.ts';
import { createApp, type AppDeps, type ExternalApi, type RunsApi } from '../app.ts';
import { H, launched, run, testDeps, type TestWorld } from '../testing.ts';
import { pathRefId } from '../../db/pathRef.ts';

// run の経路（routes/runs.ts）の試験。依存は testDeps() で組み、createApp を通して /api の下から叩く。

let t: TestWorld;
let app: ReturnType<typeof createApp>;
let db: Db;
let ws: string;
let deps: AppDeps;
/** 偽物の口が呼ばれた順。testDeps の calls と同じ配列である。 */
let calls: string[];
let runs: RunsApi;
let external: ExternalApi;
const get = (p: string, headers: Record<string, string> = H) => app.request(p, { headers });
const json = async (r: Response) => ({ status: r.status, body: await r.json() });

beforeEach(async () => {
  t = await testDeps();
  ({ db, ws, runs, external, deps, calls } = t);
  app = createApp(deps);
});
afterEach(() => { t.dispose(); });

describe('routes', () => {
  it('ターミナルからの起動は base64 の本文を読んで渡し、断ったら理由を返す', async () => {
    const post = (body: unknown) => app.request('/api/runs/terminal', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const b64 = (x: string) => Buffer.from(x).toString('base64');
    const r = await post({ cwd: b64('/w/a'), args: b64(['--model', 'opus'].join('\0')), env: b64('A=1\0') });
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ ...launched, attached: false });
    expect(runs.startFromTerminal).toHaveBeenCalledWith({ cwd: '/w/a', args: ['--model', 'opus'], env: { A: '1' } });
    expect((await post({ cwd: 'x' })).status).toBe(400);
    const refused = await post({ cwd: b64('/w/a'), args: b64('--session-id\0x'), env: '' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain('--session-id');
  });
  it('ターミナルからの起動は、agent が無ければ Claude Code（古い包み方の本文）、opencode なら opencode の口へ渡し、知らない agent は 400', async () => {
    const post = (body: unknown) => app.request('/api/runs/terminal', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const b64 = (x: string) => Buffer.from(x).toString('base64');
    const oc = runs.startOpencodeFromTerminal as unknown as ReturnType<typeof vi.fn>;
    expect((await post({ cwd: b64('/w/a'), args: '', env: '' })).status).toBe(201);
    expect(runs.startFromTerminal).toHaveBeenCalledTimes(1);
    expect(oc).not.toHaveBeenCalled();
    oc.mockImplementationOnce(async () => { await new Promise((r) => setTimeout(r, 5)); return { ...launched, attached: false }; });
    const ok = await post({ cwd: b64('/w/a'), args: b64('--auto'), env: '', agent: 'opencode' });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ ...launched, attached: false });
    expect(oc).toHaveBeenCalledWith({ cwd: '/w/a', args: ['--auto'], env: {} });
    expect(runs.startFromTerminal).toHaveBeenCalledTimes(1);
    expect((await post({ cwd: b64('/w/a'), args: '', env: '', agent: 'gemini' })).status).toBe(400);
  });
  it('ターミナルからの起動は、agent が codex なら codex の口へ渡し、claude と opencode の口には渡さない', async () => {
    const post = (body: unknown) => app.request('/api/runs/terminal', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const b64 = (x: string) => Buffer.from(x).toString('base64');
    const cx = runs.startCodexFromTerminal as unknown as ReturnType<typeof vi.fn>;
    cx.mockImplementationOnce(async () => { await new Promise((r) => setTimeout(r, 5)); return { ...launched, attached: false }; });
    const ok = await post({ cwd: b64('/w/a'), args: b64(['-m', 'x'].join('\0')), env: '', agent: 'codex' });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ ...launched, attached: false });
    expect(cx).toHaveBeenCalledWith({ cwd: '/w/a', args: ['-m', 'x'], env: {} });
    expect(runs.startFromTerminal).not.toHaveBeenCalled();
    expect(runs.startOpencodeFromTerminal).not.toHaveBeenCalled();
    cx.mockImplementationOnce(async () => { throw new RunError(400, 'Codex は有効になっていません'); });
    const refused = await post({ cwd: b64('/w/a'), args: '', env: '', agent: 'codex' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('Codex は有効になっていません');
  });
  it('起動は非同期の start（opencode の materialize）を待ってから 201 で答え、断りは理由つきの 400 にする', async () => {
    const post = (body: unknown) => app.request('/api/runs', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const start = runs.start as unknown as ReturnType<typeof vi.fn>;
    start.mockImplementationOnce(async () => { await new Promise((r) => setTimeout(r, 5)); return launched; });
    const ok = await post({ projectId: 'p1', agent: 'opencode' });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual(launched);
    expect(start).toHaveBeenLastCalledWith({ projectId: 'p1', agent: 'opencode' });
    start.mockImplementationOnce(async () => { await new Promise((r) => setTimeout(r, 5)); throw new RunError(400, 'opencode は有効になっていません'); });
    const refused = await post({ projectId: 'p1', agent: 'opencode' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('opencode は有効になっていません');
  });
  it('起動、再開、フォーク、停止', async () => {
    const post = (p: string, body?: unknown) => app.request(p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const r = await post('/api/runs', { projectId: 'p1', name: 'n' });
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual(launched);
    expect(runs.start).toHaveBeenCalledWith({ projectId: 'p1', name: 'n' });
    expect((await post('/api/runs', {})).status).toBe(400);
    expect((await post('/api/runs')).status).toBe(400);
    expect((await post('/api/sessions/s1/resume')).status).toBe(201);
    expect((await post('/api/sessions/busy/resume')).status).toBe(409);
    expect((await post('/api/sessions/s1/attach')).status).toBe(201);
    expect((await post('/api/sessions/busy/attach')).status).toBe(409);
    expect((await post('/api/sessions/s1/adopt')).status).toBe(201);
    const a = await post('/api/sessions/busy/adopt');
    expect(a.status).toBe(409);
    expect((await a.json()).error).toBe('作業中です');
    const f = await post('/api/sessions/s1/fork');
    expect((await f.json()).sessionId).toBe('s2');
    const k = await app.request('/api/runs/r1', { method: 'DELETE', headers: H });
    expect((await k.json()).endReason).toBe('killed');
    expect((await app.request('/api/runs/nope', { method: 'DELETE', headers: H })).status).toBe(404);
    expect((await json(await get('/api/runs'))).body.tabs).toHaveLength(2);
  });
  it('再開は、残った claude の選び方（stray）を渡し、断られたら pid を添えて返す', async () => {
    const post = (p: string, body?: unknown) => app.request(p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect((await post('/api/sessions/s1/resume')).status).toBe(201);
    expect(runs.resumeWith).toHaveBeenLastCalledWith('s1', {});
    expect((await post('/api/sessions/s1/resume', { stray: 'stop' })).status).toBe(201);
    expect(runs.resumeWith).toHaveBeenLastCalledWith('s1', { stray: 'stop' });
    expect((await post('/api/sessions/s1/resume', { stray: 'ignore' })).status).toBe(201);
    expect(runs.resumeWith).toHaveBeenLastCalledWith('s1', { stray: 'ignore' });
    expect((await post('/api/sessions/s1/resume', { stray: 'kill' })).status).toBe(400);
    const r = await post('/api/sessions/stray/resume');
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'still running', code: 'stray_process', pid: 4242 });
  });
  it('タブの追加と削除', async () => {
    const r = await app.request('/api/runs/r1/tabs', { method: 'POST', headers: H });
    expect(r.status).toBe(201);
    expect((await r.json()).tmuxName).toBe('hangar-r1-t1');
    const d = await app.request('/api/runs/r1/tabs/t1', { method: 'DELETE', headers: H });
    expect((await d.json()).closedAt).toBe(3);
    expect(runs.closeTab).toHaveBeenCalledWith('t1');
    // 別の run の URL から他人のタブを閉じさせない。閉じると接続先の tmux セッションが落ちる。
    expect((await app.request('/api/runs/r2/tabs/t1', { method: 'DELETE', headers: H })).status).toBe(404);
    expect((await app.request('/api/runs/r1/tabs/nope', { method: 'DELETE', headers: H })).status).toBe(404);
    expect(runs.closeTab).toHaveBeenCalledTimes(1);
  });
  it('指示へ跳ぶ、transcript を閉じる', async () => {
    const post = (p: string, body?: unknown) => app.request(p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const r = await post('/api/runs/r1/jump', { heads: ['一つめ', '二つめ'], index: 0, from: 'bottom' });
    expect(await r.json()).toEqual({ found: true });
    expect(runs.jumpToPrompt).toHaveBeenCalledWith('r1', ['一つめ', '二つめ'], 0, 'bottom');
    // 形の崩れた本文は RunManager に渡さない。長すぎる書き出し、範囲外の index、知らない向き。
    expect((await post('/api/runs/r1/jump', { heads: ['x'.repeat(17)], index: 0, from: 'top' })).status).toBe(400);
    expect((await post('/api/runs/r1/jump', { heads: ['a'], index: 1, from: 'top' })).status).toBe(400);
    expect((await post('/api/runs/r1/jump', { heads: ['a'], index: 0, from: 'side' })).status).toBe(400);
    expect((await post('/api/runs/r1/jump', { heads: Array(1001).fill('a'), index: 0, from: 'top' })).status).toBe(400);
    expect(runs.jumpToPrompt).toHaveBeenCalledTimes(1);
    expect((await post('/api/runs/dead/jump', { heads: ['a'], index: 0, from: 'top' })).status).toBe(409);
    expect(await (await post('/api/runs/r1/leave-transcript')).json()).toEqual({ left: true });
  });
  // Windows のタブやウィンドウの題名に、セッション名を渡す。渡さないと題名が psmux.exe のフルパスになる。
  it('ターミナルで開くとき、セッション名を題名として渡し、シェルタブには名前の後ろにタブの題名を添える', async () => {
    const post = (p: string, body?: unknown) => app.request(p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    const alpha = db.prepare('select id from sessions where provider_session_id = ?').get(SESSION_ALPHA) as { id: string };
    db.prepare('update sessions set custom_title = ? where id = ?').run('日本語の 作業', alpha.id);
    vi.mocked(runs.getRun).mockImplementation((id: string) => (id === 'r1' ? { ...run, sessionId: alpha.id } : null));
    await post('/api/runs/r1/open-terminal', {});
    expect(external.openTerminal).toHaveBeenLastCalledWith({ tmuxName: 'hangar-r1', title: '日本語の 作業' });
    await post('/api/runs/r1/open-terminal', { tabId: 't1' });
    expect(external.openTerminal).toHaveBeenLastCalledWith({ tmuxName: 'hangar-r1-t1', title: '日本語の 作業 (シェル 1)' });
  });
  it('ターミナルで開く、エディタで開く', async () => {
    const post = (p: string, body?: unknown) => app.request(p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect(await (await post('/api/runs/r1/open-terminal', { tabId: 't1' })).json()).toEqual({ app: 'terminal', fellBack: false });
    expect(external.openTerminal).toHaveBeenCalledWith({ tmuxName: 'hangar-r1-t1' });
    await post('/api/runs/r1/open-terminal', {});
    expect(external.openTerminal).toHaveBeenLastCalledWith({ tmuxName: 'hangar-r1' });
    expect((await post('/api/runs/r1/open-terminal', { tabId: 'nope' })).status).toBe(404);
    expect((await post('/api/runs/nope/open-terminal', {})).status).toBe(404);
    // 終了した run の Claude のタブは開かせない。素の名前で attach すると同じ run のシェルタブに落ちる。
    expect((await post('/api/runs/dead/open-terminal', {})).status).toBe(409);
    expect((await post('/api/runs/dead/open-terminal', { tabId: 'dead' })).status).toBe(409);
    // シェルタブは run が終わった後も開いてよい。
    expect((await post('/api/runs/dead/open-terminal', { tabId: 'dead-t1' })).status).toBe(200);
    expect(external.openTerminal).toHaveBeenLastCalledWith({ tmuxName: 'hangar-dead-t1' });
    const { body: sessions } = await json(await get('/api/sessions'));
    const alpha = sessions.find((s: { providerSessionId: string }) => s.providerSessionId === SESSION_ALPHA);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`)).status).toBe(204);
    expect(external.openEditor).toHaveBeenCalledWith({ target: path.join(ws, 'alpha'), sessionId: alpha.id });
    expect((await post('/api/sessions/nope/open-editor')).status).toBe(404);
    // ほかの PC で作った会話は、前の PC のパスではなく、この PC の場所を開く。
    upsertShared(db, 'project_roots', { id: 'pr-win', project_id: alpha.projectId, device_id: 'win', path: 'D:\\src\\alpha', resolved: 1 }, 'win');
    db.prepare('update sessions set cwd = ? where id = ?').run('D:\\src\\alpha', alpha.id);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`)).status).toBe(204);
    expect(external.openEditor).toHaveBeenLastCalledWith({ target: path.join(ws, 'alpha'), sessionId: alpha.id });
    db.prepare('update sessions set cwd = ? where id = ?').run(path.join(ws, 'alpha'), alpha.id);
    const { body: list } = await json(await get('/api/projects'));
    expect((await post(`/api/projects/${list[0].id}/open-editor`)).status).toBe(204);
    expect(await (await post(`/api/projects/${list[0].id}/open-terminal`)).json()).toEqual({ app: 'iterm', fellBack: true });
    // 終わった画面の右欄（変更したファイル）から、そのセッションが変えたファイルだけを開ける。
    const edited = '/Users/me/workspace/alpha/channels/a.md';
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: edited })).status).toBe(404);
    db.prepare('update event_index set file_path = ? where file_path = ?').run(`${ws}/alpha/a.md`, edited);
    fs.writeFileSync(`${ws}/alpha/a.md`, 'y');
    fs.writeFileSync(`${ws}/alpha/other.md`, 'z');
    (external.openEditor as ReturnType<typeof vi.fn>).mockClear();
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: `${ws}/alpha/a.md` })).status).toBe(204);
    expect(external.openEditor).toHaveBeenLastCalledWith({ target: `${ws}/alpha/a.md`, sessionId: alpha.id });
    // 行（差分から）と、今回だけのエディタ（見つからないときの面から）も渡す。
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: `${ws}/alpha/a.md`, line: 42, once: 'zed' })).status).toBe(204);
    expect(external.openEditor).toHaveBeenLastCalledWith({ target: `${ws}/alpha/a.md`, sessionId: alpha.id, line: 42, once: 'zed' });
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: `${ws}/alpha/a.md`, line: 0 })).status).toBe(400);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { once: 'emacs' })).status).toBe(400);
    // あるファイルでも、そのセッションが変えていなければ開かない。
    // 綴りを変えて枠の外へ出るパスも同じ。
    const other = await post(`/api/sessions/${alpha.id}/open-editor`, { file: `${ws}/alpha/other.md` });
    expect(other.status).toBe(404);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: `${ws}/alpha/x/../a.md` })).status).toBe(404);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: 'a.md' })).status).toBe(400);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: 3 })).status).toBe(400);
    // 別のセッションが編集したパスと、このセッションが読んだだけのパスは開かない。
    const indexRow = db.prepare("insert into event_index (session_id, seq, kind, byte_offset, byte_length, path_id, tool_name, file_path, file_path_ref) values (?, ?, 'tool_call', 0, 0, ?, ?, ?, '')");
    indexRow.run('another-session', 900_001, pathRefId(db, 'x'), 'Edit', `${ws}/alpha/other.md`);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: `${ws}/alpha/other.md` })).status).toBe(404);
    fs.writeFileSync(`${ws}/alpha/read.md`, 'r');
    indexRow.run(alpha.id, 900_002, pathRefId(db, 'x'), 'Read', `${ws}/alpha/read.md`);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: `${ws}/alpha/read.md` })).status).toBe(404);
    // 変えたファイルが、その後ディレクトリに替わっていたら開かない。
    fs.mkdirSync(`${ws}/alpha/became-dir`);
    indexRow.run(alpha.id, 900_003, pathRefId(db, 'x'), 'Write', `${ws}/alpha/became-dir`);
    expect((await post(`/api/sessions/${alpha.id}/open-editor`, { file: `${ws}/alpha/became-dir` })).status).toBe(404);
    expect(external.openEditor).toHaveBeenCalledTimes(2);
    (external.openEditor as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('code が無い'));
    const bad = await post(`/api/sessions/${alpha.id}/open-editor`);
    expect(bad.status).toBe(500);
    expect((await bad.json()).error).toBe('code が無い');
    // エディタが見つからないときは 409 で、画面が「見つかりません」の面を出せるよう、名前とほかの候補を返す。
    const missing = new EditorMissingError({ editor: 'cursor', name: 'Cursor', lastPath: null });
    missing.others = ['vscode'];
    (external.openEditor as ReturnType<typeof vi.fn>).mockRejectedValueOnce(missing);
    const m = await post(`/api/projects/${list[0].id}/open-editor`);
    expect(m.status).toBe(409);
    expect(await m.json()).toEqual({ code: 'editor_missing', error: 'Cursor が見つかりません', editor: 'cursor', name: 'Cursor', lastPath: null, others: ['vscode'] });
  });
  const post = (p: string, body?: unknown, method = 'POST') => app.request(p, { method, headers: { ...H, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
});

describe('同期の経路', () => {
  const post = (p: string, body?: unknown) => app.request(p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  it('この PC で再開は 409 でコピーとの大きさを返す', async () => {
    const id = (await json(await get('/api/sessions'))).body[0].id;
    expect((await json(await post(`/api/sessions/${id}/resume-here`))).body.sessionId).toBe('s1');
    t.sync.resumeHereResult = { error: 'local_smaller', localSize: 10, remoteSize: 99 };
    const r = await json(await post(`/api/sessions/${id}/resume-here`, { overwrite: false }));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'local_smaller', localSize: 10, remoteSize: 99 });
    expect(calls).toEqual([`resumeHere:${id}:false`, `resumeHere:${id}:false`]);
  });

  /** ほかの PC（dev-b）で、いま動いている run を足す。seenAt は、Worker が dev-b を最後に見た時刻（pull の応答の peers）。 */
  const remoteRun = (sessionId: string, o: { id?: string; seenAt?: number } = {}): string => {
    const id = o.id ?? 'r-remote';
    const seenAt = o.seenAt ?? Date.now();
    upsertShared(db, 'devices', { id: 'dev-b', name: 'pc-b', platform: 'darwin', last_seen_at: Date.now() }, 'dev-b');
    upsertShared(db, 'runs', { id, session_id: sessionId, device_id: 'dev-b', kind: 'start', tmux_name: `hangar-${id}`, pid: null, launch_params: '{}', started_at: Date.now() - 60_000, ended_at: null, end_reason: null, heartbeat_at: seenAt }, 'dev-b');
    recordPeers(db, { selfDeviceId: 'self', peers: [{ id: 'dev-b', lastSeenAt: seenAt }], workerNow: Date.now(), localNow: Date.now() });
    return id;
  };
  const sid = async (): Promise<string> => (await json(await get('/api/sessions'))).body[0].id;

  it('POST /sessions/:id/resume-here は生きたロックのとき 409 と code: locked で断り、再開を呼ばない', async () => {
    const id = await sid();
    remoteRun(id);
    const r = await json(await post(`/api/sessions/${id}/resume-here`));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'pc-b で実行中です。先に停止して引き継いでください。', code: 'locked' });
    expect(calls.filter((c) => c.startsWith('resumeHere'))).toEqual([]);
  });

  it('生きたロックでも、stale か、force の頼みか、応答のある頼みなら再開を通す', async () => {
    const id = await sid();
    remoteRun(id, { seenAt: Date.now() - 10 * 60_000 });
    expect((await post(`/api/sessions/${id}/resume-here`)).status).toBe(200);
    remoteRun(id);
    expect((await post(`/api/sessions/${id}/resume-here`)).status).toBe(409);
    const a = writeAsk(db, 'd', { sessionId: id, runId: 'r-remote', targetDevice: 'dev-b', mode: 'ask', now: Date.now() });
    expect((await post(`/api/sessions/${id}/resume-here`)).status).toBe(409);
    writeAnswer(db, 'dev-b', { askId: a.id, runId: 'r-remote', result: 'stopped', answeredAt: Date.now(), transcriptSha256: null, transcriptSize: null });
    expect((await post(`/api/sessions/${id}/resume-here`)).status).toBe(200);
  });

  it('頼みを運べないまま force で進めた会話は、行が無くても再開を通す', async () => {
    const id = await sid();
    remoteRun(id);
    t.canCarry.value = false;
    expect((await json(await post(`/api/sessions/${id}/takeover`, { force: true }))).body.stage).toBe('ready');
    expect((await post(`/api/sessions/${id}/resume-here`)).status).toBe(200);
  });

  it('頼みを運べないとき、応答の無い ask が前からあっても force の後は再開を通す', async () => {
    const id = await sid();
    remoteRun(id);
    writeAsk(db, 'd', { sessionId: id, runId: 'r-remote', targetDevice: 'dev-b', mode: 'ask', now: Date.now() });
    expect((await post(`/api/sessions/${id}/resume-here`)).status).toBe(409);
    t.canCarry.value = false;
    expect((await json(await post(`/api/sessions/${id}/takeover`, { force: true }))).body.stage).toBe('ready');
    expect((await post(`/api/sessions/${id}/resume-here`)).status).toBe(200);
  });

  it('POST /sessions/:id/takeover は TakeoverDto を返し、GET で同じものが読め、extend で待ち直し、DELETE で 404 に戻る', async () => {
    const id = await sid();
    remoteRun(id);
    const started = await json(await post(`/api/sessions/${id}/takeover`, {}));
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ sessionId: id, deviceName: 'pc-b', stage: 'asking' });
    expect(t.events).toContainEqual({ type: 'takeover.update', takeover: expect.objectContaining({ sessionId: id, stage: 'asking' }) });
    const got = await json(await get(`/api/sessions/${id}/takeover`));
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ sessionId: id, stage: expect.stringMatching(/asking|waiting/) });
    const ext = await json(await post(`/api/sessions/${id}/takeover/extend`));
    expect(ext.status).toBe(200);
    expect(ext.body.deadline).toBeGreaterThanOrEqual(started.body.deadline);
    const del = await app.request(`/api/sessions/${id}/takeover`, { method: 'DELETE', headers: H });
    expect(del.status).toBe(204);
    expect((await get(`/api/sessions/${id}/takeover`)).status).toBe(404);
    expect((await post(`/api/sessions/${id}/takeover/extend`)).status).toBe(404);
  });

  it('この PC で起動できない（tmux や psmux が無い）ときは、頼みを出さずに起動と同じ理由で断る', async () => {
    // 頼みを出すと接続先の claude は止まるのに、この PC で再開できない。だから頼む前に断る。
    const id = await sid();
    remoteRun(id);
    vi.mocked(runs.assertCanStart).mockImplementation(() => { throw new RunError(400, 'tmux のパスが設定されていません'); });
    const r = await json(await post(`/api/sessions/${id}/takeover`, {}));
    expect(r).toEqual({ status: 400, body: { error: 'tmux のパスが設定されていません' } });
    expect((await get(`/api/sessions/${id}/takeover`)).status).toBe(404);
    expect(t.events).not.toContainEqual(expect.objectContaining({ type: 'takeover.update' }));
  });

  it('takeover の前の確かめは、その会話で行う（会話のエージェントで claude か opencode かを見るため）', async () => {
    const id = await sid();
    remoteRun(id);
    await post(`/api/sessions/${id}/takeover`, {});
    expect(runs.assertCanStart).toHaveBeenCalledWith(id);
  });

  it('takeover は force を真偽で受け、無い会話は 404、本文の形が違えば 400', async () => {
    const id = await sid();
    remoteRun(id);
    expect((await json(await post(`/api/sessions/${id}/takeover`, { force: true }))).body.stage).toBe('ready');
    expect((await post('/api/sessions/nope/takeover', {})).status).toBe(404);
    expect((await get('/api/sessions/nope/takeover')).status).toBe(404);
    expect((await post(`/api/sessions/${id}/takeover`, { force: 'yes' })).status).toBe(400);
  });

  it('この PC で再開の確認に出すもの（前の PC とこの PC、読み替えた作業ディレクトリ）を返し、無い会話は 404', async () => {
    const id = (await json(await get('/api/sessions'))).body[0].id;
    const r = await json(await get(`/api/sessions/${id}/resume-here`));
    expect(r.status).toBe(200);
    // 試験の世界の会話の cwd はこの PC に無く、プロジェクトの場所も無いので、この PC のパスは null になる。
    expect(r.body).toMatchObject({ sessionId: id, from: { path: expect.any(String) }, to: { path: null } });
    expect((await get('/api/sessions/nope/resume-here')).status).toBe(404);
  });

  it('この PC で再開の確認に、ローカルのトランスクリプトを置き換えるかを添える（A → B → A）', async () => {
    const id = (await json(await get('/api/sessions'))).body[0].id;
    expect((await json(await get(`/api/sessions/${id}/resume-here`))).body.replace).toBeNull();
    app = createApp({ ...deps, resumeHereReplace: (sid) => (sid === id ? { kind: 'ahead', localSize: 10, remoteSize: 99 } : null) });
    expect((await json(await get(`/api/sessions/${id}/resume-here`))).body.replace).toEqual({ kind: 'ahead', localSize: 10, remoteSize: 99 });
  });

  it('この PC で再開の RunError は status と理由を返す', async () => {
    app = createApp({ ...deps, resumeHere: () => { throw new RunError(400, 'このセッションの本文がありません'); } });
    const r = await json(await post('/api/sessions/s1/resume-here', { overwrite: true }));
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'このセッションの本文がありません' });
  });

  it('起動と再開とフォークの前に pull を待つ', async () => {
    await post('/api/runs', { projectId: 'p1', name: 'n' });
    await post('/api/sessions/s1/resume');
    await post('/api/sessions/s1/fork');
    expect(calls.filter((c) => c === 'beforeLaunch')).toHaveLength(3);
  });
});
