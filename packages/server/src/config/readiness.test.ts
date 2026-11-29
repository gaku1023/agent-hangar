import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { writeFakeTool } from '../../test/fake-bin.ts';
import { isWindows } from '../../test/platform.ts';
import { VERIFIED_CLAUDE_VERSION } from '../provider/claude-code/compat/version.ts';
import { STATUSLINE_MARKER } from '../provider/claude-code/config/statusline.ts';
import type { NodeBuild, NodeCheck } from './node.ts';
import type { Settings } from './paths.ts';
import { checkToolPath, createReadiness, expandHome, hangarCommandPrefix, readMcpRegistration, recheckMuxPath, toolPathIssue, ToolVersions } from './readiness.ts';

// 実物の ~/.claude と ~/.claude.json には触らない。どれも一時ディレクトリに作る。
let tmp: string;
let db: Db;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ready-'));
  db = openDb(':memory:');
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** 版を 1 行だけ出す偽のコマンドを置く。 */
function fakeTool(name: string, line: string, mode = 0o755): string {
  return writeFakeTool(path.join(tmp, 'bin'), name, { sh: `echo '${line}'`, cmd: `echo ${line}` }, mode);
}

/** 要る Node を Node-API 10（22.14 以上、arm64）とし、どの候補にも found と答える確かめ。 */
const NEED = { napi: 10, min: '22.14', arch: 'arm64' };
const nodeCheckAnswering = (found: NodeBuild | null): NodeCheck => ({ need: () => NEED, probe: async () => found });
const v22 = { version: '22.14.0', napi: 10, arch: 'arm64' };

const baseSettings = (over: Partial<Settings> = {}): Settings => ({
  workspaceRoot: path.join(tmp, 'ws'), claudeDir: path.join(tmp, 'claude'), tmuxPath: null, terminalApp: 'terminal', editor: { id: 'vscode', path: null, fileCmd: '', dirCmd: '', terminal: 'none' },
  summaryHourlyCap: 20, nodePath: null, claudePath: null,
  ...over,
});

describe('expandHome', () => {
  it('先頭の ~ だけをホームに直す', () => {
    expect(expandHome('~/workspace', '/Users/me')).toBe(path.join('/Users/me', 'workspace'));
    expect(expandHome('~', '/Users/me')).toBe('/Users/me');
    expect(expandHome('/a/~/b', '/Users/me')).toBe('/a/~/b');
  });
});

describe('checkToolPath', () => {
  it('空は unset、無いは missing、ディレクトリは notFile、実行権が無ければ notExecutable', () => {
    expect(checkToolPath(null, tmp)).toEqual({ path: null, ok: false, problem: 'unset' });
    expect(checkToolPath(path.join(tmp, 'nope'), tmp)).toMatchObject({ ok: false, problem: 'missing' });
    expect(checkToolPath(tmp, tmp)).toMatchObject({ ok: false, problem: 'notFile' });
    // 実行権は macOS と Linux のもの。Windows は拡張子で見る（下の試験）。
    if (!isWindows) {
      const plain = fakeTool('plain', 'x', 0o644);
      expect(checkToolPath(plain, tmp)).toMatchObject({ ok: false, problem: 'notExecutable' });
    }
    const ok = fakeTool('tmux', 'tmux 3.4');
    expect(checkToolPath(ok, tmp)).toEqual({ path: ok, ok: true, problem: null });
  });
  it.runIf(isWindows)('Windows では、PATHEXT に無い拡張子のファイルを実行できないと見る', () => {
    const txt = path.join(tmp, 'notes.txt');
    fs.writeFileSync(txt, 'x');
    expect(checkToolPath(txt, tmp)).toMatchObject({ ok: false, problem: 'notExecutable' });
  });
  // 名前だけ（tmux など）は、起動のときと同じく PATH から探す。サーバの作業ディレクトリでは読まない。
  it('/ を含まない名前は PATH から探す', () => {
    const ok = fakeTool('tmux', 'tmux 3.4');
    const bin = path.dirname(ok);
    expect(checkToolPath('tmux', tmp, ['/no/such/dir', bin].join(path.delimiter))).toEqual({ path: ok, ok: true, problem: null });
    expect(checkToolPath(' tmux ', tmp, bin)).toEqual({ path: ok, ok: true, problem: null });
    expect(checkToolPath('no-such-tool', tmp, bin)).toEqual({ path: 'no-such-tool', ok: false, problem: 'missing' });
    // 実行権の無いものは PATH の先を探し続ける（シェルと同じ）。
    if (!isWindows) {
      fakeTool('plain', 'x', 0o644);
      expect(checkToolPath('plain', tmp, bin)).toEqual({ path: 'plain', ok: false, problem: 'missing' });
    }
    expect(checkToolPath('tmux', tmp, '')).toMatchObject({ ok: false, problem: 'missing' });
  });
  // ./x や bin/x のような相対パスは、サーバの作業ディレクトリで解釈すると、どこを指すかが分からない。
  it('相対パスは作業ディレクトリで解釈せず、見つからないとする', () => {
    expect(fs.existsSync('package.json')).toBe(true);
    expect(checkToolPath('./package.json', tmp, '')).toEqual({ path: './package.json', ok: false, problem: 'missing' });
  });
  it('~ で始まるパスはホームから読む', () => {
    const ok = fakeTool('claude', '2.3.1 (Claude Code)');
    // Windows の偽のツールは claude.cmd になる。拡張子まで書いたパスで指す。
    expect(checkToolPath(`~/bin/${path.basename(ok)}`, tmp)).toEqual({ path: ok, ok: true, problem: null });
  });
});

// 「再確認」の探し直し。psmux（tmux）を入れたあとに押すと、設定の空の tmuxPath を埋める。
describe('recheckMuxPath', () => {
  const found = () => '/found/psmux';
  it('設定が空なら探し、見つかったパスを返す。見つからなければ null', () => {
    expect(recheckMuxPath(null, found, tmp, '')).toBe('/found/psmux');
    expect(recheckMuxPath('', found, tmp, '')).toBe('/found/psmux');
    expect(recheckMuxPath(null, () => null, tmp, '')).toBeNull();
  });
  it('設定したファイルが無くなっていれば、見つかったものに差し替える', () => {
    expect(recheckMuxPath(path.join(tmp, 'gone', 'tmux'), found, tmp, '')).toBe('/found/psmux');
  });
  it('動いている設定は変えない。探しもしない', () => {
    const ok = fakeTool('tmux', 'tmux 3.4');
    let asked = 0;
    expect(recheckMuxPath(ok, () => { asked++; return '/found/psmux'; }, tmp, '')).toBeNull();
    expect(asked).toBe(0);
  });
  it('利用者が指したが実行できないファイルとディレクトリは変えない（設定の欄で直す）', () => {
    expect(recheckMuxPath(tmp, found, tmp, '')).toBeNull();
    if (!isWindows) expect(recheckMuxPath(fakeTool('plain', 'x', 0o644), found, tmp, '')).toBeNull();
  });
});

// 設定の保存と起動の前の確かめが同じ判定を使う。
describe('toolPathIssue', () => {
  it('使えれば null、使えなければ理由の鍵とパスか名前を返す', () => {
    const ok = fakeTool('tmux', 'tmux 3.4');
    expect(toolPathIssue(ok, tmp, '')).toBeNull();
    expect(toolPathIssue('tmux', tmp, path.dirname(ok))).toBeNull();
    expect(toolPathIssue(path.join(tmp, 'gone'), tmp, '')).toEqual({ key: 'settings.path.missing', path: path.join(tmp, 'gone') });
    expect(toolPathIssue(tmp, tmp, '')).toEqual({ key: 'settings.path.notFile', path: tmp });
    expect(toolPathIssue('no-such-tool', tmp, '')).toEqual({ key: 'settings.path.notOnPath', name: 'no-such-tool' });
    if (!isWindows) {
      const plain = fakeTool('plain', 'x', 0o644);
      expect(toolPathIssue(plain, tmp, '')).toEqual({ key: 'settings.path.notExecutable', path: plain });
    }
  });
});

describe('ToolVersions', () => {
  it('出力の最初の版らしい語を検出する', async () => {
    const v = new ToolVersions(3000);
    expect(await v.get(fakeTool('tmux', 'tmux 3.4'), ['-V'])).toBe('3.4');
    expect(await v.get(fakeTool('claude', '2.3.1 (Claude Code)'), ['--version'])).toBe('2.3.1');
    expect(await v.get(fakeTool('node', 'v22.9.0'), ['--version'])).toBe('v22.9.0');
    expect(await v.get(fakeTool('tmux-next', 'tmux next-3.5a'), ['-V'])).toBe('3.5a');
  });
  it('時間内に終わらなければ null を返して待ち続けない', async () => {
    const p = writeFakeTool(tmp, 'slow', { sh: 'sleep 5\necho 1.0', cmd: 'ping -n 6 127.0.0.1 > nul\r\necho 1.0' });
    const t0 = Date.now();
    expect(await new ToolVersions(200).get(p, ['--version'])).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('同じファイルは起動し直さず、覚えた版を返す', async () => {
    const log = path.join(tmp, 'count.log');
    const p = writeFakeTool(path.join(tmp, 'bin'), 'count', { sh: `echo x >> '${log}'\necho 1.0`, cmd: `echo x>> "${log}"\r\necho 1.0` });
    const v = new ToolVersions(3000);
    expect(await v.get(p, ['--version'])).toBe('1.0');
    expect(await v.get(p, ['--version'])).toBe('1.0');
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
  });
  // 版の覚えの鍵は、パスと更新時刻と大きさである。入れ替えたツールは、どちらかが変われば読み直す。
  it('大きさが変われば、更新時刻が同じでも読み直す', async () => {
    const p = fakeTool('grow', '1.0');
    const when = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(p, when, when);
    const v = new ToolVersions(3000);
    expect(await v.get(p, ['--version'])).toBe('1.0');
    writeFakeTool(path.join(tmp, 'bin'), 'grow', { sh: "echo '1.10'", cmd: 'echo 1.10' });
    fs.utimesSync(p, when, when);
    expect(await v.get(p, ['--version'])).toBe('1.10');
  });
  it('更新時刻が変われば、大きさが同じでも読み直す', async () => {
    const p = fakeTool('touch', '1.1');
    fs.utimesSync(p, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    const v = new ToolVersions(3000);
    expect(await v.get(p, ['--version'])).toBe('1.1');
    writeFakeTool(path.join(tmp, 'bin'), 'touch', { sh: "echo '1.2'", cmd: 'echo 1.2' });
    fs.utimesSync(p, new Date('2026-02-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'));
    expect(await v.get(p, ['--version'])).toBe('1.2');
  });
  // 読めなかった版を覚えると、一度の時間切れや起動の失敗で、そのファイルの版がずっと出なくなる。
  it('読めなかった版は覚えず、次に読み直す', async () => {
    const flag = path.join(tmp, 'ready');
    const p = writeFakeTool(tmp, 'late', { sh: `if [ -f '${flag}' ]; then echo 2.0; fi`, cmd: `if exist "${flag}" echo 2.0` });
    const v = new ToolVersions(3000);
    expect(await v.get(p, ['--version'])).toBeNull();
    fs.writeFileSync(flag, '');
    expect(await v.get(p, ['--version'])).toBe('2.0');
  });
});

describe('readMcpRegistration', () => {
  it('mcpServers に hangar があるときだけ真。無いファイルと壊れたファイルは偽で、書き換えない', () => {
    const file = path.join(tmp, '.claude.json');
    expect(readMcpRegistration(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { type: 'stdio' } } }));
    expect(readMcpRegistration(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { hangar: { type: 'http', url: 'http://127.0.0.1:4177/mcp' } } }));
    expect(readMcpRegistration(file)).toBe(true);
    fs.writeFileSync(file, '{ 壊れている');
    expect(readMcpRegistration(file)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ 壊れている');
  });
});

describe('hangarCommandPrefix', () => {
  it('外のターミナルのコマンドと同じ呼び方を、ほかのコマンドにも使う', () => {
    expect(hangarCommandPrefix('hangar shell install')).toBe('hangar');
    expect(hangarCommandPrefix('/Applications/Hangar.app/Contents/Resources/server/bin/hangar shell install')).toBe('/Applications/Hangar.app/Contents/Resources/server/bin/hangar');
    expect(hangarCommandPrefix('npm run hangar -- shell install')).toBe('npm run hangar --');
  });
});

describe('createReadiness', () => {
  it('plamo-translate が見つかるかを translate.installed で返す。Windows では見つかっても偽', async () => {
    const mk = (findPlamo: () => string | null, platform?: NodeJS.Platform) => createReadiness({ settings: () => baseSettings(), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', findPlamo, ...(platform ? { platform } : {}) })();
    expect((await mk(() => '/x/plamo-translate', 'darwin')).translate).toEqual({ installed: true });
    expect((await mk(() => null, 'darwin')).translate).toEqual({ installed: false });
    expect((await mk(() => '/x/plamo-translate', 'win32')).translate).toEqual({ installed: false });
  });
  it('ツール、ワークスペース、MCP、statusline、コマンドを 1 つにまとめて返す', async () => {
    const tmux = fakeTool('tmux', 'tmux 3.4');
    const claude = fakeTool('claude', '2.3.1 (Claude Code)');
    const node = fakeTool('node', 'v22.9.0');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(path.join(ws, 'alpha'), { recursive: true });
    const claudeDir = path.join(tmp, 'claude');
    fs.mkdirSync(claudeDir);
    const script = path.join(tmp, 'statusline.sh');
    fs.writeFileSync(script, `#!/bin/sh\n${STATUSLINE_MARKER}\n`);
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ statusLine: { command: script } }));
    const claudeJson = path.join(tmp, '.claude.json');
    fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { hangar: { type: 'http' } } }));
    // ワークスペースの直下から登録したプロジェクトを 1 つ、外のプロジェクトを 1 つ、クイックセッションを 1 つ置く。
    upsertShared(db, 'projects', { id: 'p1', name: 'alpha', status: 'active', is_scratch: 0 }, 'd');
    upsertShared(db, 'project_roots', { id: 'r1', project_id: 'p1', device_id: 'd', path: path.join(ws, 'alpha'), resolved: 1 }, 'd');
    upsertShared(db, 'projects', { id: 'p2', name: 'far', status: 'active', is_scratch: 0 }, 'd');
    upsertShared(db, 'project_roots', { id: 'r2', project_id: 'p2', device_id: 'd', path: '/elsewhere/far', resolved: 1 }, 'd');
    upsertShared(db, 'projects', { id: 'p3', name: 'scratch', status: 'active', is_scratch: 1 }, 'd');
    upsertShared(db, 'project_roots', { id: 'r3', project_id: 'p3', device_id: 'd', path: path.join(ws, 'scratch'), resolved: 1 }, 'd');
    const settings = baseSettings({ tmuxPath: tmux, claudePath: claude, nodePath: node, workspaceRoot: ws, claudeDir });
    const git = fakeTool('git', 'git version 2.51.0');
    const editor = async () => ({ id: 'cursor' as const, state: 'app' as const, path: '/Applications/Cursor.app' });
    const read = createReadiness({ settings: () => settings, claudeDir, claudeJson, homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', timeoutMs: 3000, nodeCheck: nodeCheckAnswering(v22), findGit: () => git, editor });
    const r = await read();
    expect(r.tools.tmux).toEqual({ path: tmux, ok: true, problem: null, version: '3.4' });
    expect(r.tools.claude).toEqual({ path: claude, ok: true, problem: null, version: '2.3.1' });
    expect(r.tools.git).toEqual({ path: git, ok: true, problem: null, version: '2.51.0' });
    expect(r.editor).toEqual({ id: 'cursor', name: 'Cursor', state: 'app', path: '/Applications/Cursor.app' });
    expect(r.tools.node).toEqual({ path: node, ok: true, problem: null, version: 'v22.9.0', auto: false });
    expect(r.workspace).toEqual({ path: ws, exists: true, projectCount: 1 });
    expect(r.mcp).toEqual({ registered: true, file: claudeJson });
    expect(r.statusline).toEqual({ command: script, scriptPath: script, installed: true });
    expect(r.commands).toEqual({ mcp: 'hangar mcp install', statusline: 'hangar statusline install', shell: 'hangar shell install', join: 'hangar cloud join <URL>' });
  });
  // psmux 3.4.0 未満はホイールが ↑ に化ける（issue #245）。動かせるので ok のまま、古いことだけを添える。
  describe('psmux の版', () => {
    const readMux = async (line: string, platform: NodeJS.Platform) =>
      (await createReadiness({ settings: () => baseSettings({ tmuxPath: fakeTool('tmux', line) }), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', platform })()).tools.tmux;
    it('Windows で 3.4.0 未満なら outdated を添える（ok は変えない）', async () => {
      expect(await readMux('tmux 3.3.8', 'win32')).toMatchObject({ ok: true, version: '3.3.8', outdated: { min: '3.4.0' } });
    });
    it('3.4.0 以上、読めない版、macOS の tmux には添えない', async () => {
      expect((await readMux('tmux 3.4.0', 'win32')).outdated).toBeUndefined();
      expect((await readMux('tmux next-3.5a', 'win32')).outdated).toBeUndefined();
      expect((await readMux('tmux 3.3a', 'darwin')).outdated).toBeUndefined();
      expect((await readMux('tmux 3.3', 'darwin')).outdated).toBeUndefined();
    });
  });
  it('git が見つからなければ unset、エディタの口が無ければエディタの行を持たない', async () => {
    const read = createReadiness({ settings: () => baseSettings(), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', findGit: () => null });
    const r = await read();
    expect(r.tools.git).toEqual({ path: null, ok: false, problem: 'unset', version: null });
    expect(r.editor).toBeUndefined();
  });
  it('MCP、ステータスライン、参加のコマンドは、外のターミナルのコマンドと同じ呼び方（入れた版の CLI）にそろえる', async () => {
    const shell = "& 'C:\\Users\\Taro Yamada\\AppData\\Local\\Hangar\\server\\bin\\hangar.cmd' shell install";
    const read = createReadiness({ settings: () => baseSettings(), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => shell });
    const r = await read();
    expect(r.commands).toEqual({
      mcp: "& 'C:\\Users\\Taro Yamada\\AppData\\Local\\Hangar\\server\\bin\\hangar.cmd' mcp install",
      statusline: "& 'C:\\Users\\Taro Yamada\\AppData\\Local\\Hangar\\server\\bin\\hangar.cmd' statusline install",
      shell,
      join: "& 'C:\\Users\\Taro Yamada\\AppData\\Local\\Hangar\\server\\bin\\hangar.cmd' cloud join <URL>",
    });
  });
  // Rust 側は manifest.json と同じメジャー版とアーキの Node だけを使う。設定の画面も同じ条件で見て、使われない Node に ✓ を付けない。
  describe('Node の設定', () => {
    const readNode = async (nodePath: string, found: NodeBuild | null) =>
      (await createReadiness({ settings: () => baseSettings({ nodePath }), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', nodeCheck: nodeCheckAnswering(found) })()).tools.node;
    it('Node-API が足りないか、アーキが違う Node は ✗ にし、見つけたものと要るものを添える', async () => {
      const node = fakeTool('node', 'v20.18.0');
      const old = { version: '20.18.0', napi: 9, arch: 'arm64' };
      expect(await readNode(node, old)).toEqual({ path: node, ok: false, problem: 'wrongNode', version: 'v20.18.0', auto: false, found: old, need: NEED });
      expect(await readNode(node, { version: '22.14.0', napi: 10, arch: 'x64' })).toMatchObject({ ok: false, problem: 'wrongNode', found: { arch: 'x64' } });
    });
    // Windows で Node 24.0 から 24.15 は黙って落ちる（nodejs/node#63620）。✓ にせず、見つけた版と要るものを添える。
    it('Windows では Node 24.15 を ✗ にし、24.16 は ✓ にする', async () => {
      const node = fakeTool('node', 'v24.15.0');
      const bad = { version: '24.15.0', napi: 10, arch: 'arm64' };
      const on = (found: NodeBuild): NodeCheck => ({ need: () => NEED, probe: async () => found, platform: 'win32' });
      const read = async (found: NodeBuild) =>
        (await createReadiness({ settings: () => baseSettings({ nodePath: node }), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', nodeCheck: on(found) })()).tools.node;
      expect(await read(bad)).toEqual({ path: node, ok: false, problem: 'wrongNode', version: 'v24.15.0', auto: false, found: bad, need: NEED });
      expect(await read({ ...bad, version: '24.16.0' })).toMatchObject({ ok: true, problem: null });
    });
    it('新しい版の Node は ✓ にする（上限は付けない）', async () => {
      const node = fakeTool('node', 'v24.21.0');
      expect(await readNode(node, { version: '24.21.0', napi: 10, arch: 'arm64' })).toMatchObject({ ok: true, problem: null });
    });
    it('Node として答えないファイルは ✗ にする', async () => {
      const node = fakeTool('node', 'v22.9.0');
      expect(await readNode(node, null)).toMatchObject({ path: node, ok: false, problem: 'notNode', auto: false });
    });
    it('名前だけや相対のパスは、Rust 側が使えないので ✗ にする（PATH からは探さない）', async () => {
      expect(await readNode('node', v22)).toEqual({ path: 'node', ok: false, problem: 'notAbsolute', version: null, auto: false });
      expect(await readNode('./node', v22)).toMatchObject({ ok: false, problem: 'notAbsolute' });
    });
    it('~ で始まる値は、展開すれば実在しても ✗ にする（Rust 側は ~ を展開しない）', async () => {
      const node = fakeTool('node', 'v22.9.0');
      const home = `~/${path.relative(tmp, node).split(path.sep).join('/')}`;
      expect(fs.existsSync(expandHome(home, tmp))).toBe(true);
      expect(await readNode(home, v22)).toEqual({ path: home, ok: false, problem: 'notAbsolute', version: null, auto: false });
    });
  });
  it('設定が書き替わったら、次の呼び出しで新しい設定を読む（結果を持ちっぱなしにしない）', async () => {
    let settings = baseSettings();
    const read = createReadiness({ settings: () => settings, claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install' });
    expect((await read()).tools.claude).toMatchObject({ ok: false, problem: 'unset' });
    const claude = fakeTool('claude', '2.3.1 (Claude Code)');
    settings = baseSettings({ claudePath: claude });
    expect((await read()).tools.claude).toMatchObject({ path: claude, ok: true, version: '2.3.1' });
    settings = baseSettings({ claudePath: null });
    expect((await read()).tools.claude).toMatchObject({ ok: false, problem: 'unset' });
  });
  // 始める前の確認の「プロジェクト」の行（2026-10-13）。候補は、プロジェクトが 1 件も無いときだけ数える（数えるのにファイルを見て回るため）。
  it('この PC の解決済みのプロジェクトを数え、0 件のときだけ会話したフォルダの候補を数える', async () => {
    let asked = 0;
    const read = createReadiness({ settings: () => baseSettings({ workspaceRoot: '' }), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', candidateCount: () => { asked++; return 9; } });
    const r = await read();
    expect(r.projects).toEqual({ resolved: 0, candidates: 9 });
    expect(r.workspace).toEqual({ path: '', exists: false, projectCount: 0 });
    upsertShared(db, 'projects', { id: 'p1', name: 'x', status: 'active', is_scratch: 0 }, 'd');
    upsertShared(db, 'project_roots', { id: 'r1', project_id: 'p1', device_id: 'd', path: path.join(tmp, 'x'), resolved: 1 }, 'd');
    expect((await read()).projects).toEqual({ resolved: 1, candidates: 0 });
    expect(asked).toBe(1);
  });
  it('Node の設定が空なら、サーバを動かしている Node を見せる', async () => {
    const read = createReadiness({ settings: () => baseSettings(), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', serverNode: { path: '/opt/node/bin/node', version: 'v22.1.0' } });
    const r = await read();
    expect(r.tools.node).toEqual({ path: '/opt/node/bin/node', ok: true, problem: null, version: 'v22.1.0', auto: true });
    expect(r.workspace).toEqual({ path: path.join(tmp, 'ws'), exists: false, projectCount: 0 });
    expect(r.mcp.registered).toBe(false);
    expect(r.statusline).toEqual({ command: null, scriptPath: null, installed: false });
  });
  it('Claude Code との互換の要約に、確かめた版、この PC の claude の版、ずれの件数を載せる', async () => {
    const claude = fakeTool('claude', '2.1.300 (Claude Code)');
    const read = createReadiness({ settings: () => baseSettings({ claudePath: claude }), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install', compatDriftCount: () => 3 });
    expect((await read()).compat).toEqual({ verifiedVersion: VERIFIED_CLAUDE_VERSION, localVersion: '2.1.300', driftCount: 3 });
    const none = createReadiness({ settings: () => baseSettings(), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install' });
    expect((await none()).compat).toEqual({ verifiedVersion: VERIFIED_CLAUDE_VERSION, localVersion: null, driftCount: 0 });
  });
  it('この PC の版を返す口を渡せば、設定の claude ではなくその版を互換の要約に載せ、件数は版を読んでから数える', async () => {
    // 設定の claudePath が空でも、サーバは環境変数や PATH から claude を引く。/api/compat と同じ引き方にそろえる。
    let drifts = 2;
    const read = createReadiness({
      settings: () => baseSettings(), claudeDir: path.join(tmp, 'claude'), claudeJson: path.join(tmp, '.claude.json'), homeDir: tmp, db, deviceId: 'd', shellCommand: () => 'hangar shell install',
      // 版が変われば記録が空になる。件数はその後に数える。
      compatLocalVersion: async () => { drifts = 0; return '2.1.301'; },
      compatDriftCount: () => drifts,
    });
    const r = await read();
    expect(r.tools.claude.version).toBeNull();
    expect(r.compat).toEqual({ verifiedVersion: VERIFIED_CLAUDE_VERSION, localVersion: '2.1.301', driftCount: 0 });
  });
});
