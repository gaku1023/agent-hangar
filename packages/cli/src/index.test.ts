import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BASELINE_DB_VERSION, dbVersionOf, seedDbAt } from '../../server/test/oldDb.ts';
import { posixIt } from '../../server/test/platform.ts';
import { probeHealth } from './probe.ts';

/** 実物の hangar を子プロセスで動かす。実物の ~/.claude と ~/.agent-hangar には触らせない。 */
const CLI = fileURLToPath(new URL('../bin/hangar.mjs', import.meta.url));

let home: string;
let claudeDir: string;
let fakeBin: string;
let marker: string;
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-cli-'));
  home = path.join(dir, 'home');
  claudeDir = path.join(dir, 'claude');
  fakeBin = path.join(dir, 'bin');
  marker = path.join(dir, 'opened.txt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  // ブラウザは開かせない。呼ばれたことだけを控えに残す。
  // macOS は osascript、Linux は xdg-open でブラウザを開く（url.ts）。
  for (const name of ['osascript', 'open', 'xdg-open']) {
    fs.writeFileSync(path.join(fakeBin, name), `#!/bin/sh\necho "called ${name}" >> "$HANGAR_TEST_MARKER"\ncat >> "$HANGAR_TEST_MARKER" 2>/dev/null\nexit "\${HANGAR_TEST_OPEN_EXIT:-0}"\n`, { mode: 0o755 });
  }
});

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  fs.rmSync(path.dirname(home), { recursive: true, force: true });
});

/** hangar を 1 回走らせる。標準出力と標準エラーはまとめて見る。 */
function runCli(args: string[], timeoutMs = 60_000, extraEnv: Record<string, string> = {}, input?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        HOME: path.dirname(home),
        HANGAR_HOME: home,
        HANGAR_CLAUDE_DIR: claudeDir,
        HANGAR_TEST_MARKER: marker,
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        ...extraEnv,
      },
    });
    // 標準入力で渡すもの（参加コードなど）があれば書いて閉じる。
    if (input !== undefined) child.stdin.end(input);
    let out = '';
    child.stdout.on('data', (b: Buffer) => { out += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { out += b.toString(); });
    const timer = setTimeout(() => { if (child.pid) process.kill(child.pid, 'SIGKILL'); reject(new Error(`時間切れ: ${args.join(' ')}\n${out}`)); }, timeoutMs);
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out }); });
  });
}

/** 使い捨ての受け口。自分で起動したものだけを閉じる。 */
async function listenHealth(): Promise<number> {
  const server = createServer((req, res) => { res.writeHead(req.url === '/health' ? 200 : 404, { 'content-type': 'application/json' }).end('{"ok":true}'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => { server.close(() => r()); }));
  return (server.address() as AddressInfo).port;
}

/** 誰も待ち受けていないポートを 1 つ取る。 */
async function deadPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  await new Promise((r) => server.close(r));
  return port;
}

const readToken = (): string => fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
const opened = (): string => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');

/** ブラウザを起動する子は切り離されているので、控えが書かれるのは親が終わった後になりうる。 */
async function waitOpened(timeoutMs = 3000): Promise<string> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const got = opened();
    if (got !== '' || Date.now() > until) return got;
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('hangar setup', () => {
  it('サブコマンドを足しても setup 自身の動作は変わらない', async () => {
    const r = await runCli(['setup', '--skip-statusline', '--skip-shell']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('データディレクトリ:');
    expect(r.out).toContain('MCP サーバーは hangar mcp install で登録できます。');
    const h = await runCli(['setup', '--help']);
    expect(h.out).toContain('--skip-statusline');
    expect(h.out).toContain('--skip-shell');
    expect(h.out).toContain('--workspace');
    // setup cloud がぶら下がっている。
    expect(h.out).toContain('cloud');
  // CLI を 2 回起動する。Windows の全体の試験の中では 3 秒あまりかかり（実測）、既定の 5 秒に時々達する。
  }, 20_000);
});

describe('hangar cloud', () => {
  it('未参加の端末では、status は未設定と言い、teardown は断る', async () => {
    const s = await runCli(['cloud', 'status']);
    expect(s.code).toBe(0);
    expect(s.out).toContain('未設定');

    const t = await runCli(['cloud', 'teardown']);
    expect(t.code).not.toBe(0);
    expect(t.out).toContain('クラウド同期は未設定です');
  });

  it('旧い hangar join は「参加トークンは廃止されました」と言って 1 で終わる', async () => {
    for (const args of [['join'], ['join', 'eyJ1cmwiOiJodHRwczovL2gifQ', '--yes', '--json']]) {
      const r = await runCli(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.out).toContain('参加トークンは廃止されました');
      expect(r.out).toContain('hangar cloud join');
    }
    expect(fs.existsSync(path.join(home, 'cloud.json'))).toBe(false);
  }, 20_000);

  it('join-request は参加コードを標準入力から読み、形の違うコードを Worker に送らずに断る', async () => {
    // 接続先は誰も待ち受けていないポートである。送れば unreachable などになり、invalid-code にはならない。
    const port = await deadPort();
    const r = await runCli(['cloud', 'join-request', `http://127.0.0.1:${port}`, '--json'], 60_000, {}, 'K7QM-2XF0\n');
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out.trim().split('\n').at(-1)!)).toMatchObject({ ok: false, code: 'invalid-code' });
    expect(fs.existsSync(path.join(home, 'cloud-pending.json'))).toBe(false);
  });

  it('join-poll は下書きが無ければ none を 1 行の JSON で返す', async () => {
    const r = await runCli(['cloud', 'join-poll', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out.trim().split('\n').at(-1)!)).toEqual({ ok: true, poll: { status: 'none' } });
  });
});

// セットアップのすゝめ（2026-10-15）。
// Claude Code が Bash から叩く。
// サーバは起動せず、止まっていれば exit 2。
describe('hangar project と hangar workspace', () => {
  it('サーバが止まっていれば exit 2。--json は標準出力に server_down を 1 行、人向けは起動の案内', async () => {
    const port = String(await deadPort());
    const j = await runCli(['project', 'candidates', '--port', port, '--json']);
    expect(j.code).toBe(2);
    expect(j.out.trim()).toBe('{"error":"server_down","hint":"hangar start"}');
    const h = await runCli(['project', 'add', '/nowhere', '--dry-run', '--port', port]);
    expect(h.code).toBe(2);
    expect(h.out).toContain('hangar start');
  }, 20_000);

  it('動いているサーバの API を鍵付きで呼び、引数と --dry-run を本文に載せる', async () => {
    const seen: { method: string; url: string; auth: string | undefined; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (b: Buffer) => { body += b.toString(); });
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
        const reply = req.url === '/api/workspace/candidates'
          ? { candidates: [], suggestedRoot: null, unassignedTotal: 0, workspaceRoot: null }
          : { dryRun: true, workspaceRoot: '/w', previous: '', unchanged: false, register: [] };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => { server.close(() => r()); }));
    const port = String((server.address() as AddressInfo).port);
    const c = await runCli(['project', 'candidates', '--port', port, '--json']);
    expect(c.code).toBe(0);
    expect(JSON.parse(c.out)).toEqual({ candidates: [], suggestedRoot: null, unassignedTotal: 0, workspaceRoot: null });
    const w = await runCli(['workspace', 'set', path.join(path.dirname(home), 'w'), '--dry-run', '--port', port]);
    expect(w.code).toBe(0);
    expect(w.out).toContain('--dry-run のため、何も書き込んでいません。');
    expect(seen.map((s) => [s.method, s.url, s.auth])).toEqual([['GET', '/api/workspace/candidates', `Bearer ${readToken()}`], ['PATCH', '/api/settings', `Bearer ${readToken()}`]]);
    expect(JSON.parse(seen[1]!.body)).toEqual({ workspaceRoot: path.join(path.dirname(home), 'w'), dryRun: true });
  }, 20_000);
});

describe('hangar url', () => {
  it('トークン付きの URL を印字するだけで、ブラウザは開かない', async () => {
    const port = await listenHealth();
    const r = await runCli(['url', '--port', String(port)]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(`http://127.0.0.1:${port}/?t=${readToken()}`);
    expect(await waitOpened(400)).toBe('');
  });

  it('サーバが居なくても印字する。URL を見直すための道だからである', async () => {
    const port = await deadPort();
    const r = await runCli(['url', '--port', String(port)]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`?t=${readToken()}`);
  });
});

describe('hangar open', () => {
  it('サーバが居なければ、開かずに起動を促して 0 以外で終わる', async () => {
    const port = await deadPort();
    const r = await runCli(['open', '--port', String(port)]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('サーバーが起動していません');
    expect(r.out).toContain('hangar start');
    // 開かない。鍵も出さない。
    expect(await waitOpened(400)).toBe('');
    expect(r.out).not.toContain('?t=');
  });

  // 偽の開くツールは sh なので、Windows では飛ばす。Windows の開き方は url.test.ts が偽の spawn で確かめる。
  posixIt('サーバが居れば、トークン付きの URL で開くが、鍵は端末に出さない', async () => {
    const port = await listenHealth();
    const r = await runCli(['open', '--port', String(port)]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('ブラウザで開きました');
    // 端末の表示と履歴に鍵を残さない。鍵はブラウザへだけ渡る。
    expect(r.out).not.toContain('?t=');
    expect(r.out).not.toContain(readToken());
    const got = await waitOpened();
    expect(got).toContain('called ');
  });

  posixIt('ブラウザを開けなかったときは、鍵の無い URL と鍵の出し方を案内し、鍵は出さない', async () => {
    const port = await listenHealth();
    const r = await runCli(['open', '--port', String(port)], 60_000, { HANGAR_TEST_OPEN_EXIT: '1' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('開けませんでした');
    expect(r.out).toContain(`http://127.0.0.1:${port}/`);
    expect(r.out).toContain('hangar url');
    expect(r.out).not.toContain('?t=');
    expect(r.out).not.toContain(readToken());
  });
});

describe('hangar start', () => {
  it('使われているポートでは、生のスタックではなく日本語の 1 行を出す', async () => {
    const port = await listenHealth();
    const r = await runCli(['start', '--port', String(port), '--no-open']);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`ポート ${port} はすでに使われています`);
    expect(r.out).not.toContain('EADDRINUSE');
    expect(r.out).not.toContain('node:net');
    expect(r.out).not.toMatch(/^\s+at /m);
    // 子を起動する前に断るので、鍵のファイルはまだ作られていないことがある。トークン付きの URL が出ないことを見る。
    expect(r.out).not.toContain('?t=');
  }, 90_000);

  // 子を SIGTERM で止める。Windows の信号の扱いは移植の区切りで作る。
  posixIt('子のサーバを起動し、起動が済んでからトークン付きの URL を出し、SIGTERM で子も終了する', async () => {
    const port = await deadPort();
    const root = path.dirname(home);
    const ws = path.join(root, 'ws');
    const tmuxDir = path.join(root, 'tmux');
    fs.mkdirSync(ws);
    fs.mkdirSync(tmuxDir);
    fs.mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ workspaceRoot: ws, claudeDir }));
    // hangar の中から試験を走らせたときに、外のサーバ向けの値を子へ持ち込まない。
    const { HANGAR_PARENT_PID: _pid, HANGAR_UI_DIST: _ui, HANGAR_PORT: _port, ...base } = process.env;
    const child = spawn(process.execPath, [CLI, 'start', '--port', String(port), '--no-open'], {
      env: {
        ...base,
        HOME: root,
        HANGAR_HOME: home,
        HANGAR_CLAUDE_DIR: claudeDir,
        HANGAR_TEST_MARKER: marker,
        // 存在する場所を渡す。無い場所だと tmux は黙って本物のサーバへつなぐ。
        TMUX_TMPDIR: tmuxDir,
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      },
    });
    let out = '';
    child.stdout.on('data', (b: Buffer) => { out += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { out += b.toString(); });
    const closed = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    try {
      const until = Date.now() + 60_000;
      while (!out.includes('?t=') && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      expect(out).toContain(`この URL から開いてください: http://127.0.0.1:${port}/?t=${readToken()}`);
      // URL を出した時点で、サーバは起動を済ませている。
      const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { ok: boolean; ready: boolean };
      expect(health).toMatchObject({ ok: true, ready: true });
      expect(await waitOpened(400)).toBe('');
    } finally {
      child.kill('SIGTERM');
    }
    expect(await closed).toBe(0);
    // 子のサーバも降りていて、ポートを掴んだまま残らない。
    expect(await probeHealth(port, 500)).toBe(false);
  }, 90_000);

  // 子プロセスには仮の次の版を渡せないので、ここでは「DB を開けずに起動を止める」流れを、起点より古い版の DB で確かめる。
  // 子のサーバが理由を出して終了コード 1 で終わり、CLI がそれを自分の終了コードにするところまでを、プロセス越しに見る。
  // 控えが取れないときは、子のサーバの入口の本体を直に呼ぶ試験（packages/server/src/entry.test.ts）が、出す理由と終了コード 1 を見ている。
  // そこから先（子が 1 で終わった後の CLI の振る舞い）は、理由が何であっても同じ道で、この試験が通る。
  it('起点より古い版の DB のときは、子のサーバの理由を出して止まり、DB に触らない', async () => {
    const port = await deadPort();
    const root = path.dirname(home);
    const ws = path.join(root, 'ws');
    const tmuxDir = path.join(root, 'tmux');
    fs.mkdirSync(ws);
    fs.mkdirSync(tmuxDir);
    fs.mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ workspaceRoot: ws, claudeDir }));
    // 起点の 1 つ前の版までの DB を置く。
    const file = path.join(home, 'hangar.db');
    seedDbAt(file, BASELINE_DB_VERSION - 1);
    const before = fs.readFileSync(file);
    // hangar の中から試験を走らせたときに、外のサーバ向けの値を子へ持ち込まない。
    const { HANGAR_PARENT_PID: _pid, HANGAR_UI_DIST: _ui, HANGAR_PORT: _port, ...base } = process.env;
    const r = await new Promise<{ code: number; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, 'start', '--port', String(port), '--no-open'], {
        env: {
          ...base,
          HOME: root,
          HANGAR_HOME: home,
          HANGAR_CLAUDE_DIR: claudeDir,
          HANGAR_TEST_MARKER: marker,
          // 存在する場所を渡す。無い場所だと tmux は黙って本物のサーバへつなぐ。
          TMUX_TMPDIR: tmuxDir,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      });
      let out = '';
      // 止め方を SIGTERM にするのは、CLI が子のサーバへ渡して両方を終了するため（SIGKILL では子が取り残される）。
      // 守りが外れて URL まで出たら、待たずに止めて、下の断言で落とす。
      const collect = (b: Buffer): void => {
        out += b.toString();
        if (out.includes('?t=')) child.kill('SIGTERM');
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`時間切れ\n${out}`)); }, 60_000);
      child.on('error', reject);
      child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out }); });
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`バージョン ${BASELINE_DB_VERSION - 1} です。このアプリが開けるのはバージョン ${BASELINE_DB_VERSION} 以降です`);
    expect(r.out).toContain('マイグレーションも適用せずに停止しました');
    expect(r.out).toContain('起動の途中で終了しました');
    expect(r.out).not.toContain('?t=');
    expect(dbVersionOf(file)).toBe(BASELINE_DB_VERSION - 1);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(home, 'backups'))).toBe(false);
    expect(await probeHealth(port, 500)).toBe(false);
  }, 90_000);
});

describe('連携の書き込みの --dry-run --json（Rust 側の承認ダイアログが読む）', () => {
  it('mcp、shell、statusline の見立てを 1 行の JSON で出し、何も書かない', async () => {
    const claudeJson = path.join(path.dirname(home), '.claude.json');
    fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { hangar: { type: 'http', url: 'http://127.0.0.1:4177/mcp' } } }));
    const before = fs.readFileSync(claudeJson, 'utf8');
    for (const [args, target] of [[['mcp', 'uninstall'], 'mcp-uninstall'], [['shell', 'uninstall'], 'shell-uninstall'], [['statusline', 'uninstall'], 'statusline-uninstall'], [['statusline', 'install'], 'statusline-install']] as const) {
      const r = await runCli([...args, '--dry-run', '--json'], 60_000, { CLAUDE_CONFIG_DIR: '' });
      expect(r.code, r.out).toBe(0);
      const j = JSON.parse(r.out.trim().split('\n').at(-1)!) as { ok: boolean; plan: { target: string; state: string } };
      expect(j.ok).toBe(true);
      expect(j.plan.target).toBe(target);
    }
    expect(fs.readFileSync(claudeJson, 'utf8')).toBe(before);
  }, 120_000);

  it('--json の書き込みは --yes が無ければ断る', async () => {
    const r = await runCli(['statusline', 'uninstall', '--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out.trim())).toMatchObject({ ok: false, code: 'confirm-required' });
  });
});
