import { getSessionNote, setSessionName } from '../sessions/notes.ts';
import { moveSession } from '../sessions/move.ts';
import { assignSessions } from '../projects/registry.ts';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountStore } from '../config/accounts.ts';
import { authMiddleware } from '../http/auth.ts';
import { runTmuxId, type RunDto, type TabDto } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { errorText } from '../i18n/message.ts';
import { ensureSession } from '../indexer/write.ts';
import { mangleCwd } from '../provider/claude-code/transcript/discover.ts';
import { readArgs, writeFakeClaude } from '../../test/fake-claude.ts';
import { writeFakeTool } from '../../test/fake-bin.ts';
import { TMUX, removeDirsWhenIdle, removeTestSocket, testSocketPath, waitFor } from '../../test/tmux.ts';
import { tmuxPaneOps, type PaneOps } from '../tmux/pane.ts';
import { argvFilePath } from '../launch/secretEnv.ts';
import { MuxServers } from '../tmux/servers.ts';
import { Tmux } from '../tmux/tmux.ts';
import { RUN_DROPPED_ENV } from '../launch/env.ts';
import { MAX_RUN_LOGS } from '../launch/wrapper.ts';
import { createMcpApp } from '../mcp/app.ts';
import type { Drift } from '../provider/claude-code/compat/types.ts';
import type { LiveSession } from '../provider/claude-code/types.ts';
import { agentsOf } from '../agent/agents.ts';
import { claudeDriverFor } from '../boot/agents.ts';
import { claudeTranscriptSource } from '../provider/claude-code/transcript/source.ts';
import { liveSourceOf } from '../../test/fake-live.ts';
import { RunAccounts } from './accounts.ts';
import { FolderTrustLive } from './folderTrust.ts';
import { RUN_STIR_MS, RunManager } from './manager.ts';
import { FakeTimers } from '../../test/fake-timers.ts';
import { realProcOps, type ProcOps } from '../provider/claude-code/process/procs.ts';
import { issueMcpSecret, mcpSecretFor } from './secrets.ts';
import { interruptedGroup, noteLastLive } from './interrupted.ts';
import { cancelAsk, writeAsk } from '../sync/takeoverRows.ts';
import { expectMode } from '../../test/platform.ts';
import { ensureScratchProject } from '../projects/scratch.ts';
import { PEER_STALE_MS, PEERS_FRESH_MS, recordPeers } from '../sync/peers.ts';

let db: Db;
let home: string;
let cwd: string;
let fake: { bin: string; argsFile: string; envFile: string };
let tmux: Tmux | null;
let claudeDir: string;
const socketPath = testSocketPath();

beforeEach(() => {
  db = openDb(':memory:');
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rm-home-'));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rm-cwd-'));
  claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rm-claude-'));
  fs.mkdirSync(path.join(claudeDir, 'projects'));
  fake = writeFakeClaude(home);
  upsertShared(db, 'projects', { id: 'p1', name: 'alpha', status: 'active', is_scratch: 0 }, 'd');
  upsertShared(db, 'project_roots', { id: 'pr1', project_id: 'p1', device_id: 'd', path: cwd, resolved: 1 }, 'd');
  upsertShared(db, 'projects', { id: 'p2', name: 'lost', status: 'active', is_scratch: 0 }, 'd');
  upsertShared(db, 'project_roots', { id: 'pr2', project_id: 'p2', device_id: 'd', path: '/nonexistent', resolved: 0 }, 'd');
  tmux = TMUX ? new Tmux({ tmuxPath: TMUX, socketPath }) : null;
});
afterAll(() => removeTestSocket(socketPath));
afterEach(async () => {
  tmux?.killServer();
  // kill-server はペインのプロセスの終わりを待たない。起動の途中の包みがログを作るのと、消すのがぶつからないよう、書き手が居なくなってから消す。
  await removeDirsWhenIdle([home, cwd, claudeDir]);
});

/** バックグラウンドのサービスの一覧は既定で空にする。実物の口のままだと、偽の claude を一覧のために起動してしまう。 */
const noJobs: ProcOps = { ...realProcOps, listJobs: () => [] };
type Deps = ConstructorParameters<typeof RunManager>[0];
/**
 * 試験は tmux とアカウントの一覧をそのまま渡す。RunManager が受け取る口（PaneOps、RunAccounts）へは、ここで包む。
 * panes を渡したときは、tmux を使わずにその口をそのまま使う。
 * live は Claude の登録のコピー、isLive は外で動いているかの答えで、実行中の一覧（LiveHub）と Claude の driver の状態の面へは、ここで包む。
 * どちらも渡さなければ、一覧を読まない構成として組む。
 */
const make = (over: Partial<Omit<Deps, 'accounts' | 'live' | 'agents' | 'claude'>> & { tmux?: Tmux | null; accounts?: AccountStore; live?: () => LiveSession[]; isLive?: (providerSessionId: string) => boolean } = {}) => {
  const { tmux: t = tmux, accounts, live, isLive, ...rest } = over;
  const claude = claudeDriverFor({ home, token: 'tok', language: () => 'ja', claudeBin: () => deps.claudeBin, live: liveSourceOf(live), transcript: claudeTranscriptSource({ claudeDir: home }), procs: () => deps.procs ?? noJobs });
  const deps: Deps = {
    db, deviceId: 'd', home, panes: t ? tmuxPaneOps(t) : null, claudeBin: fake.bin, claudeDir, port: 4177, token: 'tok', shell: 'sh', procs: noJobs, language: () => 'ja',
    accounts: accounts ? new RunAccounts({ db, claudeDir, store: accounts }) : undefined,
    live: live || isLive ? { current: () => live?.() ?? [], isLive: (id) => !!isLive?.(id) } : undefined,
    agents: agentsOf([claude]), claude,
    ...rest,
  };
  return new RunManager(deps);
};
/** そのセッションを最後に動かしたアカウント。 */
const accountFor = (accounts: AccountStore, sessionId: string) => new RunAccounts({ db, claudeDir, store: accounts }).accountFor(sessionId);

/** 偽の claude が記録した引数を待って読む。最後の要素は HANGAR_RUN_ID の値である。 */
const launchedArgs = async (runId: string) => {
  await waitFor(() => fs.existsSync(fake.argsFile) && readArgs(fake.argsFile).at(-1) === runId);
  return readArgs(fake.argsFile);
};

describe('RunManager.assertCanStart（起動する前の確かめだけ）', async () => {
  // 引き継ぎは他の PC の claude を停止してから再開するので、頼む前にこの PC で起動できるかだけを確かめる。
  it('tmux の口が無い、指したものが無い、claude が無いときは起動と同じ理由で断る', async () => {
    expect(() => make({ tmux: null }).assertCanStart()).toThrow(expect.objectContaining({ status: 400, message: 'tmux が見つかりません。設定の「tmux のパス」にパスを入力してください' }));
    const gone = path.join(home, 'gone-tmux');
    expect(() => make({ tmux: new Tmux({ tmuxPath: gone }), muxPath: () => gone }).assertCanStart()).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => make({ tmux: null, panes: {} as never, claudeBin: null }).assertCanStart()).toThrow(expect.objectContaining({ status: 400 }));
  });
  it('起動できるなら何もしない（run も会話も作らない）', async () => {
    expect(() => make({ tmux: null, panes: {} as never }).assertCanStart()).not.toThrow();
    expect(db.prepare('select count(*) c from runs').get()).toEqual({ c: 0 });
  });
});

describe('RunManager.start の入力検査（tmux 不要）', async () => {
  it('projectId 無し、無いプロジェクト、未解決のプロジェクトを拒む', async () => {
    const rm = make({ tmux: null });
    // 文は画面のトーストに出るので、内部のキー名ではなく画面の語で書く。
    await expect(rm.start({})).rejects.toThrow('プロジェクトを選択してください');
    await expect(rm.start({ projectId: 'nope' })).rejects.toThrow(expect.objectContaining({ status: 404 }));
    await expect(rm.start({ projectId: 'p2' })).rejects.toThrow(expect.objectContaining({ status: 400, message: 'プロジェクトのディレクトリがこの PC で見つかりません' }));
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow('tmux が見つかりません。設定の「tmux のパス」にパスを入力してください');
    expect(db.prepare('select count(*) c from sessions').get()).toEqual({ c: 0 });
    expect(db.prepare('select count(*) c from runs').get()).toEqual({ c: 0 });
  });
  it('作業の場所（cwd）がプロジェクトの場所の外か、相対パスなら、行を作る前に 400 で断る', async () => {
    const rm = make({ tmux: null });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rm-outside-'));
    try {
      for (const bad of [outside, 'sub', path.join(cwd, '..', path.basename(outside))]) {
        await expect(rm.start({ projectId: 'p1', cwd: bad })).rejects.toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('作業ディレクトリはプロジェクトのディレクトリ配下にしてください') }));
      }
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
    expect(db.prepare('select count(*) c from sessions').get()).toEqual({ c: 0 });
    expect(db.prepare('select count(*) c from runs').get()).toEqual({ c: 0 });
  });
  it('失敗は鍵と引数で投げるので、境目は英語でも出せる', async () => {
    const rm = make({ tmux: null });
    const caught = async (p: Promise<unknown> | (() => unknown)): Promise<unknown> => { try { await (typeof p === 'function' ? p() : p); } catch (e) { return e; } throw new Error('投げなかった'); };
    expect(errorText('en', await caught(rm.start({})))).toBe('Select a project');
    expect(errorText('en', await caught(rm.start({ projectId: 'p2' })))).toBe('The project directory was not found on this computer');
    // 文の中の設定の欄の名前も、同じ言語になる。
    expect(errorText('en', await caught(rm.start({ projectId: 'p1' })))).toBe('tmux was not found. Enter the "tmux path" in Settings');
    expect(errorText('ja', await caught(rm.start({ projectId: 'p1' })))).toBe('tmux が見つかりません。設定の「tmux のパス」にパスを入力してください');
    expect(errorText('en', await caught(() => rm.kill('nope')))).toBe('The Claude that was started was not found');
  });
  it('claude の場所が分からなければ、tmux を起動する前に断る', async () => {
    // .app を Finder から起動すると PATH は /usr/bin:/bin:/usr/sbin:/sbin だけになり、
    // 裸の `claude` は引けない。それを tmux に渡すと、ペインの中で 127 で落ちるだけで
    // 応答は成功になり、利用者はターミナルを開くまで理由が分からない。
    // tmux はある前提にする。実物の tmux を使わない OS でも、claude の検査まで進ませる。
    const rm = make({ claudeBin: null, tmux: fakeTmux({ status: 0 }) });
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow('claude が見つかりません。設定の「claude のパス」にパスを入力してください');
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow(expect.objectContaining({ status: 400 }));
    await expect(rm.start({ scratch: true })).rejects.toThrow(/claude/);
    // 断ったのだから、行も使い捨てのディレクトリも残ってはならない。
    expect(db.prepare('select count(*) c from sessions').get()).toEqual({ c: 0 });
    expect(db.prepare('select count(*) c from runs').get()).toEqual({ c: 0 });
    expect(db.prepare('select count(*) c from projects where is_scratch = 1').get()).toEqual({ c: 0 });
    expect(fs.existsSync(path.join(home, 'scratch'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'quick-sessions'))).toBe(false);
  });
  it('Settings で claudePath が変わったら、次の run は新しい場所を使う', async () => {
    const rm = make({ claudeBin: null });
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow(/claude/);
    rm.setClaudeBin(fake.bin);
    await rm.start({ projectId: 'p1' }).catch((e: unknown) => expect((e as Error).message).not.toMatch(/claude/));
  });
  it('tmux が無ければ scratch は擬似プロジェクトも使い捨てディレクトリも作らない', async () => {
    // 検査はすべて行を作る前に済ませる。tmux の無い端末で何度失敗しても、
    // 擬似プロジェクトの行と空のディレクトリが溜まってはならない。
    const rm = make({ tmux: null });
    for (let i = 0; i < 3; i++) await expect(rm.start({ scratch: true })).rejects.toThrow(/tmux/);
    expect(db.prepare('select count(*) c from projects where is_scratch = 1').get()).toEqual({ c: 0 });
    expect(db.prepare('select count(*) c from project_roots').get()).toEqual({ c: 2 });
    expect(fs.existsSync(path.join(home, 'scratch'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'quick-sessions'))).toBe(false);
    expect(db.prepare('select count(*) c from sessions').get()).toEqual({ c: 0 });
    expect(db.prepare('select count(*) c from runs').get()).toEqual({ c: 0 });
  });

  it('tmux new-session が失敗したら run 行は exited で閉じ、400 を投げる', async () => {
    // 事前検査は通るが、tmux のバイナリが無い。行を作った後に失敗する唯一の経路である。
    const rm = make({ tmux: new Tmux({ tmuxPath: path.join(home, 'gone-tmux') }) });
    const ended: string[] = [];
    rm.on({ runEnded: (r) => ended.push(r.endReason ?? '') });
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('tmux の起動に失敗しました') }));
    // 行は消さずに閉じる。起動を試みた事実は残す。
    const rows = db.prepare('select id, ended_at, end_reason from runs').all() as { id: string; ended_at: number | null; end_reason: string | null }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.end_reason).toBe('exited');
    expect(rows[0]!.ended_at).not.toBeNull();
    expect(ended).toEqual(['exited']);
    expect(rm.listAlive()).toEqual({ runs: [], tabs: [] });
    // 本文の生まれなかったセッション行は、後始末で消える。
    expect((db.prepare('select deleted_at from sessions').get() as { deleted_at: number | null }).deleted_at).not.toBeNull();
  });

  // npm で入れた古い Claude Code は claude.cmd になる。.cmd はシェル越しでしか起動できず、改行や引用符を含む引数を安全に渡せない。
  it('Windows で claude が .cmd なら、起動する前に断ってネイティブ版を案内する', async () => {
    const rm = make({ claudeBin: 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd', tmux: fakeTmux({ status: 0 }), platform: 'win32' });
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow(expect.objectContaining({ status: 400, message: expect.stringMatching(/claude\.exe/) }));
    expect(rm.listAlive()).toEqual({ runs: [], tabs: [] });
    // ほかの OS では .cmd という名前でも断らない。
    await make({ claudeBin: '/x/claude.cmd', tmux: fakeTmux({ status: 0 }), platform: 'darwin' }).start({ projectId: 'p1' }).catch((e: unknown) => expect((e as Error).message).not.toMatch(/claude\.exe/));
  });

  it('tmux の失敗を返すときはトークンを伏せ、1 行に切り詰める', async () => {
    // 外部コマンドの stderr には何が混じるか分からないので、そのまま応答に載せない。
    const noisy = path.join(home, 'noisy-tmux.sh');
    fs.writeFileSync(noisy, '#!/bin/sh\necho "new-session failed: Authorization: Bearer SECRET-TOKEN-123" >&2\necho "2 行目" >&2\nexit 1\n', { mode: 0o755 });
    const rm = make({ tmux: new Tmux({ tmuxPath: noisy }), token: 'SECRET-TOKEN-123' });
    let message = '';
    try { await rm.start({ projectId: 'p1' }); } catch (e) { message = (e as Error).message; }
    expect(message).toContain('tmux の起動に失敗しました');
    expect(message).not.toContain('SECRET-TOKEN-123');
    expect(message).not.toContain('\n');
    expect(message).not.toContain('2 行目');
  });
});

describe.skipIf(!TMUX)('RunManager.start（tmux 上）', () => {
  it('続けて起動した 2 つの run は、tmux の名前が重ならず、どちらも動く', async () => {
    // 名前が run の id の先頭 8 桁だけだったときは、約 65 秒の期間の中の 2 つ目が duplicate session で落ちていた。
    const rm = make();
    const a = await rm.start({ projectId: 'p1', name: 'a' });
    const b = await rm.start({ projectId: 'p1', name: 'b' });
    expect(a.run.tmuxName).not.toBe(b.run.tmuxName);
    expect(tmux!.hasSession(a.run.tmuxName)).toBe(true);
    expect(tmux!.hasSession(b.run.tmuxName)).toBe(true);
  });

  it('sessions 行と runs 行を作り、ラッパー経由で起動し、status off にする', async () => {
    const rm = make();
    const started: unknown[] = [];
    rm.on({ runStarted: (r) => started.push(r) });
    // 注入する未完の TODO には、利用者がまだ受け入れていない Claude の提案を入れない。
    upsertShared(db, 'todos', { id: 'todo-open', project_id: 'p1', text: '確定の TODO', done: 0, position: 1 }, 'd');
    upsertShared(db, 'todos', { id: 'todo-suggested', project_id: 'p1', text: '提案の TODO', done: 0, position: 2, suggested_at: 1 }, 'd');
    const r = await rm.start({ projectId: 'p1', name: 'first', prompt: 'やって', model: 'opus' });
    expect(r.run).toMatchObject({ kind: 'start', sessionId: r.sessionId, deviceId: 'd', endedAt: null, endReason: null, pid: null });
    expect(r.run.tmuxName).toBe(`hangar-${runTmuxId(r.run.id)}`);
    expect(r.tabs).toEqual([{ id: r.run.id, runId: r.run.id, sessionId: r.sessionId, kind: 'agent', title: 'Claude', tmuxName: r.run.tmuxName, createdAt: r.run.startedAt, closedAt: null }]);
    expect(started).toHaveLength(1);
    expect(tmux!.hasSession(r.run.tmuxName)).toBe(true);
    expect(tmux!.run('show-options', '-t', `=${r.run.tmuxName}:`, 'status').stdout.trim()).toBe('status off');

    const args = await launchedArgs(r.run.id);
    expect(args[0]).toBe('--mcp-config');
    // 渡すのは JSON ではなくファイルのパスである。中身にトークンが入るので argv には載せない。
    expect(args[1]).toBe(path.join(home, 'mcp', `${r.sessionId}.json`));
    const cfg = JSON.parse(fs.readFileSync(args[1]!, 'utf8')) as { mcpServers: { hangar: { url: string; headers: { Authorization: string } } } };
    expect(cfg.mcpServers.hangar.url).toBe(`http://127.0.0.1:4177/mcp/s/${r.sessionId}`);
    // 渡すのは本体のトークンではなく、この run 専用の秘密である。
    expect(cfg.mcpServers.hangar.headers.Authorization).toBe(`Bearer ${mcpSecretFor(db, r.sessionId)}`);
    expect(cfg.mcpServers.hangar.headers.Authorization).not.toContain('tok');
    // AskUserQuestion の問いの文を本文より先に受け取るため、hook の設定を --settings で渡す（provider/claude-code/launch/hookSettings.ts）。
    expect(args.slice(2, 4)).toEqual(['--settings', path.join(home, 'mcp', `${r.sessionId}.settings.json`)]);
    const hooks = JSON.parse(fs.readFileSync(args[3]!, 'utf8')) as { hooks: { PreToolUse: { hooks: { command: string; args: string[] }[] }[] } };
    const hook = hooks.hooks.PreToolUse[0]!.hooks[0]!;
    expect(hook.command).toBe(process.execPath);
    expect(hook.args).toEqual([path.join(home, 'bin', 'hangar-hook.mjs'), args[1]]);
    expect(fs.existsSync(hook.args[0]!)).toBe(true);
    expect(args.at(-2)).toBe('やって');
    expect(args).toContain('--model');
    const uuid = args[args.indexOf('--session-id') + 1]!;
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);

    const s = db.prepare('select * from sessions where id = ?').get(r.sessionId) as Record<string, unknown>;
    expect(s).toMatchObject({ provider_session_id: uuid, project_id: 'p1', cwd });
    // 起動のときの名前は session_notes に入る。sessions の行には載らない。
    expect(getSessionNote(db, r.sessionId)).toEqual({ name: 'first' });
    expect(typeof s.started_at).toBe('number');
    const sys = args[args.indexOf('--append-system-prompt') + 1]!;
    expect(sys).toContain('プロジェクト：alpha（' + cwd + '）');
    expect(sys).toContain('- [todo-open] 確定の TODO');
    expect(sys).not.toContain('提案の TODO');
    expect(fs.existsSync(path.join(home, 'bin', 'hangar-run.sh'))).toBe(true);
    expect(rm.listAlive().runs.map((x) => x.id)).toEqual([r.run.id]);
    expect(rm.getRun(r.run.id)?.tmuxName).toBe(r.run.tmuxName);
    expect(rm.getTab(r.run.id)?.kind).toBe('agent');
  });

  // tmux のクライアントからサーバへ送る 1 通は約 16KB まで。最初の指示と注入の文を引数に入れると「command too long」で起動できなかった（#817）。
  it('長い最初の指示でも起動でき、引数はファイルで包みに渡して、tmux の引数には載せない', async () => {
    const opened: string[][] = [];
    const base = tmuxPaneOps(tmux!);
    const rm = make({ panes: { ...base, open: (o) => { opened.push(o.command); base.open(o); } } });
    const prompt = `長い指示\n${'あいうえお「引用」\'単\' $HOME\n'.repeat(1500)}終わり`;
    const r = await rm.start({ projectId: 'p1', prompt });
    const args = await launchedArgs(r.run.id);
    expect(args.at(-2)).toBe(prompt);
    expect(opened[0]!.join(' ')).not.toContain('長い指示');
    expect(opened[0]!.join(' ')).toContain(`HANGAR_ARGV_FILE=${argvFilePath(home, r.run.id)}`);
    expect(fs.existsSync(argvFilePath(home, r.run.id))).toBe(false);
  });

  it('短い起動では、今までどおり引数を tmux のコマンドに並べる', async () => {
    const opened: string[][] = [];
    const base = tmuxPaneOps(tmux!);
    // 指示の注入は、区切りの問いの段だけで 8KB に近い。短い起動の確かめには、段を全部切る。
    const rm = make({ injection: () => ({ askStatusAtEnd: false, liveHints: false, notifyUser: false }), panes: { ...base, open: (o) => { opened.push(o.command); base.open(o); } } });
    await rm.start({ projectId: 'p1', prompt: 'やって' });
    expect(opened[0]!.join(' ')).not.toContain('HANGAR_ARGV_FILE');
    expect(opened[0]!.at(-1)).toBe('やって');
  });

  it('人のいない起動元（予定）なら、別の会話からの起動は人の起動と同じに、、区切りの問いの代わりに問いで止まらない段を指示に入れる。知らない値は人の起動として読む', async () => {
    const rm = make();
    const sysOf = async (params: Parameters<typeof rm.start>[0]) => {
      const r = await rm.start(params);
      const args = await launchedArgs(r.run.id);
      return args[args.indexOf('--append-system-prompt') + 1]!;
    };
    const human = await sysOf({ projectId: 'p1' });
    expect(human).toContain('このセッションをどうしますか');
    expect(human).not.toContain('から起動されました');
    const scheduled = await sysOf({ projectId: 'p1', launchedBy: 'schedule' });
    expect(scheduled).toContain('このセッションは予定や出来事による自動の実行から起動されました。');
    expect(scheduled).toContain('最初の依頼は予定が送ったものです。');
    expect(scheduled).toContain('このセッションをどうしますか');
    const spawned = await sysOf({ projectId: 'p1', launchedBy: 'session' });
    expect(spawned).not.toContain('から起動されました');
    expect(spawned).toContain('このセッションをどうしますか');
    const odd = await sysOf({ projectId: 'p1', launchedBy: 'robot' as never });
    expect(odd).toContain('このセッションをどうしますか');
  });

  it('選んだ権限モードは run の DTO に載り、選ばなかった起動には載らない（列は足さず、launch_params から読む）', async () => {
    const rm = make();
    const chosen = await rm.start({ projectId: 'p1', permissionMode: 'acceptEdits' });
    const plain = await rm.start({ projectId: 'p1' });
    expect(chosen.run.permissionMode).toBe('acceptEdits');
    expect(rm.getRun(chosen.run.id)?.permissionMode).toBe('acceptEdits');
    expect(rm.listAlive().runs.find((x) => x.id === chosen.run.id)?.permissionMode).toBe('acceptEdits');
    expect(plain.run).not.toHaveProperty('permissionMode');
  });

  it('run を起動すると、外の端末からつなぐための設定を tmux サーバに入れる', async () => {
    const r = await make().start({ projectId: 'p1' });
    expect(tmux!.hasSession(r.run.tmuxName)).toBe(true);
    expect(tmux!.run('show-options', '-s', '-v', 'extended-keys').stdout.trim()).not.toBe('off');
    expect(tmux!.run('list-keys', '-T', 'root', 'S-Enter').stdout).toContain('hangar-');
  });

  it('run の claude には UTF-8 のロケールを渡す。tmux サーバの環境には LANG が無く、claude が日本語を写すとクリップボードが空になる', async () => {
    fake = writeFakeClaude(home, { recordEnv: ['LC_CTYPE'] });
    const r = await make().start({ projectId: 'p1' });
    await launchedArgs(r.run.id);
    await waitFor(() => fs.existsSync(fake.envFile));
    expect(fs.readFileSync(fake.envFile, 'utf8')).toContain('LC_CTYPE=UTF-8\n');
  });

  it('ターミナルのシェルが文字のロケールを決めていれば、そちらを渡す', async () => {
    fake = writeFakeClaude(home, { recordEnv: ['LC_CTYPE'] });
    const r = make().startFromTerminal({ cwd, args: [], env: { LC_CTYPE: 'ja_JP.UTF-8' } });
    await launchedArgs(r.run.id);
    await waitFor(() => fs.existsSync(fake.envFile));
    expect(fs.readFileSync(fake.envFile, 'utf8')).toContain('LC_CTYPE=ja_JP.UTF-8\n');
  });

  it('シェルタブは、名前と先に起動するコマンドを受ける（ターミナルの中のエディタ）', async () => {
    const r = await make().start({ projectId: 'p1' });
    const tab = make().openTab(r.run.id, { then: ['true'], title: 'a.ts' });
    expect(tab.title).toBe('a.ts');
    expect(tmux!.hasSession(tab.tmuxName)).toBe(true);
  });

  it('シェルタブにも UTF-8 のロケールを渡す', async () => {
    const r = await make().start({ projectId: 'p1' });
    const tab = make().openTab(r.run.id);
    expect(tmux!.run('show-environment', '-t', `=${tab.tmuxName}`, 'LC_CTYPE').stdout.trim()).toBe('LC_CTYPE=UTF-8');
  });

  it('cwd にプロジェクトの場所の下のフォルダを渡すと、セッションはそのプロジェクトに入り、Claude Code はそのフォルダで起きる', async () => {
    const sub = path.join(cwd, 'packages', 'ui');
    fs.mkdirSync(sub, { recursive: true });
    const r = await make().start({ projectId: 'p1', cwd: sub + path.sep });
    expect(db.prepare('select cwd, project_id from sessions where id = ?').get(r.sessionId)).toEqual({ cwd: sub, project_id: 'p1' });
    expect(tmux!.run('display-message', '-p', '-t', `=${r.run.tmuxName}:`, '#{pane_current_path}').stdout.trim()).toBe(fs.realpathSync(sub));
    const args = await launchedArgs(r.run.id);
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('プロジェクト：alpha（' + sub + '）');
  });
  it('cwd がプロジェクトの場所そのものなら、渡さないときと同じ', async () => {
    const r = await make().start({ projectId: 'p1', cwd });
    expect(db.prepare('select cwd, project_id from sessions where id = ?').get(r.sessionId)).toEqual({ cwd, project_id: 'p1' });
  });
  it('scratch は新しいディレクトリを作り、クイックセッションのプロジェクトに属するセッションを起動する', async () => {
    const rm = make();
    // projectId が一緒に来ても scratch を優先する。
    const r = await rm.start({ scratch: true, projectId: 'p1', name: 'scratchy' });
    const s = { ...(db.prepare('select cwd, project_id from sessions where id = ?').get(r.sessionId) as { cwd: string; project_id: string }), name: getSessionNote(db, r.sessionId)?.name };
    expect(s.cwd.startsWith(path.join(home, 'quick-sessions') + path.sep)).toBe(true);
    expect(fs.existsSync(path.join(home, 'scratch'))).toBe(false);
    expect(fs.statSync(s.cwd).isDirectory()).toBe(true);
    expect(s.name).toBe('scratchy');
    expect(db.prepare('select is_scratch, name from projects where id = ?').get(s.project_id)).toEqual({ is_scratch: 1, name: 'クイックセッション' });
    const args = await launchedArgs(r.run.id);
    // DB の名前（クイックセッション）ではなく、画面と同じ「クイックセッション」で伝える。
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('プロジェクト：クイックセッション（' + s.cwd + '）');
    expect(tmux!.hasSession(r.run.tmuxName)).toBe(true);
  });

  describe('添付のある初期プロンプトは、ディレクトリを --settings の additionalDirectories で渡す', () => {
    const addDirsOf = (args: string[]) => args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]!] : []));
    // --add-dir で渡すと、Claude Code（2.1.332）は起動のたびにディレクトリを信頼するかを尋ねて止まる。settings の additionalDirectories なら尋ねない。
    const settingsDirsOf = (args: string[]) => {
      const json = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8')) as { permissions?: { additionalDirectories?: string[] } };
      return json.permissions?.additionalDirectories ?? [];
    };
    const attach = () => path.join(home, 'drops', '1000-0-a.png');

    it('プロンプトにディレクトリの直下のパスの行があれば、ディレクトリを settings に 1 つ書き、--add-dir には足さない', async () => {
      const r = await make().start({ projectId: 'p1', prompt: `見て\n\n${attach()}` });
      const args = await launchedArgs(r.run.id);
      expect(settingsDirsOf(args)).toEqual([path.join(home, 'drops')]);
      expect(addDirsOf(args)).toEqual([]);
      expect(args.at(-2)).toBe(`見て\n\n${attach()}`);
    });
    it('利用者の addDirs は --add-dir のまま渡し、ディレクトリは settings に書く', async () => {
      const r = await make().start({ projectId: 'p1', prompt: `見て\n\n'${attach()}'`, addDirs: [cwd] });
      const args = await launchedArgs(r.run.id);
      expect(addDirsOf(args)).toEqual([cwd]);
      expect(settingsDirsOf(args)).toEqual([path.join(home, 'drops')]);
    });
    it('利用者がディレクトリを addDirs で渡していれば、settings には重ねない', async () => {
      const r = await make().start({ projectId: 'p1', prompt: attach(), addDirs: [path.join(home, 'drops')] });
      const args = await launchedArgs(r.run.id);
      expect(addDirsOf(args)).toEqual([path.join(home, 'drops')]);
      expect(settingsDirsOf(args)).toEqual([]);
    });
    it('添付の無いプロンプトには足さない', async () => {
      const r = await make().start({ projectId: 'p1', prompt: `${attach()} を見て`, addDirs: [cwd] });
      const args = await launchedArgs(r.run.id);
      expect(addDirsOf(args)).toEqual([cwd]);
      expect(settingsDirsOf(args)).toEqual([]);
    });
    it('プロンプトが無ければどちらにも足さない', async () => {
      const r = await make().start({ projectId: 'p1' });
      const args = await launchedArgs(r.run.id);
      expect(addDirsOf(args)).toEqual([]);
      expect(settingsDirsOf(args)).toEqual([]);
    });
    it('run に残る起動の指定は、送られたままで、足したディレクトリを含まない', async () => {
      const params = { projectId: 'p1', prompt: attach(), addDirs: [cwd] };
      const r = await make().start(params);
      const row = db.prepare('select launch_params from runs where id = ?').get(r.run.id) as { launch_params: string };
      expect(JSON.parse(row.launch_params)).toEqual(params);
      expect(JSON.stringify(r)).not.toContain(path.join(home, 'drops'));
    });
  });

  it('ディレクトリが無ければ 400 で、run の行は残らない', async () => {
    fs.rmSync(cwd, { recursive: true, force: true });
    const rm = make();
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow(expect.objectContaining({ status: 400 }));
    expect(rm.listAlive().runs).toEqual([]);
    expect(db.prepare('select count(*) c from sessions').get()).toEqual({ c: 0 });
    fs.mkdirSync(cwd);
  });
});

describe('RunManager の回復と結びつけ（tmux 不要）', () => {
  it('recoverAtStartup は tmux の無い run を lost で閉じる', () => {
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: 'd', kind: 'start', tmux_name: 'hangar-nope', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    const rm = make({ tmux: null });
    const ended: string[] = [];
    rm.on({ runEnded: (r) => ended.push(r.endReason ?? '') });
    expect(rm.recoverAtStartup().map((r) => r.id)).toEqual(['r1']);
    expect(ended).toEqual(['lost']);
    expect(rm.getRun('r1')).toMatchObject({ endReason: 'lost' });
    expect(rm.recoverAtStartup()).toEqual([]);
  });

  it('noteLastLive は、この PC の run の状態が変わったときだけ共有の行に載せる（waiting はすぐ、busy は保留の後）', () => {
    vi.useFakeTimers();
    try {
      upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
      upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: 'd', kind: 'resume', tmux_name: 'hangar-x', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
      const rm = make({ tmux: null, liveShareHoldMs: 100 });
      const entry = (status: 'busy' | 'waiting' | 'idle', over: Record<string, unknown> = {}) => [{ sessionId: 'u1', status, name: null, nameSource: null, cwd, pid: 1, ...over }];
      const col = () => db.prepare('select live_status s, live_reason r from runs where id = ?').get('r1');
      rm.noteLastLive(entry('busy'));
      expect(col()).toEqual({ s: null, r: null });
      vi.advanceTimersByTime(100);
      expect(col()).toEqual({ s: 'busy', r: null });
      rm.noteLastLive(entry('waiting', { waitingFor: 'permission', permission: { tool: 'Bash', input: 'ls' } }));
      expect(col()).toEqual({ s: 'waiting', r: 'permission' });
      const n = () => (db.prepare("select count(*) c from changes where table_name = 'runs'").get() as { c: number }).c;
      const before = n();
      rm.noteLastLive(entry('waiting', { waitingFor: 'permission', permission: { tool: 'Bash', input: 'ls' } }));
      expect(n()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tick は tmux が無ければ何も閉じない。観測できないことと動いていないことは違う', () => {
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: 'd', kind: 'start', tmux_name: 'hangar-nope', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    upsertShared(db, 'run_tabs', { id: 't1', run_id: 'r1', tmux_name: 'hangar-nope-t1', title: 'シェル 1', created_at: 1, closed_at: null }, 'd');
    const rm = make({ tmux: null });
    const ended: string[] = [];
    rm.on({ runEnded: (r) => ended.push(r.id) });
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
    expect(ended).toEqual([]);
    expect(rm.getRun('r1')?.endedAt).toBeNull();
    expect(rm.getTab('t1')?.closedAt).toBeNull();
    // 起動時の回復は別である。サーバが落ちている間の tmux は本当に失われている。
    expect(rm.recoverAtStartup().map((r) => r.id)).toEqual(['r1']);
    expect(rm.getTab('t1')).toBeNull();
  });

  it('recoverAtStartup は lost で閉じた run を、止まる前の状態と一緒に中断の群として記録する', () => {
    // 本文の無い新規の run は閉じるときにセッションごと片付くので、再開の run で試す。
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: 'd', kind: 'resume', tmux_name: 'hangar-nope', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    const rm = make({ tmux: null, now: () => 500 });
    rm.noteLastLive([{ sessionId: 'u1', status: 'busy', name: null, nameSource: null, cwd, pid: 1 }]);
    const groups: unknown[] = [];
    rm.on({ interrupted: (g) => groups.push(g) });
    rm.recoverAtStartup();
    expect(interruptedGroup(db)).toEqual({ at: 500, cause: 'restart', items: [{ sessionId: 's1', runId: 'r1', lastLive: 'busy', endedAt: 500, account: null }] });
    expect(groups).toHaveLength(1);
    // 止まる前の状態は、生きた run のものだけを残す。
    expect(db.prepare('select count(*) n from run_last_live').get()).toEqual({ n: 0 });
  });

  it('tick は tmux の一覧が空になって生きた run が 2 件以上まとめて消えたら、lost で閉じて中断の群にする', () => {
    for (const id of ['1', '2']) {
      upsertShared(db, 'sessions', { id: `s${id}`, provider: 'claude-code', provider_session_id: `u${id}`, cwd, home_device: 'd' }, 'd');
      upsertShared(db, 'runs', { id: `r${id}`, session_id: `s${id}`, device_id: 'd', kind: 'resume', tmux_name: `hangar-${id}`, pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    }
    const panes: PaneOps = { open: () => {}, close: () => {}, list: () => [], capture: () => '', sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {} };
    const rm = make({ panes, now: () => 900 });
    const groups: unknown[] = [];
    rm.on({ interrupted: (g) => groups.push(g) });
    // 1 回抜けただけでは閉じない（psmux の一覧の一瞬の欠け、issue #258）。
    expect(rm.tick().ended).toEqual([]);
    expect(rm.tick().ended.map((r) => r.endReason)).toEqual(['lost', 'lost']);
    expect(interruptedGroup(db)).toMatchObject({ at: 900, cause: 'mux', items: [{ runId: 'r1' }, { runId: 'r2' }] });
    expect(groups).toHaveLength(1);
  });

  it('tick は 1 件だけ消えたなら、一覧が空でも exited で閉じる（最後の 1 本が終わると tmux のサーバも終わる）', () => {
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: 'd', kind: 'start', tmux_name: 'hangar-1', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    const panes: PaneOps = { open: () => {}, close: () => {}, list: () => [], capture: () => '', sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {} };
    const rm = make({ panes });
    expect(rm.tick().ended).toEqual([]);
    expect(rm.tick().ended.map((r) => r.endReason)).toEqual(['exited']);
    expect(interruptedGroup(db)).toBeNull();
  });

  it('noteLastLive は生きた run の最後の状態を覚える', () => {
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: 'd', kind: 'start', tmux_name: 'hangar-x', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    const rm = make({ tmux: null, now: () => 7 });
    const live = (status: 'busy' | 'idle') => [{ sessionId: 'u1', status, name: null, nameSource: null, cwd, pid: 1 }];
    rm.linkRegistry(live('busy'));
    rm.linkRegistry(live('idle'));
    expect(db.prepare('select run_id, status from run_last_live').all()).toEqual([{ run_id: 'r1', status: 'idle' }]);
  });

  it('linkRegistry は Claude の UUID で run を引いて pid を書く', () => {
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: 'd', kind: 'start', tmux_name: 'hangar-x', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    const rm = make({ tmux: null });
    const updated: number[] = [];
    rm.on({ runUpdated: (r) => updated.push(r.pid ?? -1) });
    const live = (pid: number) => [{ sessionId: 'u1', status: 'busy' as const, name: null, nameSource: null, cwd, pid }];
    rm.linkRegistry(live(4242));
    expect(rm.getRun('r1')?.pid).toBe(4242);
    rm.linkRegistry(live(4242));
    expect(updated).toEqual([4242]);
    rm.linkRegistry([]);
    expect(rm.getRun('r1')?.pid).toBe(4242);
  });

  it('kill は無い run に 404、閉じた run に 409', () => {
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r0', session_id: 's1', device_id: 'd', kind: 'start', tmux_name: 'hangar-x', pid: null, launch_params: '{}', started_at: 1, ended_at: 2, end_reason: 'exited', heartbeat_at: 1 }, 'd');
    const rm = make({ tmux: null });
    expect(() => rm.kill('nope')).toThrow(expect.objectContaining({ status: 404, message: '起動した Claude が見つかりません' }));
    expect(() => rm.kill('r0')).toThrow(expect.objectContaining({ status: 409, message: 'この Claude はすでに終了しています' }));
  });

  it('startPolling は tick が投げてもサーバを落とさず、stop で止まる', async () => {
    const rm = make({ tmux: null });
    const boom = vi.spyOn(rm, 'tick').mockImplementation(() => {
      throw new Error('tmux が壊れた');
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      rm.startPolling(1);
      await waitFor(() => boom.mock.calls.length >= 2);
      rm.stop();
      const seen = boom.mock.calls.length;
      await new Promise((r) => setTimeout(r, 20));
      expect(boom.mock.calls.length).toBe(seen);
      expect(quiet.mock.calls.length).toBeGreaterThan(0);
    } finally {
      rm.stop();
      boom.mockRestore();
      quiet.mockRestore();
    }
  });
});

/**
 * 待機中に tmux（Windows は psmux）を呼ぶ回数を減らす（2026-10-14、0.6.1）。
 * 一覧の読み取りは子プロセスを 1 つ起動するので、Windows では 1 回ごとの負荷が重い。
 */
describe('RunManager の終了の監視の周期（tmux 不要）', () => {
  const countingPanes = (names: () => string[]) => {
    const c = { lists: 0 };
    const panes: PaneOps = { open: () => {}, close: () => {}, list: () => { c.lists++; return names(); }, capture: () => '', sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {} };
    return { c, panes };
  };
  const aliveRun = (id: string, heartbeatAt = 1) => {
    upsertShared(db, 'sessions', { id: `s-${id}`, provider: 'claude-code', provider_session_id: `u-${id}`, cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id, session_id: `s-${id}`, device_id: 'd', kind: 'start', tmux_name: `hangar-${id}`, pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: heartbeatAt }, 'd');
  };

  it('tick は、生きた run も開いたシェルタブも無ければ tmux を読まない', () => {
    const { c, panes } = countingPanes(() => []);
    const rm = make({ panes });
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
    expect(c.lists).toBe(0);
    aliveRun('r1');
    rm.tick();
    expect(c.lists).toBe(1);
  });

  it('startPolling は、何も起きない間は idleMs ごと、stir の後 RUN_STIR_MS の間は intervalMs ごとに見る', () => {
    vi.useFakeTimers();
    try {
      aliveRun('r1');
      const { c, panes } = countingPanes(() => ['hangar-r1']);
      const rm = make({ panes });
      rm.startPolling(2000, 10_000);
      vi.advanceTimersByTime(9_999);
      expect(c.lists).toBe(0);
      vi.advanceTimersByTime(1);
      expect(c.lists).toBe(1);
      rm.stir();
      vi.advanceTimersByTime(2000);
      expect(c.lists).toBe(2);
      vi.advanceTimersByTime(RUN_STIR_MS - 2000);
      expect(c.lists).toBe(1 + RUN_STIR_MS / 2000);
      const before = c.lists;
      vi.advanceTimersByTime(10_000);
      expect(c.lists).toBe(before + 1);
      rm.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('登録の変化（linkRegistry）は stir になり、終わった claude の画面をすぐに見に行く', () => {
    vi.useFakeTimers();
    try {
      aliveRun('r1');
      const { c, panes } = countingPanes(() => ['hangar-r1']);
      const rm = make({ panes });
      rm.startPolling(2000, 10_000);
      vi.advanceTimersByTime(1000);
      rm.linkRegistry([]);
      vi.advanceTimersByTime(2000);
      expect(c.lists).toBe(1);
      rm.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('待たない一覧（issue #534）', () => {
    const asyncPanes = () => {
      const pending: ((names: string[] | null) => void)[] = [];
      const sync = { lists: 0 };
      const panes: PaneOps = {
        open: () => {},
        close: () => {},
        list: () => { sync.lists++; return []; },
        listAsync: () => new Promise((r) => { pending.push(r); }),
        capture: () => '',
        sendText: () => {},
        sendKey: () => {},
        prepareForOutsideTerminals: () => {},
      };
      return { panes, pending, sync };
    };
    const endOf = (id: string) => (db.prepare('select ended_at from runs where id = ?').get(id) as { ended_at: number | null }).ended_at;

    it('周期の見回りは待たない口で読み、同期の一覧を呼ばない。読み終わるまで次の回を重ねない', async () => {
      vi.useFakeTimers();
      try {
        aliveRun('r1');
        const { panes, pending, sync } = asyncPanes();
        const rm = make({ panes });
        rm.startPolling(100, 100);
        await vi.advanceTimersByTimeAsync(1000);
        expect(pending.length).toBe(1);
        expect(sync.lists).toBe(0);
        pending[0]!(['hangar-r1']);
        await vi.advanceTimersByTimeAsync(100);
        expect(pending.length).toBe(2);
        pending[1]!(['hangar-r1']);
        rm.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it('読んでいる間に画面を閉じたら、その一覧は捨てる', async () => {
      vi.useFakeTimers();
      try {
        aliveRun('r1');
        const { panes, pending } = asyncPanes();
        const rm = make({ panes });
        const tick = vi.spyOn(rm, 'tick');
        rm.startPolling(100, 100);
        await vi.advanceTimersByTimeAsync(100);
        rm.kill('r1');
        tick.mockClear();
        pending[0]!([]);
        await vi.advanceTimersByTimeAsync(0);
        expect(tick).not.toHaveBeenCalled();
        rm.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it('止めた後に返った一覧では何も閉じない', async () => {
      vi.useFakeTimers();
      try {
        aliveRun('r1');
        const { panes, pending } = asyncPanes();
        const rm = make({ panes });
        rm.startPolling(100, 100);
        await vi.advanceTimersByTimeAsync(100);
        rm.stop();
        pending[0]!([]);
        await vi.advanceTimersByTimeAsync(0);
        expect(endOf('r1')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('監視するものが無ければ、待たない一覧も読まない', async () => {
      vi.useFakeTimers();
      try {
        const { panes, pending } = asyncPanes();
        const rm = make({ panes });
        rm.startPolling(100, 100);
        await vi.advanceTimersByTimeAsync(500);
        expect(pending.length).toBe(0);
        rm.stop();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('heartbeat の書き直しは画面へ配らない（同期で他の PC へ送信するための書き込みである）', () => {
    let t = 1_000_000;
    aliveRun('r1', t);
    const { panes } = countingPanes(() => ['hangar-r1']);
    const rm = make({ panes, now: () => t });
    const updated: string[] = [];
    rm.on({ runUpdated: (r) => updated.push(r.id) });
    t += 31_000;
    rm.tick();
    expect(rm.getRun('r1')?.heartbeatAt).toBe(1_031_000);
    expect(updated).toEqual([]);
  });

  it('heartbeat の書き直しはローカルだけで、共有の changes に積まない（同期の版 6）', () => {
    let t = 1_000_000;
    aliveRun('r1', t);
    const { panes } = countingPanes(() => ['hangar-r1']);
    const rm = make({ panes, now: () => t });
    // 起動の行は送り終えたことにする。
    db.prepare('update changes set pushed_at = 1').run();
    db.prepare('update runs set updated_at = 7 where id = ?').run('r1');
    const updatedAt = 7;
    t += 31_000;
    rm.tick();
    expect(rm.getRun('r1')?.heartbeatAt).toBe(1_031_000);
    expect(db.prepare('select count(*) c from changes where pushed_at is null').get()).toEqual({ c: 0 });
    // 行の updated_at も変えない。同期の後勝ちの比べに、ローカルだけの書き込みを混ぜない。
    expect((db.prepare('select updated_at u from runs where id = ?').get('r1') as { u: number }).u).toBe(updatedAt);
  });
});

describe.skipIf(!TMUX)('RunManager の寿命（tmux 上）', () => {
  it('tick は tmux セッションが消えた run を exited で閉じる', async () => {
    fake = writeFakeClaude(home, { sleepSec: 0 });
    const rm = make();
    const ended: string[] = [];
    rm.on({ runEnded: (r) => ended.push(r.id) });
    const r = await rm.start({ projectId: 'p1' });
    await waitFor(() => !tmux!.hasSession(r.run.tmuxName));
    // 続けて 2 回の見回りで一覧に無ければ閉じる。
    expect(rm.tick().ended).toEqual([]);
    expect(rm.tick().ended.map((x) => x.id)).toEqual([r.run.id]);
    expect(ended).toEqual([r.run.id]);
    expect(rm.getRun(r.run.id)).toMatchObject({ endReason: 'exited' });
    expect(rm.tick().ended).toEqual([]);
  });

  it('Claude だけが落ちても、生きているシェルタブとセッションは残る', async () => {
    const rm = make();
    const r = await rm.start({ projectId: 'p1' });
    const t = rm.openTab(r.run.id);
    tmux!.killSession(r.run.tmuxName);
    await waitFor(() => !tmux!.hasSession(r.run.tmuxName));
    rm.tick();
    expect(rm.tick().ended.map((x) => x.id)).toEqual([r.run.id]);
    expect(rm.getTab(t.id)?.closedAt).toBeNull();
    expect(tmux!.hasSession(t.tmuxName)).toBe(true);
    expect((db.prepare('select deleted_at from sessions where id = ?').get(r.sessionId) as { deleted_at: number | null }).deleted_at).toBeNull();
    rm.closeTab(t.id);
    await waitFor(() => !tmux!.hasSession(t.tmuxName));
  });

  it('tick は 30 秒ごとに heartbeat を更新する', async () => {
    let t = 1_000_000;
    const rm = make({ now: () => t });
    const r = await rm.start({ projectId: 'p1' });
    t += 10_000;
    expect(rm.tick().ended).toEqual([]);
    expect(rm.getRun(r.run.id)?.heartbeatAt).toBe(1_000_000);
    t += 21_000;
    rm.tick();
    expect(rm.getRun(r.run.id)?.heartbeatAt).toBe(1_031_000);
  });

  it('kill は tmux を殺して killed で閉じる', async () => {
    const rm = make();
    const r = await rm.start({ projectId: 'p1' });
    const k = rm.kill(r.run.id);
    expect(k).toMatchObject({ id: r.run.id, endReason: 'killed' });
    await waitFor(() => !tmux!.hasSession(r.run.tmuxName));
    expect(rm.listAlive().runs).toEqual([]);
  });

  it('OS を再起動した後（tmux のソケットのディレクトリが無い）、起動の見回りは run を lost で閉じて中断の群にする', () => {
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: 'd', kind: 'resume', tmux_name: 'hangar-gone', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    const gone = path.join('/tmp', `hangar-nosock-${process.pid}`, 'default');
    const rm = make({ tmux: new Tmux({ tmuxPath: TMUX!, socketPath: gone }) });
    expect(rm.recoverAtStartup().map((r) => [r.id, r.endReason])).toEqual([['r1', 'lost']]);
    expect(interruptedGroup(db)?.items.map((i) => i.runId)).toEqual(['r1']);
  });

  it('recoverAtStartup は tmux が生きている run を残す', async () => {
    const rm = make();
    const r = await rm.start({ projectId: 'p1' });
    const rm2 = make();
    expect(rm2.recoverAtStartup()).toEqual([]);
    expect(rm2.getRun(r.run.id)?.endedAt).toBeNull();
  });
});

/**
 * 前の版は、利用者の既定の tmux サーバに run を作っていた。更新の後は hangar の専用のサーバ（-L hangar）に作る。
 * 既定のサーバはファイル共通の試験用ソケット（tmux）で、専用のサーバは別の試験用ソケットで模す。どちらも利用者の tmux には触れない。
 */
describe.skipIf(!TMUX)('専用の tmux サーバへの移行（tmux 上）', () => {
  const ownSock = testSocketPath();
  let own: Tmux;
  beforeEach(() => { own = new Tmux({ tmuxPath: TMUX!, socketPath: ownSock }); });
  // 専用のサーバは名指しで止める。最後のセッションが消えればサーバも降りる。
  afterEach(() => { for (const n of own.listSessions() ?? []) own.killSession(n); });
  afterAll(() => removeTestSocket(ownSock));
  /** 更新の後のサーバ。新しい画面は専用のサーバに作り、既定のサーバに残った画面はそこで扱う。 */
  const updated = () => make({ tmux: null, panes: tmuxPaneOps(new MuxServers(own, tmux!)) });

  it('更新の前に既定のサーバで動き出した run は、中断にせず、終わるまでそこで扱う。新しい画面は専用のサーバに作る', async () => {
    const before = make();
    const r = await before.start({ projectId: 'p1' });
    const t1 = before.openTab(r.run.id);
    await launchedArgs(r.run.id);
    const rm = updated();
    // 起動の見回りで「前回実行中」にしない。
    expect(rm.recoverAtStartup()).toEqual([]);
    expect(interruptedGroup(db)).toBeNull();
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
    expect(rm.getRun(r.run.id)?.endedAt).toBeNull();
    expect(rm.getTab(t1.id)?.closedAt).toBeNull();
    // 古い run に足すシェルタブも、新しい run も、専用のサーバに作る。
    const t2 = rm.openTab(r.run.id);
    expect(own.hasSession(t2.tmuxName)).toBe(true);
    expect(tmux!.hasSession(t2.tmuxName)).toBe(false);
    const r2 = await rm.start({ projectId: 'p1' });
    expect(own.hasSession(r2.run.tmuxName)).toBe(true);
    expect(tmux!.hasSession(r2.run.tmuxName)).toBe(false);
    await launchedArgs(r2.run.id);
    // 止めるのは、それぞれが居るサーバのセッションである。
    rm.kill(r.run.id);
    await waitFor(() => !tmux!.hasSession(r.run.tmuxName) && !tmux!.hasSession(t1.tmuxName) && !own.hasSession(t2.tmuxName));
    expect(rm.getRun(r.run.id)?.endReason).toBe('killed');
    expect(own.hasSession(r2.run.tmuxName)).toBe(true);
    rm.kill(r2.run.id);
  });

  it('既定のサーバの run が自分で終われば、exited で閉じる', async () => {
    fake = writeFakeClaude(home, { sleepSec: 0 });
    const r = await make().start({ projectId: 'p1' });
    const rm = updated();
    await waitFor(() => !tmux!.hasSession(r.run.tmuxName));
    rm.tick();
    expect(rm.tick().ended.map((x) => [x.id, x.endReason])).toEqual([[r.run.id, 'exited']]);
  });
});

describe.skipIf(!TMUX)('シェルタブ（tmux 上）', () => {
  it('英語では、Claude に渡す指示とシェルタブの名前が英語になる', async () => {
    const rm = make({ language: () => 'en' });
    const r = await rm.start({ projectId: 'p1' });
    // 偽の claude が起ききってから閉じる。起動の途中で片付けると、後始末がログの書き込みとぶつかる。
    const args = await launchedArgs(r.run.id);
    const sys = args[args.indexOf('--append-system-prompt') + 1]!;
    expect(sys).toContain('You are a session started from agent-hangar.');
    expect(sys).toContain('Project: alpha (' + cwd + ')');
    expect(sys).not.toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/);
    expect(rm.openTab(r.run.id).title).toBe('Shell 1');
    rm.kill(r.run.id);
  });
  it('設定の 2 つのスイッチで、区切りの問いの段とターンの意図の段を足すかを決める（既定はどちらも足す）', async () => {
    const plain = make();
    const r1 = await plain.start({ projectId: 'p1' });
    const sys1 = (await launchedArgs(r1.run.id)).find((_, i, a) => a[i - 1] === '--append-system-prompt')!;
    expect(sys1).toContain('AskUserQuestion');
    expect(sys1).toContain('set_turn_intent');
    plain.kill(r1.run.id);
    const off = make({ injection: () => ({ askStatusAtEnd: false, liveHints: false, notifyUser: false }) });
    const r2 = await off.start({ projectId: 'p1' });
    const sys2 = (await launchedArgs(r2.run.id)).find((_, i, a) => a[i - 1] === '--append-system-prompt')!;
    expect(sys2).toContain('プロジェクト：alpha（' + cwd + '）');
    expect(sys2).not.toContain('AskUserQuestion');
    expect(sys2).not.toContain('set_turn_intent');
    off.kill(r2.run.id);
  });
  it('Remote Control は、門を通ったときだけ --remote-control を足し、名前は指示の先頭になる（Windows でも同じ argv の別の要素）', async () => {
    const asked: { account: string | null; env: Record<string, string | undefined> }[] = [];
    const on = make({ remoteControl: ({ account, env }) => { asked.push({ account: account?.id ?? null, env }); return true; } });
    const r1 = await on.start({ projectId: 'p1', prompt: '最初の指示 -x $(touch /tmp/never)' });
    const a1 = await launchedArgs(r1.run.id);
    expect(a1[a1.indexOf('--remote-control') + 1]).toBe('最初の指示 -x $(touch /tmp/never)');
    // 初期プロンプトは末尾のままで、名前に飲まれない。
    expect(a1.at(-2)).toBe('最初の指示 -x $(touch /tmp/never)');
    expect(asked).toEqual([{ account: null, env: {} }]);
    on.kill(r1.run.id);
    const off = make({ remoteControl: () => false });
    const r2 = await off.start({ projectId: 'p1' });
    expect(await launchedArgs(r2.run.id)).not.toContain('--remote-control');
    off.kill(r2.run.id);
    const none = make();
    const r3 = await none.start({ projectId: 'p1' });
    expect(await launchedArgs(r3.run.id)).not.toContain('--remote-control');
    none.kill(r3.run.id);
  });
  it('openTab は連番の tmux セッションを作り、closeTab は閉じ、番号は再利用しない', async () => {
    const rm = make();
    const tabs: TabDto[] = [];
    rm.on({ tabChanged: (t) => tabs.push(t) });
    const r = await rm.start({ projectId: 'p1' });
    const t1 = rm.openTab(r.run.id);
    expect(t1).toMatchObject({ runId: r.run.id, sessionId: r.sessionId, kind: 'shell', title: 'シェル 1', tmuxName: `${r.run.tmuxName}-t1`, closedAt: null });
    expect(tmux!.hasSession(t1.tmuxName)).toBe(true);
    expect(tmux!.run('show-options', '-t', `=${t1.tmuxName}:`, 'status').stdout.trim()).toBe('status off');
    const t2 = rm.openTab(r.run.id);
    expect(t2.tmuxName).toBe(`${r.run.tmuxName}-t2`);
    expect(rm.listAlive().tabs.map((t) => t.id)).toEqual([r.run.id, t1.id, t2.id]);
    const closed = rm.closeTab(t1.id);
    expect(closed.closedAt).not.toBeNull();
    await waitFor(() => !tmux!.hasSession(t1.tmuxName));
    expect(rm.getTab(t1.id)).toBeNull();
    expect(rm.openTab(r.run.id).tmuxName).toBe(`${r.run.tmuxName}-t3`);
    expect(tabs.map((t) => [t.title, t.closedAt === null])).toEqual([['シェル 1', true], ['シェル 2', true], ['シェル 1', false], ['シェル 3', true]]);
  });

  it('tick は利用者が exit したタブを閉じ、kill はタブごと片付ける', async () => {
    const rm = make();
    const r = await rm.start({ projectId: 'p1' });
    const t1 = rm.openTab(r.run.id);
    tmux!.killSession(t1.tmuxName);
    await waitFor(() => !tmux!.hasSession(t1.tmuxName));
    expect(rm.tick().closedTabs.map((t) => t.id)).toEqual([t1.id]);
    expect(rm.tick().closedTabs).toEqual([]);
    const t2 = rm.openTab(r.run.id);
    rm.kill(r.run.id);
    await waitFor(() => !tmux!.hasSession(t2.tmuxName) && !tmux!.hasSession(r.run.tmuxName));
    expect(rm.getTab(t2.id)).toBeNull();
    expect(rm.listAlive()).toEqual({ runs: [], tabs: [] });
  });

  it('recoverAtStartup は run を残したまま、消えたタブだけを閉じる', async () => {
    const rm = make();
    const r = await rm.start({ projectId: 'p1' });
    const t1 = rm.openTab(r.run.id);
    const t2 = rm.openTab(r.run.id);
    tmux!.killSession(t1.tmuxName);
    await waitFor(() => !tmux!.hasSession(t1.tmuxName));
    const rm2 = make();
    expect(rm2.recoverAtStartup()).toEqual([]);
    expect(rm2.getTab(t1.id)).toBeNull();
    expect(rm2.listAlive().tabs.map((t) => t.id)).toEqual([r.run.id, t2.id]);
  });

  it('無い run には 404、Claude のタブは閉じられない', async () => {
    const rm = make();
    expect(() => rm.openTab('nope')).toThrow(expect.objectContaining({ status: 404, message: '起動した Claude が見つかりません' }));
    const r = await rm.start({ projectId: 'p1' });
    expect(() => rm.closeTab(r.run.id)).toThrow(expect.objectContaining({ status: 400 }));
  });
});

/** 既に本文のあるセッションを作る。再開とフォークの元になる。 */
function seedOldSession(withTranscript = true): string {
  const id = ensureSession(db, 'u-old', cwd, 'd');
  const cur = db.prepare('select * from sessions where id = ?').get(id) as Record<string, unknown>;
  upsertShared(db, 'sessions', { ...cur, project_id: 'p1' }, 'd');
  setSessionName(db, 'd', id, 'old');
  if (withTranscript) addTranscript(id);
  return id;
}

/** そのセッションに本文の jsonl があることにする。 */
function addTranscript(sessionId: string): void {
  db.prepare('insert into transcript_files (path, session_id, agent_id, size, mtime, indexed_bytes, indexer_version) values (?,?,?,?,?,?,?)').run('/x/u-old.jsonl', sessionId, null, 10, 1, 10, 1);
}

const TERM_UUID = '480a20da-0b1b-4e20-b8f5-2b5c82124ecb';
const b64 = (x: string) => Buffer.from(x, 'utf8').toString('base64');
/** 包み方が送るのと同じ形の頼み。 */
const fromTerminal = (dir: string, args: string[], env: Record<string, string> = {}) => ({ cwd: dir, args, env });

describe('RunManager.startFromTerminal の入力検査（tmux 不要）', () => {
  it('hangar が組み立てる引数と重なるものは 400、hangar に無い会話の再開は 404 で断る', () => {
    const rm = make({ tmux: null });
    expect(() => rm.startFromTerminal(fromTerminal(cwd, ['--session-id', 'x']))).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => rm.startFromTerminal(fromTerminal(cwd, ['-r', TERM_UUID]))).toThrow(expect.objectContaining({ status: 404 }));
  });
  it('同じ会話が hangar の外で動いていれば 409 で断る。二重に開かない', () => {
    const id = ensureSession(db, TERM_UUID, cwd, 'd');
    addTranscript(id);
    const rm = make({ tmux: null, isLive: (u) => u === TERM_UUID });
    expect(() => rm.startFromTerminal(fromTerminal(cwd, ['-r', TERM_UUID]))).toThrow(expect.objectContaining({ status: 409 }));
  });
});

describe.skipIf(!TMUX)('RunManager.startFromTerminal（tmux 上）', () => {
  it('作業ディレクトリを含む最も深いプロジェクトで起動し、利用者の引数を最後に足し、環境変数を渡す', async () => {
    fake = writeFakeClaude(home, { recordEnv: ['AGENT_TEST_FROM_SHELL', 'TERM_PROGRAM'] });
    const sub = path.join(cwd, 'sub');
    fs.mkdirSync(sub);
    const rm = make();
    const r = rm.startFromTerminal(fromTerminal(sub, ['--model', 'opus', '直して'], { AGENT_TEST_FROM_SHELL: 'a b', TERM_PROGRAM: 'iTerm.app' }));
    expect(r.attached).toBe(false);
    expect(r.run.kind).toBe('start');
    const args = await launchedArgs(r.run.id);
    expect(args[0]).toBe('--mcp-config');
    expect(args).toContain('--session-id');
    expect(args.slice(-4, -1)).toEqual(['--model', 'opus', '直して']);
    const s = db.prepare('select * from sessions where id = ?').get(r.sessionId) as Record<string, unknown>;
    expect(s).toMatchObject({ project_id: 'p1', cwd: sub, provider_session_id: args[args.indexOf('--session-id') + 1] });
    await waitFor(() => fs.existsSync(fake.envFile) && fs.readFileSync(fake.envFile, 'utf8').includes('TERM_PROGRAM='));
    const env = fs.readFileSync(fake.envFile, 'utf8');
    expect(env).toContain('AGENT_TEST_FROM_SHELL=a b');
    // 外の端末の名前は渡さない。tmux の中では tmux が自分の名前を入れる。
    expect(env).not.toContain('TERM_PROGRAM=iTerm.app');
  });

  it('どのプロジェクトにも入らない作業ディレクトリは未分類で起動する', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rm-outside-'));
    const r = make().startFromTerminal(fromTerminal(outside, []));
    const args = await launchedArgs(r.run.id);
    const s = db.prepare('select project_id, cwd from sessions where id = ?').get(r.sessionId) as Record<string, unknown>;
    expect(s).toEqual({ project_id: null, cwd: outside });
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('未分類');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('-r <id> の会話の run が動いていれば、新しく起動せずにその run を返す', () => {
    const rm = make();
    const first = rm.startFromTerminal(fromTerminal(cwd, []));
    const uuid = (db.prepare('select provider_session_id from sessions where id = ?').get(first.sessionId) as { provider_session_id: string }).provider_session_id;
    const again = rm.startFromTerminal(fromTerminal(cwd, ['-r', uuid, '--model', 'opus']));
    expect(again.attached).toBe(true);
    expect(again.run.id).toBe(first.run.id);
    expect(rm.listAlive().runs).toHaveLength(1);
  });

  it('-r <id> の会話がバックグラウンドで動いていれば、hangar の tmux の中の claude attach でつなぐ', async () => {
    const id = ensureSession(db, TERM_UUID, cwd, 'd');
    addTranscript(id);
    const live = [{ sessionId: TERM_UUID, status: 'idle' as const, name: null, nameSource: null, cwd, pid: 777, background: { jobId: 'abcd1234' } }];
    const r = make({ live: () => live, isLive: (u) => live.some((l) => l.sessionId === u) }).startFromTerminal(fromTerminal(cwd, ['-r', TERM_UUID]));
    expect(r.attached).toBe(false);
    expect((await launchedArgs(r.run.id)).slice(0, -1)).toEqual(['attach', 'abcd1234']);
  });

  it('-r <id> の会話が止まっていれば再開し、利用者の引数を足す', async () => {
    const id = ensureSession(db, TERM_UUID, cwd, 'd');
    addTranscript(id);
    const r = make().startFromTerminal(fromTerminal(cwd, ['-r', TERM_UUID, '--effort', 'high']));
    expect(r.attached).toBe(false);
    expect(r.sessionId).toBe(id);
    expect(r.run.kind).toBe('resume');
    const args = await launchedArgs(r.run.id);
    expect(args[args.indexOf('-r') + 1]).toBe(TERM_UUID);
    expect(args.slice(-3, -1)).toEqual(['--effort', 'high']);
  });
});

describe('resume と fork の入力検査（tmux 不要）', () => {
  it('無いセッション、本文なし、実行中は拒む', () => {
    const rm = make({ tmux: null, isLive: (u) => u === 'u-old' });
    expect(() => rm.resume('nope')).toThrow(expect.objectContaining({ status: 404 }));
    const noBody = seedOldSession(false);
    expect(() => rm.resume(noBody)).toThrow(expect.objectContaining({ status: 400 }));
    addTranscript(noBody);
    expect(() => rm.resume(noBody)).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => rm.fork(noBody)).toThrow(expect.objectContaining({ status: 409 }));
  });
});

describe.skipIf(!TMUX)('resume と fork（tmux 上）', () => {
  it('resume は同じセッションに kind = resume の run を作り、-r で起動する', async () => {
    const id = seedOldSession();
    const rm = make();
    const r = rm.resume(id);
    expect(r.sessionId).toBe(id);
    expect(r.run.kind).toBe('resume');
    const args = await launchedArgs(r.run.id);
    expect(args.slice(0, 1)).toEqual(['--mcp-config']);
    // 再開でも hook の設定を渡す。
    expect(args[2]).toBe('--settings');
    expect(args.indexOf('-r')).toBe(4);
    expect(args[5]).toBe('u-old');
    expect(args).not.toContain('--session-id');
    expect(args).not.toContain('-n');
    // 添付のディレクトリを渡すのは新規の起動だけで、再開には足さない。
    expect(args).not.toContain('--add-dir');
    expect(args.at(-2)).toBe(args[args.indexOf('--append-system-prompt') + 1]);
    expect(() => rm.resume(id)).toThrow(expect.objectContaining({ status: 409 }));
  });

  it('ほかの PC のクイックセッションは、この PC の quick-sessions に同名のフォルダを作って再開する。確かめ（resumeCwdOf）では作らない', async () => {
    const id = seedOldSession();
    const qid = ensureScratchProject(db, 'd', home);
    // Windows の PC のディレクトリ。読み替えは、cwd がどれかの PC のディレクトリの下にあるかで決める。
    upsertShared(db, 'project_roots', { id: 'rq-win', project_id: qid, device_id: 'win', path: 'C:\\Users\\x\\.agent-hangar\\quick-sessions', resolved: 1 }, 'win');
    const remote = 'C:\\Users\\x\\.agent-hangar\\quick-sessions\\20261016-101010';
    db.prepare('update sessions set cwd = ?, project_id = ? where id = ?').run(remote, qid, id);
    const target = path.join(home, 'quick-sessions', '20261016-101010');
    const rm = make();
    expect(rm.resumeCwdOf(id)).toBe(target);
    expect(fs.existsSync(target)).toBe(false);
    const r = rm.resume(id);
    expect(fs.statSync(target).isDirectory()).toBe(true);
    await launchedArgs(r.run.id);
    expect(tmux!.run('display-message', '-p', '-t', `=${r.run.tmuxName}:`, '#{pane_current_path}').stdout.trim()).toBe(fs.realpathSync(target));
    // 共有の行の cwd は書き換えない。
    expect(db.prepare('select cwd from sessions where id = ?').get(id)).toEqual({ cwd: remote });
  });

  it('fork は新しいセッション行と kind = fork の run を作る', async () => {
    const id = seedOldSession();
    const rm = make();
    const f = rm.fork(id);
    expect(f.sessionId).not.toBe(id);
    expect(f.run).toMatchObject({ kind: 'fork', sessionId: f.sessionId });
    const args = await launchedArgs(f.run.id);
    const i = args.indexOf('--fork-session');
    expect(args.slice(i - 2, i + 3)).toEqual(['-r', 'u-old', '--fork-session', '--session-id', args[i + 2]]);
    expect(args).not.toContain('--add-dir');
    const s = db.prepare('select * from sessions where id = ?').get(f.sessionId) as Record<string, unknown>;
    expect(s).toMatchObject({ provider_session_id: args[i + 2], project_id: 'p1', cwd });
    // 元のセッションの名前は引き継がない。名前は Claude が本文から引き継ぎ、索引が sessions.custom_title に取り込む。
    expect(getSessionNote(db, f.sessionId)).toBeNull();
    expect(args[1]).toBe(path.join(home, 'mcp', `${f.sessionId}.json`));
    expect(JSON.parse(fs.readFileSync(args[1]!, 'utf8')).mcpServers.hangar.url).toBe(`http://127.0.0.1:4177/mcp/s/${f.sessionId}`);
  });

  it('新規の起動に fork を添えると、元の会話から分岐して起動し、モデル・effort・権限・名前・本文を渡す。worktree は渡さない', async () => {
    const id = seedOldSession();
    const rm = make();
    const f = await rm.start({ fork: id, projectId: 'p1', name: '続き', prompt: '次はテスト', model: 'opus', effort: 'high', permissionMode: 'plan', worktree: 'wt-x' });
    expect(f.sessionId).not.toBe(id);
    expect(f.run).toMatchObject({ kind: 'fork', sessionId: f.sessionId });
    const args = await launchedArgs(f.run.id);
    const i = args.indexOf('--fork-session');
    expect(args.slice(i - 2, i + 3)).toEqual(['-r', 'u-old', '--fork-session', '--session-id', args[i + 2]]);
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'opus']);
    expect(args).toContain('--effort');
    expect(args).toContain('--permission-mode');
    expect(args).not.toContain('-w');
    expect(args[args.indexOf('-n') + 1]).toBe('続き');
    expect(args).toContain("次はテスト");
    expect(args.indexOf("次はテスト")).toBeGreaterThan(args.indexOf("--permission-mode"));
    expect(db.prepare('select project_id from sessions where id = ?').get(f.sessionId)).toMatchObject({ project_id: 'p1' });
  });

  it('fork を添えた起動は、元の会話が無ければ 404、本文が無ければ 400', async () => {
    const rm = make();
    await expect(rm.start({ fork: 'nope', projectId: 'p1' })).rejects.toMatchObject({ status: 404 });
    const noBody = seedOldSession(false);
    await expect(rm.start({ fork: noBody, projectId: 'p1' })).rejects.toMatchObject({ status: 400 });
  });

  // プロジェクトに属する会話は、cwd が無ければプロジェクトの場所に読み替える（runs/handover.ts）。読み替えられないのは、属さない会話である。
  it('cwd が無ければ 400', () => {
    const id = seedOldSession();
    db.prepare('update sessions set cwd = ?, project_id = null where id = ?').run('/nonexistent/cwd', id);
    expect(() => make().resume(id)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('cwd が無ければ fork も 400 で、セッションの行は増えない', () => {
    const id = seedOldSession();
    db.prepare('update sessions set cwd = ?, project_id = null where id = ?').run('/nonexistent/cwd', id);
    const before = db.prepare('select count(*) c from sessions').get() as { c: number };
    expect(() => make().fork(id)).toThrow(expect.objectContaining({ status: 400 }));
    expect(db.prepare('select count(*) c from sessions').get()).toEqual(before);
  });
});

/** レジストリの 1 件。既定は VS Code などで動く対話の claude で、入力待ちである。 */
const liveEntry = (over: Partial<LiveSession> = {}): LiveSession => ({ sessionId: 'u-old', status: 'waiting', name: null, nameSource: null, cwd, pid: 4242, procStart: 'Wed Sep 30 03:01:55 2026', entrypoint: 'cli', ...over });

/** 外のプロセスに触る口の偽物。runClaude の --bg でレジストリにバックグラウンドの項目を足す。 */
function fakeProcs(live: LiveSession[], o: { startTime?: string | null; terminated?: boolean; lingers?: boolean; bgOut?: string; bgSessionId?: string; bgFails?: boolean; agentsFails?: boolean; jobs?: { id: string; sessionId: string }[] } = {}) {
  const calls: { terminate: number[]; claude: { args: string[]; cwd: string }[] } = { terminate: [], claude: [] };
  const procs: ProcOps = {
    listJobs: () => o.jobs ?? [],
    startTimeOf: () => (o.startTime === undefined ? 'Wed Sep 30 03:01:55 2026' : o.startTime),
    terminate: async (pid) => {
      calls.terminate.push(pid);
      const ok = o.terminated ?? true;
      // 止まった claude はレジストリから消える。lingers ならいつまでも残る。
      if (ok && !o.lingers) { const i = live.findIndex((l) => l.pid === pid); if (i >= 0) live.splice(i, 1); }
      return ok;
    },
    runClaude: async (_bin, args, cwd) => {
      calls.claude.push({ args, cwd });
      if (args[0] === 'agents') { if (o.agentsFails) throw new Error("'claude agents --json' is disabled by CLAUDE_CODE_DISABLE_AGENT_VIEW."); return '[]'; }
      if (args[0] !== '--bg') return '';
      if (o.bgFails) throw new Error('boom');
      const i = live.findIndex((l) => l.sessionId === 'u-old');
      if (i >= 0) live.splice(i, 1);
      live.push(liveEntry({ sessionId: o.bgSessionId ?? 'u-old', status: 'idle', pid: 5151, background: { jobId: 'abcd1234' } }));
      return o.bgOut ?? 'backgrounded · abcd1234 (idle — send a prompt to start)\n';
    },
  };
  return { procs, calls };
}

describe('attach と引き取りの入力検査（tmux 不要）', () => {
  it('他の PC の run は、その PC が古ければ実行中として断らない（peers の年齢、同期の版 6）', () => {
    const t = 50_000_000;
    const rm = make({ tmux: null, live: () => [], now: () => t });
    const id = seedOldSession();
    upsertShared(db, 'runs', { id: 'rb', session_id: id, device_id: 'pc-b', kind: 'start', tmux_name: 'hangar-rb', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: t }, 'pc-b');
    // peers をまだ受け取っていない。その PC の生死は分からないので、実行中として断る。
    expect(() => rm.attach(id)).toThrow('このセッションは実行中です');
    // 受け取ったばかりの peers に居なければ古い。
    recordPeers(db, { selfDeviceId: 'd', peers: [], workerNow: 1_000, localNow: t });
    expect(() => rm.attach(id)).toThrow('このセッションはバックグラウンドセッションとして実行されていません');
    recordPeers(db, { selfDeviceId: 'd', peers: [{ id: 'pc-b', lastSeenAt: 1_000 }], workerNow: 1_000, localNow: t });
    expect(() => rm.attach(id)).toThrow('このセッションは実行中です');
    recordPeers(db, { selfDeviceId: 'd', peers: [{ id: 'pc-b', lastSeenAt: 1_000 }], workerNow: 1_000 + PEER_STALE_MS + 1, localNow: t });
    expect(() => rm.attach(id)).toThrow('このセッションはバックグラウンドセッションとして実行されていません');
    // 覚えが PEERS_FRESH_MS より古ければ、年齢が超えていても分からないので実行中として断る。
    recordPeers(db, { selfDeviceId: 'd', peers: [{ id: 'pc-b', lastSeenAt: 1_000 }], workerNow: 1_000 + PEER_STALE_MS + 1, localNow: t - PEERS_FRESH_MS - 1 });
    expect(() => rm.attach(id)).toThrow('このセッションは実行中です');
  });

  it('attach は無いセッションに 404、バックグラウンドでないものと実行中に 409', () => {
    const live: LiveSession[] = [];
    const rm = make({ tmux: null, live: () => live });
    expect(() => rm.attach('nope')).toThrow(expect.objectContaining({ status: 404 }));
    const id = seedOldSession();
    expect(() => rm.attach(id)).toThrow(expect.objectContaining({ status: 409 }));
    live.push(liveEntry());
    expect(() => rm.attach(id)).toThrow(expect.objectContaining({ status: 409 }));
    live[0] = liveEntry({ background: { jobId: 'abcd1234' } });
    seedRun({ sessionId: id });
    expect(() => rm.attach(id)).toThrow(/実行中/);
  });

  it('動いていないもの、作業中のもの、起動時刻が合わないものは止めずに断る', async () => {
    const id = seedOldSession();
    const live: LiveSession[] = [];
    const f = fakeProcs(live, { startTime: 'Thu Oct  1 00:00:00 2026' });
    const rm = make({ tmux: null, live: () => live, procs: f.procs });
    await expect(rm.adopt(id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/実行中ではありません/) });
    live.push(liveEntry({ status: 'busy' }));
    await expect(rm.adopt(id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/作業中/) });
    // VS Code の拡張やアプリの中の claude は、止めるとその画面の側が壊れる。
    live[0] = liveEntry({ entrypoint: 'claude-vscode' });
    await expect(rm.adopt(id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/拡張/) });
    live[0] = liveEntry({ entrypoint: undefined });
    await expect(rm.adopt(id)).rejects.toMatchObject({ status: 409 });
    live[0] = liveEntry();
    // tmux が無ければ移した後につなげないので、止める前に断る。
    await expect(rm.adopt(id)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/tmux/) });
    expect(f.calls.terminate).toEqual([]);
  });

  it('pid の起動時刻がレジストリの記録と違えば止めない。古い Claude で記録が無いときも同じ', async () => {
    if (!TMUX) return;
    const id = seedOldSession();
    const live = [liveEntry()];
    const other = fakeProcs(live, { startTime: 'Thu Oct  1 00:00:00 2026' });
    await expect(make({ live: () => live, procs: other.procs }).adopt(id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/確認できませんでした/) });
    const gone = fakeProcs(live, { startTime: null });
    await expect(make({ live: () => live, procs: gone.procs }).adopt(id)).rejects.toMatchObject({ status: 409 });
    live[0] = liveEntry({ procStart: undefined });
    const old = fakeProcs(live);
    await expect(make({ live: () => live, procs: old.procs }).adopt(id)).rejects.toMatchObject({ status: 409 });
    expect([...other.calls.terminate, ...gone.calls.terminate, ...old.calls.terminate]).toEqual([]);
  });
});

describe.skipIf(!TMUX)('attach と引き取り（tmux 上）', () => {
  it('attach は tmux の中で claude attach <jobId> を起動し、指示も MCP も付けない', async () => {
    const id = seedOldSession();
    const live = [liveEntry({ status: 'idle', background: { jobId: 'abcd1234' } })];
    const r = make({ live: () => live }).attach(id);
    expect(r.sessionId).toBe(id);
    expect(r.run.kind).toBe('resume');
    expect((await launchedArgs(r.run.id)).slice(0, -1)).toEqual(['attach', 'abcd1234']);
    expect(fs.existsSync(path.join(home, 'mcp', `${id}.json`))).toBe(false);
  });

  it('引き取りは元の claude を止め、同じ id で hangar の tmux の中で再開する', async () => {
    const id = seedOldSession();
    const live = [liveEntry()];
    const f = fakeProcs(live);
    const r = await make({ live: () => live, isLive: (u) => live.some((l) => l.sessionId === u), procs: f.procs, sleep: async () => {} }).adopt(id);
    expect(f.calls.terminate).toEqual([4242]);
    // バックグラウンドには移さない。Claude Code はバックグラウンドのセッションを上限の後に自動で続けない。
    expect(f.calls.claude).toEqual([]);
    expect(r.sessionId).toBe(id);
    expect(r.run.kind).toBe('resume');
    const args = await launchedArgs(r.run.id);
    expect(args[0]).toBe('--mcp-config');
    expect(args[args.indexOf('-r') + 1]).toBe('u-old');
  });

  it('すでにバックグラウンドのセッションは止めずにつなぐだけにする', async () => {
    const id = seedOldSession();
    const live = [liveEntry({ status: 'busy', background: { jobId: 'abcd1234' } })];
    const f = fakeProcs(live);
    const r = await make({ live: () => live, procs: f.procs }).adopt(id);
    expect(f.calls.terminate).toEqual([]);
    expect((await launchedArgs(r.run.id)).slice(0, -1)).toEqual(['attach', 'abcd1234']);
  });

  it('止めてもレジストリから消えなければ、再開せずに開き直す手を添えて断る', async () => {
    const id = seedOldSession();
    const live = [liveEntry()];
    const f = fakeProcs(live, { lingers: true });
    // 待つ間は時計だけを進める。実時間で待たない。
    let t = Date.now();
    const rm = make({ live: () => live, isLive: (u) => live.some((l) => l.sessionId === u), procs: f.procs, now: () => t, sleep: async (ms) => { t += ms; } });
    await expect(rm.adopt(id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('claude --resume u-old') });
    expect(rm.listAlive().runs).toEqual([]);
  });

  it('元の claude が終わらなければ断り、再開もしない', async () => {
    const id = seedOldSession();
    const g = fakeProcs([liveEntry()], { terminated: false });
    const rm = make({ live: () => [liveEntry()], procs: g.procs });
    await expect(rm.adopt(id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/終了しませんでした/) });
    expect(rm.listAlive().runs).toEqual([]);
  });

  it('本文の無いセッションは、止める前に断る。止めた後で再開できずに終わらないようにする', async () => {
    const id = seedOldSession(false);
    const live = [liveEntry()];
    const f = fakeProcs(live);
    await expect(make({ live: () => live, procs: f.procs }).adopt(id)).rejects.toMatchObject({ status: 400 });
    expect(f.calls.terminate).toEqual([]);
  });

  it('バックグラウンドのサービスが持っていたセッションの再開は、claude attach で起動する', async () => {
    const id = seedOldSession();
    const f = fakeProcs([], { jobs: [{ id: 'abcd1234', sessionId: 'u-old' }, { id: 'ffff0000', sessionId: 'u-other' }] });
    const r = make({ live: () => [], procs: f.procs }).resume(id);
    expect(r.run.kind).toBe('resume');
    expect((await launchedArgs(r.run.id)).slice(0, -1)).toEqual(['attach', 'abcd1234']);
  });

  it('停止はバックグラウンドの本体も claude stop で止める', async () => {
    const id = seedOldSession();
    const live = [liveEntry({ status: 'idle', background: { jobId: 'abcd1234' } })];
    const f = fakeProcs(live);
    const rm = make({ live: () => live, procs: f.procs });
    const r = rm.attach(id);
    await launchedArgs(r.run.id);
    rm.kill(r.run.id);
    expect(f.calls.claude).toEqual([{ args: ['stop', 'abcd1234'], cwd }]);
  });
});

/** 行だけを作って生きている run にする。tmux を使わずに寿命の処理を見るために使う。 */
function seedRun(o: { runId?: string; sessionId?: string; kind?: 'start' | 'resume' | 'fork'; tabId?: string; endedAt?: number } = {}): { runId: string; sessionId: string; tabId: string } {
  const sessionId = o.sessionId ?? 's1';
  const runId = o.runId ?? 'r1';
  const tabId = o.tabId ?? 't1';
  const cur = db.prepare('select id from sessions where id = ?').get(sessionId) as { id: string } | undefined;
  if (!cur) upsertShared(db, 'sessions', { id: sessionId, provider: 'claude-code', provider_session_id: `u-${sessionId}`, cwd, home_device: 'd', last_activity_at: 1 }, 'd');
  upsertShared(db, 'runs', { id: runId, session_id: sessionId, device_id: 'd', kind: o.kind ?? 'start', tmux_name: `hangar-${runId}`, pid: null, launch_params: '{}', started_at: 1, ended_at: o.endedAt ?? null, end_reason: o.endedAt ? 'exited' : null, heartbeat_at: 1 }, 'd');
  upsertShared(db, 'run_tabs', { id: tabId, run_id: runId, tmux_name: `hangar-${runId}-t1`, title: 'シェル 1', created_at: 1, closed_at: null }, 'd');
  return { runId, sessionId, tabId };
}

/** 決まった終了コードと出力を返す偽の tmux。sh のスクリプトにすると Windows で起動できないので、起動の入口を差し替える。 */
function fakeTmux(r: { status: number; stdout?: string; stderr?: string }): Tmux {
  return new Tmux({ tmuxPath: 'tmux', exec: () => ({ status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }) });
}

describe('アカウントのディレクトリと tmux サーバの環境（tmux 不要）', () => {
  // tmux の新しいセッションは、tmux サーバを起動したシェルの環境を継ぐ。
  // 大学のアカウントのシェルから tmux サーバが起きていると、何も足さない最初のアカウントの起動まで、そのディレクトリで動いてしまう。
  let userHome: string;
  beforeEach(() => { userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rm-env-')); });
  afterEach(() => fs.rmSync(userHome, { recursive: true, force: true }));
  /** new-session に渡したコマンドを受け取る偽の tmux。 */
  const capture = () => {
    const calls: string[][] = [];
    const t = new Tmux({ tmuxPath: 'tmux', exec: (_file, args) => { calls.push(args); return { status: 0, stdout: '', stderr: '' }; } });
    return { t, calls, launched: () => calls.find((a) => a[0] === 'new-session')! };
  };
  /**
   * new-session の引数から、claude やシェルに渡さない名前を読む。
   * 起動のコマンドは動いている OS で組む（launch/command.ts）。macOS と Linux は env -u、Windows は包みへ HANGAR_UNSET_ENV で渡す。
   */
  const unsetOf = (args: string[]): string[] => {
    if (process.platform === 'win32') return (args.find((x) => x.startsWith('HANGAR_UNSET_ENV='))?.slice('HANGAR_UNSET_ENV='.length) ?? '').split(';').filter(Boolean);
    return args.flatMap((x, i) => (x === '-u' ? [args[i + 1]!] : []));
  };

  it('最初のアカウントで起動するときは、CLAUDE_CONFIG_DIR を env -u で外す', async () => {
    const accounts = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
    const c = capture();
    await make({ accounts, tmux: c.t }).start({ projectId: 'p1' });
    expect(unsetOf(c.launched())).toContain('CLAUDE_CONFIG_DIR');
  });
  it('別のアカウントで起動するときは外さず、そのディレクトリを渡す', async () => {
    const accounts = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
    const a = accounts.add({ name: '大学' });
    const c = capture();
    await make({ accounts, tmux: c.t }).start({ projectId: 'p1', account: a.id });
    const args = c.launched();
    expect(unsetOf(args)).not.toContain('CLAUDE_CONFIG_DIR');
    expect(args).toContain(`CLAUDE_CONFIG_DIR=${a.dir}`);
  });
  it('起動する直前に、起動するアカウントのディレクトリ（最初のアカウントは null）と cwd でフォルダの信頼を頼む', async () => {
    const accounts = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
    const a = accounts.add({ name: '大学' });
    const asked: [string | null, string][] = [];
    const c = capture();
    const rm = make({ accounts, tmux: c.t, trustFolder: (dir, at) => { asked.push([dir, at]); } });
    await rm.start({ scratch: true, account: a.id });
    await rm.start({ projectId: 'p1' });
    expect(asked[0]![0]).toBe(a.dir);
    expect(asked[0]![1]).toContain(path.join(home, 'quick-sessions'));
    expect(asked[1]).toEqual([null, cwd]);
  });
  it('addDirs（空白は除く）も信頼の頼みに添える', async () => {
    const asked: string[][] = [];
    const c = capture();
    const rm = make({ tmux: c.t, trustFolder: (_dir, _at, addDirs) => { asked.push(addDirs); } });
    await rm.start({ projectId: 'p1', addDirs: [' /x/core ', ''] });
    await rm.start({ projectId: 'p1' });
    expect(asked).toEqual([['/x/core'], []]);
  });
  it('信頼を書けなくても起動は止めない', async () => {
    const c = capture();
    const r = await make({ tmux: c.t, trustFolder: () => { throw new Error('locked'); } }).start({ scratch: true });
    expect(r.run.id).toBeTruthy();
  });
  describe('ほかの PC のクイックセッションのフォルダは、起動の直前に作る', () => {
    const remote = 'C:\\Users\\x\\.agent-hangar\\quick-sessions\\20261016-101010';
    const target = () => path.join(home, 'quick-sessions', '20261016-101010');
    const seedRemoteQuick = () => {
      const id = seedOldSession();
      const qid = ensureScratchProject(db, 'd', home);
      upsertShared(db, 'project_roots', { id: 'rq-win', project_id: qid, device_id: 'win', path: 'C:\\Users\\x\\.agent-hangar\\quick-sessions', resolved: 1 }, 'win');
      db.prepare('update sessions set cwd = ?, project_id = ? where id = ?').run(remote, qid, id);
      return id;
    };

    it('アカウント、バックグラウンドの一覧、起動の確かめのどれかで断ったら、空のフォルダを残さない', () => {
      const accounts = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
      const id = seedRemoteQuick();
      expect(() => make({ accounts, tmux: capture().t }).resume(id, { account: 'nope' })).toThrow('アカウントが見つかりません');
      expect(fs.existsSync(target())).toBe(false);
      expect(() => make({ tmux: capture().t, procs: { ...noJobs, listJobs: () => { throw new Error('jobs'); } } }).resume(id)).toThrow('jobs');
      expect(fs.existsSync(target())).toBe(false);
      expect(() => make({ tmux: null }).resume(id)).toThrow(/tmux/);
      expect(fs.existsSync(target())).toBe(false);
      expect(() => make({ tmux: null }).fork(id)).toThrow(/tmux/);
      expect(fs.existsSync(target())).toBe(false);
      expect(() => make({ tmux: capture().t, claudeBin: null }).fork(id)).toThrow(/claude/);
      expect(fs.existsSync(target())).toBe(false);
    });

    it('アカウントの切り替えは、共有の行の cwd ではなく、この PC へ読み替えた cwd で確かめる', async () => {
      const accounts = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
      const a = accounts.add({ name: '大学' });
      const id = seedRemoteQuick();
      const c = capture();
      const rm = make({ accounts, tmux: c.t });
      // 動いている会話（この PC の quick-sessions/<名前> で起きている）
      const first = rm.resume(id);
      expect(c.launched()).toContain(target());
      const next = await rm.switchAccount(id, a.id);
      expect(next.sessionId).toBe(id);
      expect(next.run.id).not.toBe(first.run.id);
      // 切り替えで止めた run は、自動の Done が除けるように覚える。利用者の停止（kill）は覚えない。
      expect([...rm.heldRuns()]).toEqual([first.run.id]);
      const last = () => c.calls.filter((x) => x[0] === 'new-session').at(-1)!;
      expect(last()).toContain(`CLAUDE_CONFIG_DIR=${a.dir}`);
      expect(last()).toContain(target());
      // 止まっていて、この PC のフォルダがまだ無い会話も、確かめでは断らず、起動する直前に作る。
      rm.kill(next.run.id);
      expect(rm.heldRuns().has(next.run.id)).toBe(false);
      fs.rmSync(target(), { recursive: true, force: true });
      const b = accounts.add({ name: '会社 2' });
      const third = await rm.switchAccount(id, b.id);
      expect(third.sessionId).toBe(id);
      expect(fs.statSync(target()).isDirectory()).toBe(true);
      expect(last()).toContain(`CLAUDE_CONFIG_DIR=${b.dir}`);
    });

    it('作ったフォルダで起動し、そのフォルダに信頼を書く（再開とフォーク）', () => {
      const id = seedRemoteQuick();
      for (const how of ['resume', 'fork'] as const) {
        fs.rmSync(target(), { recursive: true, force: true });
        const seen: [string, boolean][] = [];
        const c = capture();
        const rm = make({ tmux: c.t, trustFolder: (_dir, at) => { seen.push([at, fs.existsSync(at)]); } });
        const r = how === 'resume' ? rm.resume(id) : rm.fork(id);
        expect(seen, how).toEqual([[target(), true]]);
        expect(c.launched(), how).toContain(target());
        rm.kill(r.run.id);
      }
    });
  });
  // tmux サーバを Claude Code のセッションの中から起動していると、全体の環境にそのセッションの印が残る。
  // 印を持った claude は子のセッションと見なされ、再開の一覧から外れ、別のセッションのソケットへ話しかける。
  it('Claude Code の印と、サーバが読み終えた hangar の変数を、どのアカウントでも外す', async () => {
    const accounts = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
    const a = accounts.add({ name: '大学' });
    for (const account of [undefined, a.id]) {
      const c = capture();
      await make({ accounts, tmux: c.t }).start({ projectId: 'p1', account });
      const unset = unsetOf(c.launched());
      for (const n of RUN_DROPPED_ENV) expect(unset, n).toContain(n);
      // statusline のスクリプトと hangar の CLI が読むディレクトリ、run の印、包みへの合図は外さない。
      for (const n of ['HANGAR_HOME', 'HANGAR_RUN_ID', 'HANGAR_UNSET_ENV']) expect(unset, n).not.toContain(n);
    }
  });
  it('シェルのタブも、同じ名前を外してからシェルを起動する', async () => {
    const c = capture();
    const rm = make({ tmux: c.t });
    const r = await rm.start({ projectId: 'p1' });
    rm.openTab(r.run.id);
    const tab = c.calls.filter((x) => x[0] === 'new-session').at(-1)!;
    const command = tab.slice(tab.indexOf('--') + 1);
    // Windows の PowerShell の前には env コマンドを置けない（launch/command.ts）。
    if (process.platform === 'win32') expect(command).toEqual(['sh', '-NoLogo']);
    else {
      expect(command[0]).toBe('env');
      expect(command.slice(-2)).toEqual(['sh', '-l']);
      for (const n of RUN_DROPPED_ENV) expect(unsetOf(tab), n).toContain(n);
    }
  });
});

describe.skipIf(!TMUX)('tmux サーバの全体の環境が汚れているとき（tmux 上）', () => {
  // 専用のソケットの tmux サーバを、Claude Code のセッションの印を持った環境から起動する。
  // 2026-10-08 に、利用者の既定の tmux サーバがこの状態になっていた。値は形だけである。
  const dirty = { ...Object.fromEntries(RUN_DROPPED_ENV.map((n) => [n, 'leak'])), CLAUDE_CODE_USE_BEDROCK: '1', HANGAR_HOME: '/leak/home' };
  beforeEach(() => {
    new Tmux({ tmuxPath: TMUX!, socketPath, env: dirty }).newSession({ name: 'hangar-test-dirty', cwd, command: ['sh', '-c', 'sleep 30'] });
  });
  const lines = (file: string): Map<string, string> =>
    new Map(fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

  it('claude には印を渡さず、利用者の設定と hangar のディレクトリは渡す', async () => {
    fake = writeFakeClaude(home, { recordEnv: [...RUN_DROPPED_ENV, 'CLAUDE_CODE_USE_BEDROCK', 'HANGAR_HOME'] });
    const r = await make().start({ projectId: 'p1' });
    expect(await launchedArgs(r.run.id)).toContain(r.run.id);
    await waitFor(() => fs.existsSync(fake.envFile) && lines(fake.envFile).has('HANGAR_HOME'));
    const env = lines(fake.envFile);
    for (const n of RUN_DROPPED_ENV) expect(env.get(n), n).toBe('');
    expect(env.get('CLAUDE_CODE_USE_BEDROCK')).toBe('1');
    // statusline のスクリプトと hangar の CLI が、claude の中でこの値からディレクトリを知る。
    expect(env.get('HANGAR_HOME')).toBe('/leak/home');
  });

  it('シェルのタブにも印を渡さない', async () => {
    const out = path.join(home, 'tab-env.txt');
    const shell = path.join(home, 'fake-shell');
    fs.writeFileSync(shell, `#!/bin/sh\nenv > "${out}.tmp" && mv "${out}.tmp" "${out}"\nsleep 30\n`, { mode: 0o755 });
    const rm = make({ shell });
    const r = await rm.start({ projectId: 'p1' });
    rm.openTab(r.run.id);
    await waitFor(() => fs.existsSync(out));
    const env = lines(out);
    for (const n of RUN_DROPPED_ENV) expect(env.has(n), n).toBe(false);
    expect(env.get('CLAUDE_CODE_USE_BEDROCK')).toBe('1');
  });
});

describe('tmux を呼べないとき（tmux 不要）', () => {
  it('tick は tmux の呼び出しが失敗したら何も閉じない', () => {
    // tmuxPath のバイナリが消えている状態。brew upgrade の symlink の張り替えでも起きる。
    seedRun();
    const rm = make({ tmux: new Tmux({ tmuxPath: path.join(home, 'gone-tmux') }) });
    const ended: string[] = [];
    rm.on({ runEnded: (r) => ended.push(r.id) });
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
    expect(ended).toEqual([]);
    expect(rm.getRun('r1')?.endedAt).toBeNull();
    expect(rm.getTab('t1')?.closedAt).toBeNull();
  });

  it('recoverAtStartup も tmux の呼び出しが失敗したら何も閉じない', () => {
    seedRun();
    const rm = make({ tmux: fakeTmux({ status: 1, stderr: 'lost server\n' }) });
    expect(rm.recoverAtStartup()).toEqual([]);
    expect(rm.getRun('r1')?.endedAt).toBeNull();
    expect(rm.getTab('t1')?.closedAt).toBeNull();
  });

  it('tmux サーバが動いていないだけなら、run もタブも閉じる', () => {
    // 呼び出しは成功していて、本当にセッションが 1 つも無い。これは観測できている。
    seedRun();
    const rm = make({ tmux: fakeTmux({ status: 1, stderr: 'no server running on /tmp/tmux-501/default\n' }) });
    // タブはその場で閉じ、run は続けて 2 回の見回りで一覧に無ければ閉じる。
    const r = rm.tick();
    expect(r.closedTabs.map((x) => x.id)).toEqual(['t1']);
    expect(r.ended).toEqual([]);
    expect(rm.tick().ended.map((x) => x.id)).toEqual(['r1']);
  });
});

describe('起動に失敗した run の後始末（tmux 不要）', () => {
  const deletedAt = (sessionId: string) => (db.prepare('select deleted_at from sessions where id = ?').get(sessionId) as { deleted_at: number | null }).deleted_at;

  it('本文の無い start の run が終わったら、空のセッション行も消す', () => {
    // claude がフラグ違いなどで起動できないと、本文は永久に生まれない。
    // 消さないと、名前も本文も無いセッションが一覧の先頭に居座り、再開もフォークも削除もできない。
    const { runId, sessionId } = seedRun();
    const rm = make({ tmux: null });
    rm.kill(runId);
    expect(deletedAt(sessionId)).not.toBeNull();
  });

  it('本文のあるセッションは残す', () => {
    const { runId, sessionId } = seedRun();
    addTranscript(sessionId);
    const rm = make({ tmux: null });
    rm.kill(runId);
    expect(deletedAt(sessionId)).toBeNull();
  });

  it('索引がまだでも、jsonl があるセッションは残す', () => {
    // claude が本文を書いた直後に run が終わると、transcript_files の行はまだ無い。
    // DB だけを見て消すと、本文のあるセッションが UI から永久に見えなくなる。
    const { runId, sessionId } = seedRun();
    const uuid = (db.prepare('select provider_session_id p from sessions where id = ?').get(sessionId) as { p: string }).p;
    const dir = path.join(claudeDir, 'projects', mangleCwd(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${uuid}.jsonl`), '{}\n');
    const rm = make({ tmux: null });
    rm.kill(runId);
    expect(deletedAt(sessionId)).toBeNull();
  });

  it('サブエージェントの jsonl しか無くても残す', () => {
    const { runId, sessionId } = seedRun();
    const uuid = (db.prepare('select provider_session_id p from sessions where id = ?').get(sessionId) as { p: string }).p;
    // 本体の jsonl と揃いの場所に置かれるとは限らないので、別のプロジェクトディレクトリに置く。
    const sub = path.join(claudeDir, 'projects', 'other-project', uuid, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-abc123.jsonl'), '{}\n');
    const rm = make({ tmux: null });
    rm.kill(runId);
    expect(deletedAt(sessionId)).toBeNull();
  });

  it('生きたシェルタブが残っている run では消さない（tick 経由）', () => {
    // Claude の tmux セッションだけが消え、シェルタブは動いている状態。
    // ここで消すと、生きているシェルに UI から到達も停止もできなくなる。
    const { runId, sessionId, tabId } = seedRun();
    const rm = make({ tmux: fakeTmux({ status: 0, stdout: 'hangar-r1-t1\n' }) });
    rm.tick();
    expect(rm.tick().ended.map((x) => x.id)).toEqual([runId]);
    expect(rm.getTab(tabId)?.closedAt).toBeNull();
    expect(deletedAt(sessionId)).toBeNull();
  });

  it('シェルタブも消えていれば tick 経由でも消す', () => {
    const { runId, sessionId } = seedRun();
    const rm = make({ tmux: fakeTmux({ status: 0 }) });
    rm.tick();
    expect(rm.tick().ended.map((x) => x.id)).toEqual([runId]);
    expect(deletedAt(sessionId)).not.toBeNull();
  });

  it('claudeDir が読めないときは見送る。観測できないことと本文が無いことは違う', () => {
    const { runId, sessionId } = seedRun();
    const rm = make({ tmux: null, claudeDir: '/nonexistent/claude' });
    rm.kill(runId);
    expect(deletedAt(sessionId)).toBeNull();
  });

  it('他に run が残っているセッションは残す', () => {
    const { runId, sessionId } = seedRun();
    seedRun({ runId: 'r2', tabId: 't2' });
    const rm = make({ tmux: null });
    rm.kill(runId);
    expect(deletedAt(sessionId)).toBeNull();
  });

  it('再開やフォークの run では消さない。元の本文が読めなくなる', () => {
    const { runId, sessionId } = seedRun({ kind: 'resume' });
    const rm = make({ tmux: null });
    rm.kill(runId);
    expect(deletedAt(sessionId)).toBeNull();
  });
});

describe('run のログの掃除（tmux 不要）', () => {
  it('起動のたびに古いログを落とし、動いている run のログは残す', async () => {
    // ログは run ごとに増える。消す経路が無いと、使うほど際限なく溜まる。
    const logs = path.join(home, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const put = (runId: string, mtime: number) => {
      const f = path.join(logs, `run-${runId}.log`);
      fs.writeFileSync(f, 'x');
      fs.utimesSync(f, mtime, mtime);
    };
    // r1 は動いている run のログで、いちばん古い。
    seedRun();
    put('r1', 1);
    const old = Array.from({ length: MAX_RUN_LOGS + 5 }, (_, i) => `old${i}`);
    old.forEach((id, i) => put(id, 1000 + i));

    // tmux を呼ばずに起動を最後まで通す。ログの掃除だけを見たい。
    await make({ tmux: fakeTmux({ status: 0 }) }).start({ projectId: 'p1' });

    const names = fs.readdirSync(logs);
    expect(names).toContain('run-r1.log');
    expect(names).toHaveLength(MAX_RUN_LOGS + 1);
    expect(names).toContain(`run-${old.at(-1)}.log`);
    expect(names).not.toContain('run-old0.log');
  });
});

describe('端末に繋いでよいタブ（tmux 不要）', () => {
  it('終了した run の Claude のタブは繋がせず、シェルタブは繋げる', () => {
    // run が終わってもシェルタブは残る。Claude のタブだけは繋ぎ先が消えていて、
    // 素の名前で attach するとそのシェルタブに落ちるので、ここで塞ぐ。
    const { runId, tabId } = seedRun({ endedAt: 2 });
    const rm = make({ tmux: null });
    expect(rm.getTab(runId)?.kind).toBe('agent');
    expect(rm.attachTarget(runId)).toBeNull();
    expect(rm.attachTarget(tabId)?.tmuxName).toBe(`hangar-${runId}-t1`);
    expect(rm.attachTarget('nope')).toBeNull();
  });

  it('生きている run の Claude のタブは繋げる', () => {
    const { runId } = seedRun();
    const rm = make({ tmux: null });
    expect(rm.attachTarget(runId)?.kind).toBe('agent');
  });
});

describe('transcript の中の指示へ跳ぶ（tmux 不要）', () => {
  /** 画面はいつも transcript で、指示 a が見えている。送ったキーを記録する。 */
  function paneTmux() {
    const sent: string[][] = [];
    const tmux = {
      capturePane: (name: string) => { sent.push(['capture', name]); return '❯ a\n\n  Showing detailed transcript · ctrl+o to toggle'; },
      sendKeys: (name: string, ...keys: string[]) => { sent.push([name, ...keys]); },
    } as unknown as Tmux;
    return { tmux, sent };
  }

  it('run の Claude のタブへ、1 文字ずつ -l で送る', async () => {
    const { runId } = seedRun();
    const { tmux, sent } = paneTmux();
    const rm = make({ tmux });
    expect(await rm.jumpToPrompt(runId, ['a', 'b'], 0, 'bottom')).toEqual({ found: true });
    const keys = sent.filter((s) => s[0] !== 'capture');
    expect(keys).toEqual([[`hangar-${runId}`, '-l', 'G'], [`hangar-${runId}`, '-l', '{'], [`hangar-${runId}`, '-l', '{']]);
  });

  it('指示の行の記号は、続けて 3 回見つからなかったときに初めて互換のずれとして記録する', async () => {
    // 描き直しの遅れなどで 1 回見つからないことは普段でも起きる。1 回ごとに記録すると誤報になる。
    const { runId } = seedRun();
    const tmux = {
      capturePane: () => '  返答だけが見えている\n\n  Showing detailed transcript · ctrl+o to toggle',
      sendKeys: () => {},
    } as unknown as Tmux;
    const seen: Drift[] = [];
    const rm = make({ tmux, compat: { note: (d) => seen.push(d) } });
    expect(await rm.jumpToPrompt(runId, ['a'], 0, 'bottom')).toEqual({ found: false, reason: 'notFound' });
    expect(await rm.jumpToPrompt(runId, ['a'], 0, 'bottom')).toEqual({ found: false, reason: 'notFound' });
    expect(seen).toEqual([]);
    expect(await rm.jumpToPrompt(runId, ['a'], 0, 'bottom')).toEqual({ found: false, reason: 'notFound' });
    expect(seen).toEqual([{ contract: 'screen', value: 'prompt-marker=(missing)', version: null }]);
  });

  it('終わった run と知らない run には送らない', async () => {
    const { runId } = seedRun({ endedAt: 2 });
    const { tmux, sent } = paneTmux();
    const rm = make({ tmux });
    expect(() => rm.jumpToPrompt(runId, ['a'], 0, 'bottom')).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => rm.leaveTranscript('nope')).toThrow(expect.objectContaining({ status: 404 }));
    expect(sent).toEqual([]);
  });
});

describe('画面の口を偽物に差し替える（tmux 不要）', () => {
  /** 名前の集合だけを持つ偽の画面。tmux もプロセスも起動しない。 */
  function fakePanes() {
    const open = new Map<string, { cwd: string; command: string[]; env: Record<string, string> }>();
    const calls: string[] = [];
    const sent: string[][] = [];
    /** transcript で、指示 a が見えている画面。 */
    const TRANSCRIPT = '❯ a\n\n  Showing detailed transcript · ctrl+o to toggle';
    let screen = '❯ \n';
    const panes: PaneOps = {
      open: (o) => {
        if (open.has(o.name)) throw new Error(`duplicate: ${o.name}`);
        open.set(o.name, { cwd: o.cwd, command: o.command, env: o.env ?? {} });
        calls.push(`open ${o.name}`);
      },
      close: (name) => { open.delete(name); calls.push(`close ${name}`); },
      list: () => [...open.keys()],
      capture: () => screen,
      sendText: (name, text) => { sent.push([name, 'text', text]); },
      sendKey: (name, key) => { sent.push([name, 'key', key]); screen = TRANSCRIPT; },
      prepareForOutsideTerminals: () => { calls.push('prepare'); },
    };
    return { panes, open, calls, sent };
  }

  it('起動、シェルタブ、監視、停止が、口だけを通って動く', async () => {
    const f = fakePanes();
    const rm = make({ injection: () => ({ askStatusAtEnd: false, liveHints: false, notifyUser: false }), panes: f.panes });
    const r = await rm.start({ projectId: 'p1' });
    const pane = f.open.get(r.run.tmuxName)!;
    expect(pane.cwd).toBe(cwd);
    expect(pane.command).toContain(fake.bin);
    // run の印は、OS によってコマンドか環境のどちらかで渡る（launch/command.ts）。
    expect([...pane.command, ...Object.entries(pane.env).map(([k, v]) => `${k}=${v}`)]).toContain(`HANGAR_RUN_ID=${r.run.id}`);
    // 外の端末のための設定は run の起動のときだけ確かめる。シェルタブでは確かめない。
    const tab = rm.openTab(r.run.id);
    expect(f.calls).toEqual([`open ${r.run.tmuxName}`, 'prepare', `open ${tab.tmuxName}`]);
    expect(f.open.get(tab.tmuxName)!.cwd).toBe(cwd);
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
    // シェルタブが自分で終わったら、監視がタブだけを閉じる。
    f.open.delete(tab.tmuxName);
    expect(rm.tick().closedTabs.map((t) => t.id)).toEqual([tab.id]);
    expect(rm.kill(r.run.id).endReason).toBe('killed');
    expect(f.open.size).toBe(0);
    expect(f.calls.at(-1)).toBe(`close ${r.run.tmuxName}`);
  });

  it('画面が自分で消えたら、監視が run を exited で閉じる', async () => {
    const f = fakePanes();
    const rm = make({ panes: f.panes });
    const r = await rm.start({ projectId: 'p1' });
    f.open.clear();
    expect(rm.tick().ended).toEqual([]);
    expect(rm.tick().ended.map((e) => [e.id, e.endReason])).toEqual([[r.run.id, 'exited']]);
  });

  it('画面を作れなかったら、run を閉じて 400 を投げる', async () => {
    const f = fakePanes();
    const rm = make({ panes: { ...f.panes, open: () => { throw new Error('no room'); } } });
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow(expect.objectContaining({ status: 400, message: 'tmux の起動に失敗しました: no room' }));
    expect(rm.listAlive().runs).toEqual([]);
  });

  it('Archived のプロジェクトで起動したら Active に戻し、Done は触らない', async () => {
    const statusOf = () => (db.prepare("select status from projects where id = 'p1'").get() as { status: string }).status;
    const rm = make({ panes: fakePanes().panes });
    db.prepare("update projects set status = 'archived' where id = 'p1'").run();
    await rm.start({ projectId: 'p1' });
    expect(statusOf()).toBe('active');
    db.prepare("update projects set status = 'done' where id = 'p1'").run();
    await rm.start({ projectId: 'p1' });
    expect(statusOf()).toBe('done');
  });

  it('起動に失敗したら、Archived のプロジェクトは Archived のまま', async () => {
    const f = fakePanes();
    const rm = make({ panes: { ...f.panes, open: () => { throw new Error('no room'); } } });
    db.prepare("update projects set status = 'archived' where id = 'p1'").run();
    await expect(rm.start({ projectId: 'p1' })).rejects.toThrow();
    expect((db.prepare("select status from projects where id = 'p1'").get() as { status: string }).status).toBe('archived');
  });

  it('観測できなかった見回りでは何も閉じない', async () => {
    const f = fakePanes();
    const rm = make({ panes: f.panes });
    const r = await rm.start({ projectId: 'p1' });
    rm.setPanes({ ...f.panes, list: () => null });
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
    expect(rm.getRun(r.run.id)!.endedAt).toBeNull();
  });

  it('transcript へ跳ぶときは、ctrl+o をキーとして、ほかを文字として送る', async () => {
    const f = fakePanes();
    const rm = make({ panes: f.panes });
    const { runId } = seedRun();
    // はじめは入力欄の画面。ctrl+o で transcript に切り替わる。
    expect(await rm.jumpToPrompt(runId, ['a', 'b'], 0, 'bottom')).toEqual({ found: true });
    expect(f.sent).toEqual([[`hangar-${runId}`, 'key', 'ctrl+o'], [`hangar-${runId}`, 'text', 'G'], [`hangar-${runId}`, 'text', '{'], [`hangar-${runId}`, 'text', '{']]);
    f.sent.length = 0;
    expect(await rm.leaveTranscript(runId)).toEqual({ left: true });
    expect(f.sent).toEqual([[`hangar-${runId}`, 'text', 'q']]);
  });
});

describe('addDirs の検査（tmux 不要）', async () => {
  it('- で始まる値は 400 で弾き、行を作らない', async () => {
    // --add-dir は可変長オプションなので、値がそのまま claude のフラグとして食われる。
    const rm = make({ tmux: null });
    await expect(rm.start({ projectId: 'p1', addDirs: ['--dangerously-skip-permissions'] })).rejects.toThrow(expect.objectContaining({ status: 400, message: '追加ディレクトリに - で始まる値は使えません: --dangerously-skip-permissions' }));
    await expect(rm.start({ projectId: 'p1', addDirs: ['-p'] })).rejects.toThrow(/追加ディレクトリ/);
    // 普通のディレクトリはここでは弾かない。先の検査に進んで tmux で止まる。
    await expect(rm.start({ projectId: 'p1', addDirs: [cwd] })).rejects.toThrow(/tmux/);
    expect(db.prepare('select count(*) c from sessions').get()).toEqual({ c: 0 });
    expect(db.prepare('select count(*) c from runs').get()).toEqual({ c: 0 });
  });
});

describe.skipIf(!TMUX)('tmux が一瞬消えたとき（tmux 上）', () => {
  it('tmuxPath の symlink が外れても、生きている run とタブを閉じない', async () => {
    // brew upgrade tmux は symlink を張り替えるので、2 秒周期の tick に十分入る。
    const link = path.join(home, 'tmux-link');
    fs.symlinkSync(TMUX!, link);
    const rm = make({ tmux: new Tmux({ tmuxPath: link, socketPath }) });
    const r = await rm.start({ projectId: 'p1' });
    const t = rm.openTab(r.run.id);

    fs.unlinkSync(link);
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
    expect(rm.recoverAtStartup()).toEqual([]);
    expect(rm.listAlive().runs.map((x) => x.id)).toEqual([r.run.id]);
    expect(rm.listAlive().tabs.map((x) => x.id)).toEqual([r.run.id, t.id]);

    // 戻ってきたら、また観測できる。tmux の上ではどちらも動き続けている。
    fs.symlinkSync(TMUX!, link);
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
    expect(tmux!.hasSession(r.run.tmuxName)).toBe(true);
    expect(tmux!.hasSession(t.tmuxName)).toBe(true);
    rm.kill(r.run.id);
    await waitFor(() => !tmux!.hasSession(r.run.tmuxName));
  });
});

describe.skipIf(!TMUX)('トークンを argv に載せない（tmux 上）', () => {
  // 64 桁の 16 進。実物のトークンと同じ形にして、ps から取得できないことを確かめる。
  const TOKEN = 'a1b2c3d4'.repeat(8);

  it('claude の argv にトークンが出ず、ps からも読めない', async () => {
    const rm = make({ token: TOKEN });
    const r = await rm.start({ projectId: 'p1' });
    const args = await launchedArgs(r.run.id);
    expect(args.join(' ')).not.toContain(TOKEN);
    expect(args.join(' ')).not.toContain('Bearer');

    const cfgPath = args[1]!;
    expectMode(cfgPath, 0o600);
    // 設定ファイルにも本体のトークンは書かない。入るのはこの run 専用の秘密だけである。
    expect(fs.readFileSync(cfgPath, 'utf8')).not.toContain(TOKEN);
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain(`Bearer ${mcpSecretFor(db, r.sessionId)}`);

    // 実際に ps で確かめる。偽の claude が動いている間に読む。
    const ps = execFileSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8' });
    expect(ps).toContain('fake-claude');
    expect(ps).not.toContain(TOKEN);

    // run が終わったら設定ファイルは残さない。
    rm.kill(r.run.id);
    expect(fs.existsSync(cfgPath)).toBe(false);
  });

  it('消し忘れた設定ファイルは、次の起動と起動時の回復で検出する', async () => {
    const rm = make({ token: TOKEN });
    const stale = path.join(home, 'mcp', '00000000-0000-7000-8000-000000000000.json');
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, '{}', { mode: 0o600 });
    const r = await rm.start({ projectId: 'p1' });
    await launchedArgs(r.run.id);
    expect(fs.existsSync(stale)).toBe(false);
    // 動いている run のものは残す。
    expect(fs.existsSync(path.join(home, 'mcp', `${r.sessionId}.json`))).toBe(true);

    fs.writeFileSync(stale, '{}', { mode: 0o600 });
    make({ token: TOKEN, tmux: null }).recoverAtStartup();
    expect(fs.existsSync(stale)).toBe(false);
  });
});

describe.skipIf(!TMUX)('run に配る秘密は、その run の入口しか開けない（tmux 上）', () => {
  // 64 桁の 16 進。実物のトークンと同じ形にする。
  const TOKEN = 'a1b2c3d4'.repeat(8);
  const rpcBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  const hdr = (secret: string) => ({ authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' });
  const mcp = () => createMcpApp({ db, deviceId: 'd', port: 4177, token: TOKEN, live: () => [], runs: { start: () => { throw new Error('not in this test'); } },
    usage: () => ({ fiveHour: null, sevenDay: null, updatedAt: null }) });

  /** --mcp-config に書かれた鍵。閉じ込められた claude が自分で読める唯一の鍵である。 */
  const credential = (cfgPath: string): string => (JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { mcpServers: { hangar: { headers: { Authorization: string } } } }).mcpServers.hangar.headers.Authorization.replace('Bearer ', '');

  it('設定ファイルの鍵は本体のトークンではなく、共通 /mcp を開けない', async () => {
    const rm = make({ token: TOKEN });
    const r = await rm.start({ projectId: 'p1' });
    const args = await launchedArgs(r.run.id);
    const got = credential(args[1]!);
    expect(got).not.toBe(TOKEN);
    expect(got).toBe(mcpSecretFor(db, r.sessionId));
    const app = mcp();
    // 自分の入口は開く。
    expect((await app.request(`/s/${r.sessionId}`, { method: 'POST', headers: hdr(got), body: rpcBody })).status).toBe(200);
    // 共通の入口は開かない。ここが開くと、他のプロジェクトのメモに書けてしまう。
    expect((await app.request('/', { method: 'POST', headers: hdr(got), body: rpcBody })).status).toBe(401);
    // /api も開かない。
    const api = new Hono();
    api.use('*', authMiddleware(TOKEN, 4177));
    api.get('/bootstrap', (c) => c.json({ ok: true }));
    expect((await api.request('/bootstrap', { headers: hdr(got) })).status).toBe(401);
  });

  it('run が終わったら秘密は無効になる', async () => {
    const rm = make({ token: TOKEN });
    const r = await rm.start({ projectId: 'p1' });
    const args = await launchedArgs(r.run.id);
    const got = credential(args[1]!);
    rm.kill(r.run.id);
    expect(mcpSecretFor(db, r.sessionId)).toBeNull();
    expect((await mcp().request(`/s/${r.sessionId}`, { method: 'POST', headers: hdr(got), body: rpcBody })).status).toBe(401);
  });

  it('消し忘れた秘密は、次の起動と起動時の回復で検出する', async () => {
    const rm = make({ token: TOKEN });
    issueMcpSecret(db, '00000000-0000-7000-8000-000000000000', 1);
    const r = await rm.start({ projectId: 'p1' });
    await launchedArgs(r.run.id);
    expect(mcpSecretFor(db, '00000000-0000-7000-8000-000000000000')).toBeNull();
    expect(mcpSecretFor(db, r.sessionId)).not.toBeNull();

    issueMcpSecret(db, '00000000-0000-7000-8000-000000000000', 1);
    make({ token: TOKEN, tmux: null }).recoverAtStartup();
    expect(mcpSecretFor(db, '00000000-0000-7000-8000-000000000000')).toBeNull();
  });
});

describe('区切りを付けたセッションを止める（tmux 不要）', () => {
  /** シェルのタブの tmux セッションだけが残っている偽の tmux。Claude のセッションは落とせたことになる。 */
  const tmuxWithoutRun = () => fakeTmux({ status: 0, stdout: 'hangar-r1-t1\n' });

  it('落とせたことを tmux で確かめてから、run を parked で終わらせる。シェルのタブは残す', () => {
    const { runId, sessionId, tabId } = seedRun();
    addTranscript(sessionId);
    const rm = make({ tmux: tmuxWithoutRun() });
    const ended: RunDto[] = [];
    rm.on({ runEnded: (r) => ended.push(r) });
    expect(rm.park(sessionId)).toBe(true);
    expect(ended.map((r) => [r.id, r.endReason])).toEqual([[runId, 'parked']]);
    expect(rm.getRun(runId)!.endedAt).not.toBeNull();
    // kill と違い、タブは閉じない。動かしていたサーバなどを黙って落とさない。
    expect(rm.getTab(tabId)).not.toBeNull();
    expect(rm.tick()).toEqual({ ended: [], closedTabs: [] });
  });

  it('tmux が無ければ何もしない。止められていないのに run を閉じると、動いている claude を見失う', () => {
    const { runId, sessionId } = seedRun();
    addTranscript(sessionId);
    const rm = make({ tmux: null });
    expect(rm.park(sessionId)).toBe(false);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
  });

  it('tmux を呼べなかったときは run を閉じず、次の見回りで消えたのを見てから parked で閉じる', () => {
    const { runId, sessionId } = seedRun();
    addTranscript(sessionId);
    const rm = make({ tmux: fakeTmux({ status: 1, stderr: 'lost server\n' }) });
    expect(rm.park(sessionId)).toBe(true);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
    rm.setPanes(tmuxPaneOps(tmuxWithoutRun()));
    expect(rm.tick().ended.map((r) => [r.id, r.endReason])).toEqual([[runId, 'parked']]);
  });

  it('落としたはずのセッションが残っていたら、run は閉じない。後で自分で終わったら exited にする', () => {
    const { runId, sessionId } = seedRun();
    addTranscript(sessionId);
    const rm = make({ tmux: fakeTmux({ status: 0, stdout: 'hangar-r1\nhangar-r1-t1\n' }) });
    expect(rm.park(sessionId)).toBe(true);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
    expect(rm.tick().ended).toEqual([]);
    rm.setPanes(tmuxPaneOps(tmuxWithoutRun()));
    rm.tick();
    expect(rm.tick().ended.map((r) => [r.id, r.endReason])).toEqual([[runId, 'exited']]);
  });

  it('止めるものが無ければ偽を返し、何も終わらせない', () => {
    const { sessionId } = seedRun({ endedAt: 5 });
    const rm = make({ tmux: tmuxWithoutRun() });
    const ended: RunDto[] = [];
    rm.on({ runEnded: (r) => ended.push(r) });
    expect(rm.park(sessionId)).toBe(false);
    expect(rm.park('nope')).toBe(false);
    expect(ended).toEqual([]);
  });

  it('他の端末の run は止めない', () => {
    const { runId, sessionId } = seedRun();
    const row = db.prepare('select * from runs where id = ?').get(runId) as Record<string, unknown>;
    upsertShared(db, 'runs', { ...row, device_id: 'other' }, 'other');
    const rm = make({ tmux: tmuxWithoutRun() });
    expect(rm.park(sessionId)).toBe(false);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
  });

  it('hangar の run が無いバックグラウンドのセッションは、本体を claude stop で止める', () => {
    const id = seedOldSession();
    const live = [liveEntry({ status: 'idle', background: { jobId: 'abcd1234' } })];
    const f = fakeProcs(live);
    const rm = make({ tmux: null, live: () => live, procs: f.procs });
    expect(rm.park(id)).toBe(true);
    expect(f.calls.claude).toEqual([{ args: ['stop', 'abcd1234'], cwd }]);
  });

  it('外のターミナルで動く claude（run もバックグラウンドの id も無い）は止めない', () => {
    const id = seedOldSession();
    const live = [liveEntry({ status: 'idle' })];
    const f = fakeProcs(live);
    const rm = make({ tmux: tmuxWithoutRun(), live: () => live, procs: f.procs });
    expect(rm.park(id)).toBe(false);
    expect(f.calls.claude).toEqual([]);
    expect(f.calls.terminate).toEqual([]);
  });
});

describe.skipIf(!TMUX)('区切りを付けたセッションを止める（tmux 上）', () => {
  it('Claude の tmux セッションだけを落とし、シェルのタブの tmux セッションは残す', async () => {
    const rm = make();
    const r = await rm.start({ projectId: 'p1' });
    await launchedArgs(r.run.id);
    addTranscript(r.sessionId);
    const t1 = rm.openTab(r.run.id);
    expect(rm.park(r.sessionId)).toBe(true);
    await waitFor(() => !tmux!.hasSession(r.run.tmuxName));
    expect(tmux!.hasSession(t1.tmuxName)).toBe(true);
    expect(rm.getRun(r.run.id)!.endReason).toBe('parked');
    // 終わった run でも、開いたシェルのタブがあれば一覧に残る。
    expect(rm.listAlive().tabs.map((t) => t.id)).toContain(t1.id);
    rm.closeTab(t1.id);
  });
});

describe.skipIf(!TMUX)('アカウント', () => {
  let userHome: string;
  let accounts: AccountStore;
  const envOf = async (runId: string) => {
    await launchedArgs(runId);
    // 偽の claude は起動のたびに 1 行を足すので、最後の行がこの run のものである。
    return fs.readFileSync(fake.envFile, 'utf8').trimEnd().split('\n').at(-1) + '\n';
  };
  beforeEach(() => {
    userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rm-user-'));
    fake = writeFakeClaude(home, { recordEnv: ['CLAUDE_CONFIG_DIR'] });
    accounts = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
  });
  afterEach(() => fs.rmSync(userHome, { recursive: true, force: true }));
  const params = (runId: string) => JSON.parse((db.prepare('select launch_params from runs where id = ?').get(runId) as { launch_params: string }).launch_params) as { account?: string };

  it('最初のアカウントでは CLAUDE_CONFIG_DIR を足さず、run に primary と残す', async () => {
    const r = await make({ accounts }).start({ projectId: 'p1' });
    expect(await envOf(r.run.id)).toBe('CLAUDE_CONFIG_DIR=\n');
    expect(params(r.run.id).account).toBe('primary');
  });

  it('アカウントを指定すると、ディレクトリのリンクを張ってから、そのディレクトリで起動する', async () => {
    const a = accounts.add({ name: '大学' });
    const r = await make({ accounts }).start({ projectId: 'p1', account: a.id });
    expect(await envOf(r.run.id)).toBe(`CLAUDE_CONFIG_DIR=${a.dir}\n`);
    expect(fs.readlinkSync(path.join(a.dir, 'projects'))).toBe(path.join(claudeDir, 'projects'));
    expect(params(r.run.id).account).toBe(a.id);
  });

  it('指定が無ければ、いまのアカウントで起動する', async () => {
    const a = accounts.add({ name: '大学' });
    accounts.setCurrent(a.id);
    const r = await make({ accounts }).start({ projectId: 'p1' });
    expect(await envOf(r.run.id)).toBe(`CLAUDE_CONFIG_DIR=${a.dir}\n`);
  });

  describe('Remote Control の門に渡るアカウントと環境', () => {
    type Ask = { account: string | null; configDir: string | undefined };
    const gate = (asked: Ask[], allow = true) => ({ remoteControl: ({ account, env }: { account: { id: string } | null; env: Record<string, string | undefined> }) => { asked.push({ account: account?.id ?? null, configDir: env.CLAUDE_CONFIG_DIR }); return allow; } });

    it('2 つ目のアカウントで起動すると、そのアカウントとディレクトリが門に渡り、--remote-control が付く', async () => {
      const a = accounts.add({ name: '大学' });
      const asked: Ask[] = [];
      const rm = make({ accounts, ...gate(asked) });
      const r = await rm.start({ projectId: 'p1', account: a.id });
      expect(asked).toEqual([{ account: a.id, configDir: a.dir }]);
      expect(await launchedArgs(r.run.id)).toContain('--remote-control');
      rm.kill(r.run.id);
    });

    it('再開は前に使ったアカウントで判定する', async () => {
      const a = accounts.add({ name: '大学' });
      const asked: Ask[] = [];
      const rm = make({ accounts, ...gate(asked) });
      const r = await rm.start({ projectId: 'p1', account: a.id });
      await launchedArgs(r.run.id);
      addTranscript(r.sessionId);
      rm.kill(r.run.id);
      await waitFor(() => !tmux!.hasSession(r.run.tmuxName));
      rm.tick();
      asked.length = 0;
      const again = rm.resume(r.sessionId);
      expect(asked).toEqual([{ account: a.id, configDir: a.dir }]);
      await launchedArgs(again.run.id);
      rm.kill(again.run.id);
    });

    it('利用者が自分で付けた登録済みのディレクトリは、そのアカウントとして判定する', async () => {
      const a = accounts.add({ name: '大学' });
      const asked: Ask[] = [];
      const rm = make({ accounts, ...gate(asked) });
      const r = rm.startFromTerminal(fromTerminal(cwd, [], { CLAUDE_CONFIG_DIR: a.dir }));
      expect(asked).toEqual([{ account: a.id, configDir: a.dir }]);
      expect(await launchedArgs(r.run.id)).toContain('--remote-control');
      rm.kill(r.run.id);
    });

    it('利用者が自分で付けた未登録のディレクトリは、認証を知れないので門を通さず、付けない', async () => {
      const asked: Ask[] = [];
      const rm = make({ accounts, ...gate(asked) });
      const r = rm.startFromTerminal(fromTerminal(cwd, [], { CLAUDE_CONFIG_DIR: path.join(userHome, 'unregistered') }));
      expect(asked).toEqual([]);
      expect(await launchedArgs(r.run.id)).not.toContain('--remote-control');
      rm.kill(r.run.id);
    });

    it('利用者がターミナルで付けた --remote-control と --rc があれば、門を通さず足さない', async () => {
      for (const flag of ['--remote-control', '--rc', '--remote-control=mine', '--rc=mine']) {
        const asked: Ask[] = [];
        const rm = make({ accounts, ...gate(asked) });
        const r = rm.startFromTerminal(fromTerminal(cwd, [flag]));
        const args = await launchedArgs(r.run.id);
        expect([flag, asked.length]).toEqual([flag, 0]);
        // 利用者が付けた 1 つだけで、hangar は足していない。
        expect([flag, args.filter((x) => x.startsWith('--remote-control') || x.startsWith('--rc')).length]).toEqual([flag, 1]);
        rm.kill(r.run.id);
      }
      // 対照：付けていなければ門を通り、足される。
      const asked: Ask[] = [];
      const rm = make({ accounts, ...gate(asked) });
      const r = rm.startFromTerminal(fromTerminal(cwd, []));
      expect(asked.length).toBe(1);
      expect(await launchedArgs(r.run.id)).toContain('--remote-control');
      rm.kill(r.run.id);
    });

    it('再開に渡された利用者の引数に -p、--print、--rc、--remote-control があれば、門を通さず足さない（-p と --print はターミナルの入口が先に断るので、ここは念のための守り）', async () => {
      const first = make({ accounts });
      const r0 = await first.start({ projectId: 'p1' });
      await launchedArgs(r0.run.id);
      addTranscript(r0.sessionId);
      first.kill(r0.run.id);
      await waitFor(() => !tmux!.hasSession(r0.run.tmuxName));
      first.tick();
      for (const flag of ['-p', '--print', '--rc', '--remote-control']) {
        const asked: Ask[] = [];
        const rm = make({ accounts, ...gate(asked) });
        const r = rm.resume(r0.sessionId, { args: [flag] });
        const args = await launchedArgs(r.run.id);
        expect([flag, asked.length]).toEqual([flag, 0]);
        expect([flag, args.filter((x) => x === '--remote-control').length]).toEqual([flag, flag === '--remote-control' ? 1 : 0]);
        rm.kill(r.run.id);
        await waitFor(() => !tmux!.hasSession(r.run.tmuxName));
        rm.tick();
      }
      // 対照：引数が無ければ門を通り、足される。
      const asked: Ask[] = [];
      const rm = make({ accounts, ...gate(asked) });
      const r = rm.resume(r0.sessionId);
      expect(asked.length).toBe(1);
      expect(await launchedArgs(r.run.id)).toContain('--remote-control');
      rm.kill(r.run.id);
    });
  });

  it('知らないアカウントは 400 で断り、セッションの行を作らない', async () => {
    const before = (db.prepare('select count(*) n from sessions').get() as { n: number }).n;
    await expect(make({ accounts }).start({ projectId: 'p1', account: 'nope' })).rejects.toThrow('アカウントが見つかりません');
    expect((db.prepare('select count(*) n from sessions').get() as { n: number }).n).toBe(before);
  });

  it('リンクの場所に実ファイルがあれば 400 で断り、ファイルは残す', async () => {
    const a = accounts.add({ name: '大学' });
    fs.mkdirSync(a.dir);
    fs.mkdirSync(path.join(a.dir, 'projects'));
    const before = (db.prepare('select count(*) n from sessions').get() as { n: number }).n;
    await expect(make({ accounts }).start({ projectId: 'p1', account: a.id })).rejects.toThrow('設定ディレクトリの projects が共有のリンクではありません');
    expect(fs.lstatSync(path.join(a.dir, 'projects')).isDirectory()).toBe(true);
    expect((db.prepare('select count(*) n from sessions').get() as { n: number }).n).toBe(before);
  });

  it('再開は最後に動かしたアカウントで起動する。消えたアカウントは最初のアカウントに落とす', async () => {
    const a = accounts.add({ name: '大学' });
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1', account: a.id });
    await envOf(first.run.id);
    // 本文の無い start は閉じるときにセッションの行ごと消えるので、先に本文があることにする。
    addTranscript(first.sessionId);
    m.kill(first.run.id);
    expect(accountFor(accounts, first.sessionId)).toBe(a.id);
    const again = m.resume(first.sessionId);
    expect(await envOf(again.run.id)).toBe(`CLAUDE_CONFIG_DIR=${a.dir}\n`);
    m.kill(again.run.id);
    accounts.remove(a.id);
    expect(accountFor(accounts, first.sessionId)).toBe('primary');
  });

  it('ターミナルから：CLAUDE_CONFIG_DIR が無ければいまのアカウント、登録済みのディレクトリならそのアカウント、未登録ならそのまま渡して記録しない', async () => {
    const a = accounts.add({ name: '大学' });
    const b = accounts.add({ name: '個人' });
    accounts.setCurrent(a.id);
    // run の tmux 名は uuid の先頭 8 桁で、約 65 秒の刻みで重なる。生きたままだと次の起動が断られるので、確かめたら止める。
    const m = make({ accounts });
    const r1 = m.startFromTerminal(fromTerminal(cwd, [], { PATH: process.env.PATH ?? '' }));
    expect(await envOf(r1.run.id)).toBe(`CLAUDE_CONFIG_DIR=${a.dir}\n`);
    expect(params(r1.run.id).account).toBe(a.id);
    m.kill(r1.run.id);
    const r2 = m.startFromTerminal(fromTerminal(cwd, [], { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: b.dir + '/' }));
    expect(await envOf(r2.run.id)).toBe(`CLAUDE_CONFIG_DIR=${b.dir}/\n`);
    expect(params(r2.run.id).account).toBe(b.id);
    m.kill(r2.run.id);
    const r3 = m.startFromTerminal(fromTerminal(cwd, [], { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: '/elsewhere' }));
    expect(await envOf(r3.run.id)).toBe('CLAUDE_CONFIG_DIR=/elsewhere\n');
    expect(params(r3.run.id).account).toBeUndefined();
  });

  it('ターミナルから再開するとき、未登録のディレクトリを付けたら、最後のアカウントを記録しない', async () => {
    const a = accounts.add({ name: '大学' });
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1', account: a.id });
    await envOf(first.run.id);
    // 本文の無い start は閉じるときにセッションの行ごと消えるので、先に本文があることにする。
    addTranscript(first.sessionId);
    m.kill(first.run.id);
    const uuid = (db.prepare('select provider_session_id p from sessions where id = ?').get(first.sessionId) as { p: string }).p;
    const r = m.startFromTerminal(fromTerminal(cwd, ['-r', uuid], { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: '/elsewhere' }));
    expect(await envOf(r.run.id)).toBe('CLAUDE_CONFIG_DIR=/elsewhere\n');
    expect(params(r.run.id).account).toBeUndefined();
  });

  it('フォークは、最後に動かしたアカウントのディレクトリのリンクが壊れていれば 400 で断り、セッションの行を作らない', async () => {
    const a = accounts.add({ name: '大学' });
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1', account: a.id });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    m.kill(first.run.id);
    // リンクを実ディレクトリに置き換えて壊す。
    fs.rmSync(path.join(a.dir, 'projects'));
    fs.mkdirSync(path.join(a.dir, 'projects'));
    const before = (db.prepare('select count(*) n from sessions').get() as { n: number }).n;
    expect(() => m.fork(first.sessionId)).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('設定ディレクトリの projects が共有のリンクではありません') }));
    expect((db.prepare('select count(*) n from sessions').get() as { n: number }).n).toBe(before);
  });

  it('attach は、そのセッションを最後に動かしたアカウントを引き継ぎ、そのディレクトリで claude attach を起動する', async () => {
    const a = accounts.add({ name: '大学' });
    const m0 = make({ accounts });
    const first = await m0.start({ projectId: 'p1', account: a.id });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    m0.kill(first.run.id);
    const uuid = (db.prepare('select provider_session_id p from sessions where id = ?').get(first.sessionId) as { p: string }).p;
    const live = [{ sessionId: uuid, status: 'idle' as const, name: null, nameSource: null, cwd, pid: 777, background: { jobId: 'abcd1234' } }];
    const m = make({ accounts, live: () => live });
    const r = m.attach(first.sessionId);
    expect(r.run.kind).toBe('resume');
    expect(await envOf(r.run.id)).toBe(`CLAUDE_CONFIG_DIR=${a.dir}\n`);
    expect(params(r.run.id).account).toBe(a.id);
    expect(accountFor(accounts, first.sessionId)).toBe(a.id);
  });

  it('ターミナルから新規：いまのアカウントのリンクが壊れていれば 400 で断り、セッションの行を作らない', () => {
    const a = accounts.add({ name: '大学' });
    accounts.setCurrent(a.id);
    fs.mkdirSync(path.join(a.dir, 'projects'), { recursive: true });
    const before = (db.prepare('select count(*) n from sessions').get() as { n: number }).n;
    expect(() => make({ accounts }).startFromTerminal(fromTerminal(cwd, [], { PATH: process.env.PATH ?? '' }))).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('設定ディレクトリの projects が共有のリンクではありません') }));
    expect((db.prepare('select count(*) n from sessions').get() as { n: number }).n).toBe(before);
  });

  it('ターミナルの CLAUDE_CONFIG_DIR が空文字なら、付けていないものとして、いまのアカウントのディレクトリで起動する', async () => {
    const a = accounts.add({ name: '大学' });
    accounts.setCurrent(a.id);
    const r = make({ accounts }).startFromTerminal(fromTerminal(cwd, [], { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: '' }));
    expect(await envOf(r.run.id)).toBe(`CLAUDE_CONFIG_DIR=${a.dir}\n`);
    expect(params(r.run.id).account).toBe(a.id);
  });

  const endedAt = (runId: string) => (db.prepare('select ended_at from runs where id = ?').get(runId) as { ended_at: number | null }).ended_at;
  const endReason = (runId: string) => (db.prepare('select end_reason from runs where id = ?').get(runId) as { end_reason: string }).end_reason;

  it('switchAccount：動いているセッションを止め、同じ会話を別のアカウントで再開する', async () => {
    const a = accounts.add({ name: '大学' });
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    // 本文の無い start は止めるときにセッションの行ごと消えるので、先に本文があることにする。
    addTranscript(first.sessionId);
    const next = await m.switchAccount(first.sessionId, a.id);
    expect(next.sessionId).toBe(first.sessionId);
    expect(next.run.id).not.toBe(first.run.id);
    expect(endReason(first.run.id)).toBe('killed');
    expect(await envOf(next.run.id)).toBe(`CLAUDE_CONFIG_DIR=${a.dir}\n`);
    expect(accountFor(accounts, first.sessionId)).toBe(a.id);
    const args = readArgs(fake.argsFile);
    expect(args[args.indexOf('-r') + 1]).toBe((db.prepare('select provider_session_id p from sessions where id = ?').get(first.sessionId) as { p: string }).p);
  });

  it('switchAccount：止まっているセッションは、そのまま別のアカウントで再開する', async () => {
    const a = accounts.add({ name: '大学' });
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    m.kill(first.run.id);
    const next = await m.switchAccount(first.sessionId, a.id);
    expect(await envOf(next.run.id)).toBe(`CLAUDE_CONFIG_DIR=${a.dir}\n`);
  });

  it('switchAccount：知らないアカウントは、セッションを止める前に 400 で断る', async () => {
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    await expect(m.switchAccount(first.sessionId, 'nope')).rejects.toThrow(expect.objectContaining({ status: 400, message: 'アカウントが見つかりません' }));
    expect(endedAt(first.run.id)).toBeNull();
  });

  it('switchAccount：リンクが壊れているアカウントも、止める前に断る', async () => {
    const a = accounts.add({ name: '大学' });
    fs.mkdirSync(a.dir);
    fs.writeFileSync(path.join(a.dir, 'projects'), 'x');
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    await expect(m.switchAccount(first.sessionId, a.id)).rejects.toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('共有のリンクではありません') }));
    expect(endedAt(first.run.id)).toBeNull();
  });

  it('switchAccount：止めたあともレジストリに残り続けたら 409 で断る。元の run は閉じたまま', async () => {
    const a = accounts.add({ name: '大学' });
    let slept = 0;
    const m = make({ accounts, isLive: () => true, sleep: async (ms) => { slept += ms; } });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    await expect(m.switchAccount(first.sessionId, a.id)).rejects.toThrow(expect.objectContaining({ status: 409, message: expect.stringContaining('直前の Claude Code がまだ終了していません') }));
    expect(slept).toBeGreaterThanOrEqual(5000);
    expect(endReason(first.run.id)).toBe('killed');
  });

  it('switchAccount：同じアカウントへの切り替えは 409 で断り、何も止めない', async () => {
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    await expect(m.switchAccount(first.sessionId, 'primary')).rejects.toThrow(expect.objectContaining({ status: 409, message: 'このセッションはすでにそのアカウントで実行中です' }));
    expect(endedAt(first.run.id)).toBeNull();
  });

  it('switchAccount：本文のまだ無いセッションは、止める前に 400 で断る。run もセッションの行も残る', async () => {
    const a = accounts.add({ name: '大学' });
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    await expect(m.switchAccount(first.sessionId, a.id)).rejects.toThrow(expect.objectContaining({ status: 400, message: 'このセッションにはまだトランスクリプトがありません。そのアカウントで新しいセッションを開始してください' }));
    expect(endedAt(first.run.id)).toBeNull();
    expect(db.prepare('select 1 from sessions where id = ?').get(first.sessionId)).toBeTruthy();
  });

  it('switchAccount：作業ディレクトリが消えていれば、止める前に 400 で断る', async () => {
    const a = accounts.add({ name: '大学' });
    const m = make({ accounts });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    fs.rmSync(cwd, { recursive: true, force: true });
    // 確かめは再開と同じ cwd で行うので、断る文も再開と同じ（プロジェクトの場所がこの PC に無い）になる。
    await expect(m.switchAccount(first.sessionId, a.id)).rejects.toThrow(expect.objectContaining({ status: 400, message: 'プロジェクトのディレクトリがこの PC で見つかりません' }));
    expect(endedAt(first.run.id)).toBeNull();
  });

  it('switchAccount：hangar の run が無いのにレジストリに残っていれば、待たずに「hangar の外で実行中」と 409 で断る', async () => {
    const a = accounts.add({ name: '大学' });
    let slept = 0;
    const m = make({ accounts, isLive: () => true, sleep: async (ms) => { slept += ms; } });
    const first = await m.start({ projectId: 'p1' });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    m.kill(first.run.id);
    await expect(m.switchAccount(first.sessionId, a.id)).rejects.toThrow(expect.objectContaining({ status: 409, message: 'このセッションは hangar の外部で実行中です' }));
    expect(slept).toBe(0);
  });

  it('switchAccount：バックグラウンドのサービスが持つセッションは、何も止めずに 409 で断る', async () => {
    const a = accounts.add({ name: '大学' });
    const m0 = make({ accounts });
    const first = await m0.start({ projectId: 'p1' });
    await envOf(first.run.id);
    addTranscript(first.sessionId);
    const uuid = (db.prepare('select provider_session_id p from sessions where id = ?').get(first.sessionId) as { p: string }).p;
    const live = [{ sessionId: uuid, status: 'idle' as const, name: null, nameSource: null, cwd, pid: 777, background: { jobId: 'abcd1234' } }];
    const message = 'バックグラウンドセッションはアカウントを切り替えられません。停止してから、そのアカウントで再開してください';
    // hangar の run（claude attach）が動いているとき。
    const m = make({ accounts, live: () => live });
    await expect(m.switchAccount(first.sessionId, a.id)).rejects.toThrow(expect.objectContaining({ status: 409, message }));
    expect(endedAt(first.run.id)).toBeNull();
    // hangar の run が無いとき（サービスだけが動いている）も、同じ文言で断る。
    m.kill(first.run.id);
    const killedAt = endedAt(first.run.id);
    await expect(m.switchAccount(first.sessionId, a.id)).rejects.toThrow(expect.objectContaining({ status: 409, message }));
    expect(endedAt(first.run.id)).toBe(killedAt);
  });

  it('accounts を渡さない RunManager は今までどおり動く', async () => {
    const r = await make().start({ projectId: 'p1' });
    expect(await envOf(r.run.id)).toBe('CLAUDE_CONFIG_DIR=\n');
    expect(params(r.run.id).account).toBeUndefined();
  });
});

// 設定の tmux のパス（Windows は psmux）が指すものが、起動の前に実在して実行できるかを確かめる。
// 指したファイルが消えていると、引き取りは外の claude を止めたあとで再開に失敗し、元の会話が止まったまま残る。
describe('tmux のパスの実物を起動の前に確かめる（tmux 不要）', () => {
  /** 開いた名前だけを覚える偽の画面。tmux は起動しない。 */
  const stubPanes = () => {
    const opened: string[] = [];
    const panes: PaneOps = { open: (o) => { opened.push(o.name); }, close: () => {}, list: () => [], capture: () => '', sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {} };
    return { panes, opened };
  };
  const label = /「tmux のパス」/;
  it('引き取りは、ファイルが無ければ外の claude を止める前に断る', async () => {
    const id = seedOldSession();
    const live = [liveEntry()];
    const f = fakeProcs(live);
    const p = stubPanes();
    const rm = make({ panes: p.panes, live: () => live, procs: f.procs, muxPath: () => path.join(home, 'gone', 'tmux') });
    await expect(rm.adopt(id)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(label) });
    expect(f.calls.terminate).toEqual([]);
    expect(p.opened).toEqual([]);
  });
  it('再開も同じ判定で断る。ディレクトリ、実行できないファイル、PATH に無い名前も断る', () => {
    const id = seedOldSession();
    const p = stubPanes();
    const dir = path.join(home, 'muxdir');
    fs.mkdirSync(dir, { recursive: true });
    const plain = path.join(home, process.platform === 'win32' ? 'plain.txt' : 'plain');
    fs.writeFileSync(plain, '', { mode: 0o644 });
    for (const bad of [path.join(home, 'gone', 'tmux'), dir, plain, 'no-such-mux-xyz']) {
      expect(() => make({ panes: p.panes, muxPath: () => bad }).resume(id)).toThrow(expect.objectContaining({ status: 400, message: expect.stringMatching(label) }));
    }
    expect(p.opened).toEqual([]);
  });
  it('実在して実行できるパスなら、そのまま起動する', () => {
    const id = seedOldSession();
    const p = stubPanes();
    // Windows は拡張子で実行できるかを見るので、偽の claude（拡張子なし）ではなく、OS ごとの偽のツールを置く。
    const mux = writeFakeTool(path.join(home, 'muxbin'), 'tmux', { sh: '', cmd: '' });
    const r = make({ panes: p.panes, muxPath: () => mux }).resume(id);
    expect(p.opened).toEqual([r.run.tmuxName]);
  });
});

describe('ほかの PC で進めた会話の再開とフォーク（tmux 不要）', () => {
  /** 開いたペインの作業ディレクトリとコマンドを覚える偽の画面。 */
  const capturing = () => {
    const opened: { cwd: string; command: string[]; env?: Record<string, string> }[] = [];
    const panes: PaneOps = { open: (o) => { opened.push({ cwd: o.cwd, command: o.command, env: o.env }); }, close: () => {}, list: () => [], capture: () => '', sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {} };
    return { panes, opened };
  };
  // 引き継ぎの段で長くなった起動は、引数をファイルで包みに渡す（launch/command.ts の ARGV_INLINE_MAX）。そのときはファイルから読む。
  // 場所は、macOS と Linux では起動コマンドの env に、Windows ではセッションの環境に入る。
  const promptOf = (o: { command: string[]; env?: Record<string, string> }) => {
    const file = o.env?.HANGAR_ARGV_FILE ?? o.command.find((a) => a.startsWith('HANGAR_ARGV_FILE='))?.slice('HANGAR_ARGV_FILE='.length);
    const argv = file ? readArgs(file) : o.command;
    return argv[argv.indexOf('--append-system-prompt') + 1]!;
  };
  /** work-pc（Windows）で作って動かした会話。この PC（d）の場所は cwd である。 */
  const seedRemote = () => {
    upsertShared(db, 'devices', { id: 'd', name: 'this-mac', platform: 'darwin', last_seen_at: 1 }, 'd');
    upsertShared(db, 'devices', { id: 'win', name: 'work-pc', platform: 'win32', last_seen_at: 1 }, 'win');
    upsertShared(db, 'project_roots', { id: 'pr-win', project_id: 'p1', device_id: 'win', path: 'D:\\src\\alpha', resolved: 1 }, 'win');
    upsertShared(db, 'sessions', { id: 'sw', provider: 'claude-code', provider_session_id: 'u-win', cwd: 'D:\\src\\alpha\\pkg', home_device: 'win', project_id: 'p1', last_activity_at: 5 }, 'win');
    upsertShared(db, 'runs', { id: 'rw', session_id: 'sw', device_id: 'win', kind: 'start', tmux_name: 'x', pid: null, launch_params: '{}', started_at: 1, ended_at: 2, end_reason: 'exited', heartbeat_at: 2 }, 'win');
    db.prepare('insert into transcript_files (path, session_id, agent_id, size, mtime, indexed_bytes, indexer_version, device_id) values (?,?,?,?,?,?,?,?)').run('/x/u-win.jsonl', 'sw', null, 10, 1, 10, 1, 'win');
    fs.mkdirSync(path.join(cwd, 'pkg'));
    return 'sw';
  };

  it('resume は前の PC のパスをこの PC の場所に読み替えて起動し、引き継ぎの段を足す。共有の行の cwd は書き換えない', () => {
    const id = seedRemote();
    const p = capturing();
    make({ panes: p.panes }).resume(id);
    expect(p.opened[0]!.cwd).toBe(path.join(cwd, 'pkg'));
    const prompt = promptOf(p.opened[0]!);
    expect(prompt).toContain(`この会話は work-pc（Windows）で`);
    expect(prompt).toContain(`現在は this-mac（macOS）の ${path.join(cwd, 'pkg')} で続けています。`);
    expect(prompt).toContain(`プロジェクト：alpha（${path.join(cwd, 'pkg')}）`);
    expect(prompt).toContain('このプロジェクトは 2 台の PC で使っています。');
    expect((db.prepare('select cwd from sessions where id = ?').get(id) as { cwd: string }).cwd).toBe('D:\\src\\alpha\\pkg');
  });

  it('この PC で 1 度動いた後の resume には、引き継ぎの段を足さない', () => {
    const id = seedRemote();
    const first = capturing();
    const rm = make({ panes: first.panes, now: () => 10 });
    const r = rm.resume(id);
    rm.kill(r.run.id);
    const again = capturing();
    make({ panes: again.panes, now: () => 20 }).resume(id);
    expect(promptOf(again.opened[0]!)).not.toContain('この会話は work-pc');
    expect(promptOf(again.opened[0]!)).toContain('このプロジェクトは 2 台の PC で使っています。');
  });

  it('fork は読み替えた cwd で新しい行を作り、引き継ぎは元の会話で決める', () => {
    const id = seedRemote();
    const p = capturing();
    const f = make({ panes: p.panes }).fork(id);
    expect(p.opened[0]!.cwd).toBe(path.join(cwd, 'pkg'));
    expect((db.prepare('select cwd from sessions where id = ?').get(f.sessionId) as { cwd: string }).cwd).toBe(path.join(cwd, 'pkg'));
    expect(promptOf(p.opened[0]!)).toContain('この会話は work-pc（Windows）で');
  });

  it('移した会話をフォークすると、新しい会話にも移した印を写す。起動する場所は元の cwd の読み替えのまま', () => {
    const id = seedRemote();
    upsertShared(db, 'projects', { id: 'p2', name: 'docs', status: 'active', is_scratch: 0 }, 'd');
    moveSession(db, 'd', id, 'p2');
    const p = capturing();
    const f = make({ panes: p.panes }).fork(id);
    expect(p.opened[0]!.cwd).toBe(path.join(cwd, 'pkg'));
    expect(db.prepare('select project_id from session_states where session_id = ?').get(f.sessionId)).toEqual({ project_id: 'p2' });
    expect(db.prepare('select project_id from sessions where id = ?').get(f.sessionId)).toEqual({ project_id: 'p2' });
    // 索引の自動の振り分けが cwd から元のプロジェクトへ戻そうとしても、移した先のまま。
    assignSessions(db, 'd');
    expect(db.prepare('select project_id from sessions where id = ?').get(f.sessionId)).toEqual({ project_id: 'p2' });
  });

  it('移していない会話のフォークは、移した印を作らない', () => {
    const id = seedRemote();
    const f = make({ panes: capturing().panes }).fork(id);
    expect(db.prepare('select project_id from session_states where session_id = ?').get(f.sessionId)).toBeUndefined();
  });

  it('この PC に場所が無ければ、行も run も作らずに場所が無いと断る', () => {
    const id = seedRemote();
    db.prepare("update project_roots set deleted_at = 9 where id = 'pr1'").run();
    const p = capturing();
    const rm = make({ panes: p.panes });
    expect(() => rm.resume(id)).toThrow(expect.objectContaining({ status: 400, message: 'プロジェクトのディレクトリがこの PC で見つかりません' }));
    expect(() => rm.resumeCwdOf(id)).toThrow(expect.objectContaining({ status: 400 }));
    expect(rm.resumeCwdOf('nope')).toBeNull();
    expect(() => rm.fork(id)).toThrow(expect.objectContaining({ status: 400 }));
    expect(p.opened).toEqual([]);
    expect(db.prepare('select count(*) c from runs').get()).toEqual({ c: 1 });
  });

  it('この PC で作った会話は、今までどおり sessions.cwd で起動し、段を足さない', () => {
    const id = seedOldSession();
    const p = capturing();
    make({ panes: p.panes }).resume(id);
    expect(p.opened[0]!.cwd).toBe(cwd);
    expect(promptOf(p.opened[0]!)).not.toContain('この会話は');
    expect(promptOf(p.opened[0]!)).not.toContain('台の PC');
  });
});

describe('一覧から一瞬抜けた run（tmux 不要、issue #258）', () => {
  /** 一覧に出す名前を試験から変えられる偽の画面。 */
  function listedPanes(initial: string[] = []) {
    const names = new Set(initial);
    const panes: PaneOps = { open: () => {}, close: (n) => { names.delete(n); }, list: () => [...names], capture: () => '', sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {} };
    return { panes, names };
  }
  /** 再開の run を 1 つ置く。新規の run は、閉じるときに本文の無いセッションごと片付くので使わない。 */
  function seed(o: { id?: string; pid?: number | null; endReason?: 'exited' | 'lost' | 'killed' | 'parked' | null; startedAt?: number; sessionId?: string } = {}): { runId: string; sessionId: string; tmuxName: string; uuid: string } {
    const id = o.id ?? '1';
    const sessionId = o.sessionId ?? `s${id}`;
    const uuid = `u-${sessionId}`;
    if (!db.prepare('select id from sessions where id = ?').get(sessionId)) upsertShared(db, 'sessions', { id: sessionId, provider: 'claude-code', provider_session_id: uuid, cwd, home_device: 'd' }, 'd');
    const ended = o.endReason ? 50 : null;
    upsertShared(db, 'runs', { id: `r${id}`, session_id: sessionId, device_id: 'd', kind: 'resume', tmux_name: `hangar-${id}`, pid: o.pid ?? null, launch_params: '{}', started_at: o.startedAt ?? 1, ended_at: ended, end_reason: o.endReason ?? null, heartbeat_at: 1 }, 'd');
    return { runId: `r${id}`, sessionId, tmuxName: `hangar-${id}`, uuid };
  }
  const liveOf = (uuid: string, pid: number): LiveSession => ({ sessionId: uuid, status: 'busy', name: null, nameSource: null, cwd, pid });

  it('一覧から 1 回抜けただけでは閉じず、続けて 2 回抜けたら exited で閉じる', () => {
    const { runId } = seed();
    const f = listedPanes();
    const rm = make({ panes: f.panes });
    expect(rm.tick().ended).toEqual([]);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
    expect(rm.tick().ended.map((r) => [r.id, r.endReason])).toEqual([[runId, 'exited']]);
  });

  it('抜けた次の一覧に戻れば数え直す', () => {
    const { runId, tmuxName } = seed();
    const f = listedPanes();
    const rm = make({ panes: f.panes });
    expect(rm.tick().ended).toEqual([]);
    f.names.add(tmuxName);
    expect(rm.tick().ended).toEqual([]);
    f.names.delete(tmuxName);
    expect(rm.tick().ended).toEqual([]);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
    expect(rm.tick().ended.map((r) => r.id)).toEqual([runId]);
  });

  it('pid が生きていて、Claude の登録にそのセッションがその pid で載っていれば、何度抜けても閉じない', () => {
    const { runId, uuid } = seed({ pid: 4242 });
    const f = listedPanes();
    let live = [liveOf(uuid, 4242)];
    const rm = make({ panes: f.panes, live: () => live, pidAlive: (pid) => pid === 4242 });
    for (let i = 0; i < 4; i++) expect(rm.tick().ended).toEqual([]);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
    // claude が終わって登録から消えたら、それまで抜け続けていたので、次の見回りで閉じる。
    live = [];
    expect(rm.tick().ended.map((r) => [r.id, r.endReason])).toEqual([[runId, 'exited']]);
  });

  it('pid が生きていても、登録に別の pid で載っている（pid の使い回し）なら、2 回で閉じる', () => {
    const { runId, uuid } = seed({ pid: 4242 });
    const f = listedPanes();
    const rm = make({ panes: f.panes, live: () => [liveOf(uuid, 999)], pidAlive: () => true });
    expect(rm.tick().ended).toEqual([]);
    expect(rm.tick().ended.map((r) => r.id)).toEqual([runId]);
  });

  it('pid が死んでいれば、登録に載っていても 2 回で閉じる', () => {
    const { runId, uuid } = seed({ pid: 4242 });
    const f = listedPanes();
    const rm = make({ panes: f.panes, live: () => [liveOf(uuid, 4242)], pidAlive: () => false });
    expect(rm.tick().ended).toEqual([]);
    expect(rm.tick().ended.map((r) => r.id)).toEqual([runId]);
  });

  it('登録を読む口が無ければ、pid の生存だけで閉じないと決める', () => {
    const { runId } = seed({ pid: 4242 });
    const f = listedPanes();
    const rm = make({ panes: f.panes, pidAlive: () => true });
    for (let i = 0; i < 3; i++) expect(rm.tick().ended).toEqual([]);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
  });

  it('止めにいった run は、1 回抜けたら待たずに parked で閉じる', () => {
    const { runId, sessionId, tmuxName } = seed();
    const f = listedPanes([tmuxName]);
    // 閉じたのを一覧で確かめられないよう、close では名前を消さない。
    const rm = make({ panes: { ...f.panes, close: () => {} } });
    expect(rm.park(sessionId)).toBe(true);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
    f.names.delete(tmuxName);
    expect(rm.tick().ended.map((r) => [r.id, r.endReason])).toEqual([[runId, 'parked']]);
  });

  it('一覧が空のまま 2 件以上が続けて 2 回消えたら、lost で閉じて 1 つの中断の群にする', () => {
    seed({ id: '1' });
    seed({ id: '2' });
    const f = listedPanes();
    const rm = make({ panes: f.panes, now: () => 900 });
    const groups: unknown[] = [];
    rm.on({ interrupted: (g) => groups.push(g) });
    expect(rm.tick().ended).toEqual([]);
    expect(rm.tick().ended.map((r) => r.endReason)).toEqual(['lost', 'lost']);
    expect(interruptedGroup(db)).toMatchObject({ cause: 'mux', items: [{ runId: 'r1' }, { runId: 'r2' }] });
    expect(groups).toHaveLength(1);
  });

  it('1 件が先に自分で終わってから一覧が空になっても、その 1 件は exited、後の 1 件も exited のまま', () => {
    seed({ id: '1' });
    const b = seed({ id: '2' });
    const f = listedPanes([b.tmuxName]);
    const rm = make({ panes: f.panes });
    expect(rm.tick().ended).toEqual([]);
    f.names.clear();
    expect(rm.tick().ended.map((r) => [r.id, r.endReason])).toEqual([['r1', 'exited']]);
    expect(rm.tick().ended.map((r) => [r.id, r.endReason])).toEqual([['r2', 'exited']]);
    expect(interruptedGroup(db)).toBeNull();
  });

  it('閉じた run の tmux 名が一覧に戻ったら、同じ run として生き返らせ、起動と同じ知らせを出す', () => {
    const { runId, tmuxName, sessionId } = seed();
    upsertShared(db, 'run_tabs', { id: 't1', run_id: runId, tmux_name: `${tmuxName}-t1`, title: 'シェル 1', created_at: 1, closed_at: null }, 'd');
    const f = listedPanes([`${tmuxName}-t1`]);
    const rm = make({ panes: f.panes, now: () => 2000 });
    const started: { run: RunDto; sessionId: string; tabs: TabDto[] }[] = [];
    rm.on({ runStarted: (r) => started.push(r) });
    rm.tick();
    expect(rm.tick().ended.map((r) => r.id)).toEqual([runId]);
    f.names.add(tmuxName);
    rm.tick();
    expect(rm.getRun(runId)).toMatchObject({ endedAt: null, endReason: null, heartbeatAt: 2000 });
    expect(started).toHaveLength(1);
    expect(started[0]!.run).toMatchObject({ id: runId, endedAt: null });
    expect(started[0]!.sessionId).toBe(sessionId);
    expect(started[0]!.tabs.map((t) => t.id)).toEqual([runId, 't1']);
    // 同期にも載せる（共有の行の書き込みは changes に残る）。
    const last = db.prepare("select payload from changes where table_name = 'runs' and row_id = ? order by rowid desc limit 1").get(runId) as { payload: string };
    expect(JSON.parse(last.payload)).toMatchObject({ ended_at: null, end_reason: null });
    // 生き返った run は、ふつうの生きた run として監視する。
    expect(rm.tick().ended).toEqual([]);
    expect(started).toHaveLength(1);
  });

  it('生きた run が 1 つも無くなっても、閉じた直後の間は一覧を読み、戻った run を生き返らせる', () => {
    const { runId, tmuxName } = seed();
    const f = listedPanes();
    const rm = make({ panes: f.panes });
    rm.tick();
    rm.tick();
    expect(rm.getRun(runId)!.endedAt).not.toBeNull();
    f.names.add(tmuxName);
    rm.tick();
    expect(rm.getRun(runId)!.endedAt).toBeNull();
  });

  it('lost で閉じて中断の群に入った run は、生き返らせたら群から外す', () => {
    seed({ id: '1' });
    seed({ id: '2' });
    const f = listedPanes();
    const rm = make({ panes: f.panes });
    const groups: unknown[] = [];
    rm.on({ interrupted: (g) => groups.push(g) });
    rm.tick();
    rm.tick();
    expect(interruptedGroup(db)?.items).toHaveLength(2);
    f.names.add('hangar-1');
    rm.tick();
    expect(rm.getRun('r1')!.endedAt).toBeNull();
    expect(interruptedGroup(db)?.items.map((i) => i.runId)).toEqual(['r2']);
    expect(groups.at(-1)).toMatchObject({ items: [{ runId: 'r2' }] });
  });

  it('killed と parked の run、そのセッションに生きた run が他にある run、ほかの PC の run は生き返らせない', () => {
    seed({ id: '1', endReason: 'killed' });
    seed({ id: '2', endReason: 'parked' });
    seed({ id: '3', endReason: 'exited', sessionId: 'sx' });
    seed({ id: '4', sessionId: 'sx', startedAt: 9 });
    upsertShared(db, 'sessions', { id: 'so', provider: 'claude-code', provider_session_id: 'u-so', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r5', session_id: 'so', device_id: 'other', kind: 'resume', tmux_name: 'hangar-5', pid: null, launch_params: '{}', started_at: 1, ended_at: 50, end_reason: 'exited', heartbeat_at: 1 }, 'd');
    const f = listedPanes(['hangar-1', 'hangar-2', 'hangar-3', 'hangar-4', 'hangar-5']);
    const rm = make({ panes: f.panes });
    const started: string[] = [];
    rm.on({ runStarted: (r) => started.push(r.run.id) });
    rm.tick();
    expect(started).toEqual([]);
    for (const id of ['r1', 'r2', 'r3', 'r5']) expect(rm.getRun(id)!.endedAt).not.toBeNull();
  });

  it('kill に taken_over を渡すと、その理由で終わる。渡さなければ killed', () => {
    const a = seed({ id: '1' });
    const b = seed({ id: '2' });
    const f = listedPanes([a.tmuxName, b.tmuxName]);
    const rm = make({ panes: f.panes });
    expect(rm.kill(a.runId, 'taken_over').endReason).toBe('taken_over');
    expect(rm.kill(b.runId).endReason).toBe('killed');
  });

  it('頼みの宛先になった run は、tmux 名が戻ってきても生き返らせない。取り下げた頼みなら生き返らせる', () => {
    const a = seed({ id: '1', endReason: 'exited' });
    const b = seed({ id: '2', endReason: 'exited' });
    writeAsk(db, 'pc-b', { sessionId: a.sessionId, runId: a.runId, targetDevice: 'd', mode: 'ask', now: 10 });
    const cancelled = writeAsk(db, 'pc-b', { sessionId: b.sessionId, runId: b.runId, targetDevice: 'd', mode: 'ask', now: 10 });
    cancelAsk(db, 'pc-b', cancelled.id, 20);
    // 見回りが空振りしないよう、別の生きた run を 1 つ置く。
    const live = seed({ id: '9' });
    const rm = make({ panes: listedPanes([a.tmuxName, b.tmuxName, live.tmuxName]).panes });
    expect(rm.tick().ended).toEqual([]);
    expect(rm.getRun(a.runId)!.endedAt).not.toBeNull();
    expect(rm.getRun(b.runId)!.endedAt).toBeNull();
  });

  it('ほかの PC がその会話の run を後から始めていれば、ローカルの古い run を生き返らせない', () => {
    const a = seed({ id: '1', endReason: 'exited', startedAt: 5 });
    const b = seed({ id: '2', endReason: 'exited', startedAt: 5 });
    // a の会話は、別の PC で後から始まって終わった run がある（生きた run があれば元から生き返らせない）。b の会話は、別の PC の run のほうが古い。
    upsertShared(db, 'runs', { id: 'rx-a', session_id: a.sessionId, device_id: 'other', kind: 'resume', tmux_name: 'hangar-x', pid: null, launch_params: '{}', started_at: 100, ended_at: 150, end_reason: 'exited', heartbeat_at: 150 }, 'other');
    upsertShared(db, 'runs', { id: 'rx-b', session_id: b.sessionId, device_id: 'other', kind: 'resume', tmux_name: 'hangar-y', pid: null, launch_params: '{}', started_at: 1, ended_at: 2, end_reason: 'exited', heartbeat_at: 2 }, 'other');
    const live = seed({ id: '9' });
    const rm = make({ panes: listedPanes([a.tmuxName, b.tmuxName, live.tmuxName]).panes });
    rm.tick();
    expect(rm.getRun(a.runId)!.endedAt).not.toBeNull();
    expect(rm.getRun(b.runId)!.endedAt).toBeNull();
  });

  it('起動の見回りでも、一覧にある tmux 名の閉じた run を生き返らせる', () => {
    const { runId, tmuxName } = seed({ endReason: 'exited' });
    const lostOne = seed({ id: '2', endReason: 'lost' });
    const f = listedPanes([tmuxName, lostOne.tmuxName]);
    const rm = make({ panes: f.panes });
    const started: string[] = [];
    rm.on({ runStarted: (r) => started.push(r.run.id) });
    expect(rm.recoverAtStartup()).toEqual([]);
    expect(started.sort()).toEqual([runId, lostOne.runId].sort());
    expect(rm.getRun(runId)!.endedAt).toBeNull();
    expect(rm.getRun(lostOne.runId)!.endedAt).toBeNull();
  });
});

describe('終わった扱いの run の claude が動き続けているときの再開（tmux 不要、issue #258）', () => {
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  /** epoch のミリ秒を、ps の lstart の書式（UTC）にする。 */
  const lstart = (ms: number) => {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
  };
  const STARTED = Date.UTC(2026, 9, 16, 1, 0, 0);
  const ENDED = STARTED + 7 * 60_000;
  /** 名前の集合だけを持つ偽の画面。 */
  function panes(): PaneOps {
    const names = new Set<string>();
    return { open: (o) => { names.add(o.name); }, close: (n) => { names.delete(n); }, list: () => [...names], capture: () => '', sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {} };
  }
  /** 本文のある会話に、終わった run を 1 つ置く。 */
  function seedEnded(o: { id?: string; pid?: number | null; endReason?: 'exited' | 'lost' | 'killed' | 'parked'; startedAt?: number; endedAt?: number; deviceId?: string; sessionId?: string } = {}): string {
    const sessionId = o.sessionId ?? seedOldSession();
    upsertShared(db, 'runs', { id: `r${o.id ?? '1'}`, session_id: sessionId, device_id: o.deviceId ?? 'd', kind: 'resume', tmux_name: `hangar-${o.id ?? '1'}`, pid: o.pid === undefined ? 4242 : o.pid, launch_params: '{}', started_at: o.startedAt ?? STARTED, ended_at: o.endedAt ?? ENDED, end_reason: o.endReason ?? 'exited', heartbeat_at: STARTED }, 'd');
    return sessionId;
  }
  /** 起動時刻を返し、止めたら死んだことにする偽の口。 */
  function strayProcs(o: { startedAt?: number | null; stops?: boolean } = {}) {
    const alive = new Set([4242]);
    const terminated: number[] = [];
    const procs: ProcOps = {
      ...noJobs,
      startTimeOf: (pid) => (alive.has(pid) && o.startedAt !== null ? lstart(o.startedAt ?? STARTED + 2_000) : null),
      terminate: async (pid) => { terminated.push(pid); if (o.stops ?? true) alive.delete(pid); return o.stops ?? true; },
    };
    return { procs, terminated, pidAlive: (pid: number) => alive.has(pid) };
  }
  const strayError = (fn: () => unknown) => {
    try { fn(); } catch (e) { return e as { status: number; body?: unknown; message: string }; }
    throw new Error('断られなかった');
  };

  it('最も新しい run が exited で、その pid の claude がその run の間に起動していれば、pid を添えて 409 で断る', () => {
    const id = seedEnded();
    const f = strayProcs();
    const rm = make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive });
    const e = strayError(() => rm.resume(id));
    expect(e.status).toBe(409);
    expect(e.body).toEqual({ code: 'stray_process', pid: 4242 });
    expect(e.message).toContain('4242');
    expect(f.terminated).toEqual([]);
  });

  it('lost で終わった run も同じに断る', () => {
    const id = seedEnded({ endReason: 'lost' });
    const f = strayProcs();
    expect(strayError(() => make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive }).resume(id)).body).toEqual({ code: 'stray_process', pid: 4242 });
  });

  it('起動時刻が run の起動の 60 秒より前か、終わった後なら、pid の使い回しと見て断らない', () => {
    const id = seedOldSession();
    for (const startedAt of [STARTED - 61_000, ENDED + 1_000]) {
      seedEnded({ sessionId: id });
      const f = strayProcs({ startedAt });
      expect(make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive }).resume(id).run.kind).toBe('resume');
      db.prepare('delete from runs').run();
    }
  });

  it('run の起動の 60 秒前までは同じ claude と見る', () => {
    const id = seedEnded();
    const f = strayProcs({ startedAt: STARTED - 59_000 });
    expect(strayError(() => make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive }).resume(id)).status).toBe(409);
  });

  it('起動時刻が読めない、pid が死んでいる、pid が無い、killed か parked で終わった、なら断らない', () => {
    const cases: { seed: Parameters<typeof seedEnded>[0]; procs: ReturnType<typeof strayProcs> }[] = [
      { seed: {}, procs: strayProcs({ startedAt: null }) },
      { seed: { pid: 5555 }, procs: strayProcs() },
      { seed: { pid: null }, procs: strayProcs() },
      { seed: { endReason: 'killed' }, procs: strayProcs() },
      { seed: { endReason: 'parked' }, procs: strayProcs() },
    ];
    const id = seedOldSession();
    for (const c of cases) {
      seedEnded({ ...c.seed, sessionId: id });
      expect(make({ panes: panes(), procs: c.procs.procs, pidAlive: c.procs.pidAlive }).resume(id).run.kind).toBe('resume');
      db.prepare('delete from runs').run();
    }
  });

  it('見るのはこの端末の最も新しい run だけである', () => {
    const id = seedEnded({ id: '1' });
    // 後から起きた run が killed で終わっていれば、前の run の pid は見ない。
    seedEnded({ id: '2', sessionId: id, pid: null, endReason: 'killed', startedAt: ENDED + 60_000, endedAt: ENDED + 120_000 });
    const f = strayProcs();
    expect(make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive }).resume(id).run.kind).toBe('resume');
    // ほかの端末の run は、この端末の pid ではないので見ない。
    db.prepare('delete from runs').run();
    seedEnded({ id: '3', deviceId: 'other', sessionId: id });
    expect(make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive }).resume(id).run.kind).toBe('resume');
  });

  it('Claude の登録に載っていれば、これまでどおり外で実行中として断る', () => {
    const id = seedEnded();
    const f = strayProcs();
    const e = strayError(() => make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive, isLive: () => true }).resume(id));
    expect(e.status).toBe(409);
    expect(e.body).toBeUndefined();
  });

  it('登録に載っているのが終わった扱いの run の claude（pid が同じ）なら、外ではないので確認を先に出す', async () => {
    const id = seedEnded();
    const provider = (db.prepare('select provider_session_id p from sessions where id = ?').get(id) as { p: string }).p;
    const f = strayProcs();
    // 登録は止めた後もしばらく残りうる。止めた後の再開がそれで外の実行と断られないこと。
    const live = () => [{ sessionId: provider, pid: 4242 } as LiveSession];
    const rm = make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive, isLive: () => true, live });
    expect(strayError(() => rm.resume(id)).body).toEqual({ code: 'stray_process', pid: 4242 });
    expect((await rm.resumeWith(id, { stray: 'stop' })).run.kind).toBe('resume');
    expect(f.terminated).toEqual([4242]);
    // 登録の pid が違えば、これまでどおり外で実行中として断る。
    const other = make({ panes: panes(), procs: strayProcs().procs, pidAlive: () => true, isLive: () => true, live: () => [{ sessionId: provider, pid: 9999 } as LiveSession] });
    db.prepare('delete from runs').run();
    seedEnded({ sessionId: id });
    expect(strayError(() => other.resume(id)).body).toBeUndefined();
    await expect(other.resumeWith(id, { stray: 'ignore' })).rejects.toMatchObject({ status: 409 });
  });

  it('ignore は判定を飛ばして再開する。フォークは判定しない', async () => {
    const id = seedEnded();
    const f = strayProcs();
    const rm = make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive });
    expect(rm.fork(id).run.kind).toBe('fork');
    expect((await rm.resumeWith(id, { stray: 'ignore' })).run.kind).toBe('resume');
    expect(f.terminated).toEqual([]);
  });

  it('stop は残った claude を止めてから再開する', async () => {
    const id = seedEnded();
    const f = strayProcs();
    const rm = make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive });
    await expect(rm.resumeWith(id)).rejects.toMatchObject({ status: 409, body: { code: 'stray_process', pid: 4242 } });
    const r = await rm.resumeWith(id, { stray: 'stop' });
    expect(f.terminated).toEqual([4242]);
    expect(r.run.kind).toBe('resume');
  });

  it('stop で止められなければ、わかる言葉で 409 を返し、再開しない', async () => {
    const id = seedEnded();
    const f = strayProcs({ stops: false });
    const rm = make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive });
    const e = await rm.resumeWith(id, { stray: 'stop' }).then(() => null, (x: unknown) => x as { status: number; message: string });
    expect(e?.status).toBe(409);
    expect(e?.message).toMatch(/停止できませんでした/);
    expect(e?.message).toContain('4242');
    expect(rm.listAlive().runs).toEqual([]);
  });

  it('stop でも、残った claude が無ければそのまま再開する', async () => {
    const id = seedEnded({ endReason: 'killed' });
    const f = strayProcs();
    expect((await make({ panes: panes(), procs: f.procs, pidAlive: f.pidAlive }).resumeWith(id, { stray: 'stop' })).run.kind).toBe('resume');
    expect(f.terminated).toEqual([]);
  });
});

describe('Remote Control の URL を画面から読み取る（tmux 不要）', () => {
  const URL_A = 'https://claude.ai/code/session_01AbCdEfGhIjKlMnOpQrStUv';
  const SCREEN = `  ▘▘ ▝▝    ~/w/project-a · /rc active\n           /remote-control is active · Continue here, on your phone, or at ${URL_A}\n`;
  /** 何回目の読みで URL を出すかを決められる偽の画面。読んだ名前と指定を覚える。 */
  const screenPanes = (showAt: number) => {
    const reads: { name: string; joinWrapped: boolean }[] = [];
    const panes: PaneOps = {
      open: () => {}, close: () => {}, list: () => [], sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {},
      capture: () => { throw new Error('captureUnwrapped で読む'); },
      captureUnwrapped: (name) => { reads.push({ name, joinWrapped: true }); return { text: reads.length >= showAt ? SCREEN : '', width: null }; },
    };
    return { panes, reads };
  };
  const rows = () => db.prepare('select session_id, url, at from run_remote_urls').all();

  it('--remote-control を付けて起動した run の画面を 2 秒ごとに読み、検出した URL を表に書いて知らせる', async () => {
    const timers = new FakeTimers();
    const p = screenPanes(2);
    const rm = make({ panes: p.panes, remoteControl: () => true, timers, now: () => timers.now });
    const heard: { sessionId: string; url: string }[] = [];
    rm.on({ remoteUrl: (e) => heard.push({ sessionId: e.sessionId, url: e.url }) });
    const r = await rm.start({ projectId: 'p1' });
    expect(p.reads).toEqual([]);
    await timers.advance(4_000);
    expect(p.reads).toEqual([{ name: r.run.tmuxName, joinWrapped: true }, { name: r.run.tmuxName, joinWrapped: true }]);
    expect(rows()).toEqual([{ session_id: r.sessionId, url: URL_A, at: timers.now }]);
    expect(heard).toEqual([{ sessionId: r.sessionId, url: URL_A }]);
    await timers.advance(60_000);
    expect(p.reads).toHaveLength(2);
    expect(timers.pendingCount()).toBe(1); // 残るのはログイン成功の監視（run が生きている間）だけ。
  });

  it('--remote-control を付けなかった run の画面は読まない', async () => {
    const timers = new FakeTimers();
    const p = screenPanes(1);
    await make({ panes: p.panes, remoteControl: () => false, timers }).start({ projectId: 'p1' });
    await make({ panes: p.panes, timers }).start({ projectId: 'p1' });
    await timers.advance(10_000);
    expect(p.reads).toEqual([]);
    expect(timers.pendingCount()).toBe(2); // ログイン成功の監視が run ごとに 1 つ。
  });

  it('run が終わったら監視を止める', async () => {
    const timers = new FakeTimers();
    const p = screenPanes(Infinity);
    const rm = make({ panes: p.panes, remoteControl: () => true, timers, now: () => timers.now });
    const r = await rm.start({ projectId: 'p1' });
    await timers.advance(2_000);
    expect(p.reads).toHaveLength(1);
    rm.kill(r.run.id);
    expect(timers.pendingCount()).toBe(0);
    await timers.advance(10_000);
    expect(p.reads).toHaveLength(1);
    expect(rows()).toEqual([]);
  });

  it('再開でも --remote-control を付けたら監視する', async () => {
    const timers = new FakeTimers();
    const p = screenPanes(1);
    const id = seedOldSession();
    const rm = make({ panes: p.panes, remoteControl: () => true, timers, now: () => timers.now });
    rm.resume(id);
    await timers.advance(2_000);
    expect(rows()).toEqual([{ session_id: id, url: URL_A, at: timers.now }]);
  });
});

describe('フォルダの信頼の確認を監視する（tmux 不要）', () => {
  const TRUST = ' Accessing workspace:\n\n D:\\workspace\\ops\n\n Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n';
  const trustPanes = (state: { screen: string; reads: number }) => {
    const panes: PaneOps = {
      open: () => {}, close: () => {}, list: () => [], sendText: () => {}, sendKey: () => {}, prepareForOutsideTerminals: () => {},
      capture: () => { state.reads++; return state.screen; },
    };
    return panes;
  };
  const psid = (sessionId: string) => (db.prepare('select provider_session_id p from sessions where id = ?').get(sessionId) as { p: string }).p;

  it('登録が無い間、1.5 秒ごとに画面を読み、確認を入力待ちの行として載せる。画面から消えたら外す', async () => {
    const timers = new FakeTimers();
    const state = { screen: 'starting', reads: 0 };
    const trustLive = new FolderTrustLive();
    const rm = make({ panes: trustPanes(state), timers, trustLive });
    const r = await rm.start({ projectId: 'p1' });
    await timers.advance(1_500);
    expect(trustLive.current()).toEqual([]);
    state.screen = TRUST;
    await timers.advance(1_500);
    expect(trustLive.current()).toMatchObject([{ sessionId: psid(r.sessionId), status: 'waiting', waitingFor: 'permission', permission: { tool: 'FolderTrust', input: 'D:\\workspace\\ops' } }]);
    state.screen = '❯ ';
    await timers.advance(1_500);
    expect(trustLive.current()).toEqual([]);
  });

  it('hangar を再起動したとき、登録の無い生きた run の監視を付け直す', async () => {
    const timers = new FakeTimers();
    upsertShared(db, 'sessions', { id: 's9', provider: 'claude-code', provider_session_id: 'u9', cwd, home_device: 'd' }, 'd');
    upsertShared(db, 'runs', { id: 'r9', session_id: 's9', device_id: 'd', kind: 'start', tmux_name: 'hangar-r9', pid: null, launch_params: '{}', started_at: 1, ended_at: null, end_reason: null, heartbeat_at: 1 }, 'd');
    const state = { screen: TRUST, reads: 0 };
    const trustLive = new FolderTrustLive();
    const panes = { ...trustPanes(state), list: () => ['hangar-r9'] };
    const rm = make({ panes, timers, trustLive, deviceId: 'd' });
    rm.recoverAtStartup();
    await timers.advance(1_500);
    expect(trustLive.current()).toMatchObject([{ sessionId: 'u9', status: 'waiting', permission: { tool: 'FolderTrust' } }]);
  });

  it('登録が現れたら外して止まる', async () => {
    const timers = new FakeTimers();
    const state = { screen: TRUST, reads: 0 };
    const trustLive = new FolderTrustLive();
    let registered = false;
    const rm = make({ panes: trustPanes(state), timers, trustLive, live: () => (registered ? [{ sessionId: psidNow(), status: 'idle', name: null, nameSource: null, cwd, pid: 9 }] : []) });
    const psidNow = () => (db.prepare('select provider_session_id p from sessions order by rowid desc limit 1').get() as { p: string }).p;
    await rm.start({ projectId: 'p1' });
    await timers.advance(1_500);
    expect(trustLive.current()).toHaveLength(1);
    registered = true;
    await timers.advance(1_500);
    expect(trustLive.current()).toEqual([]);
    expect(timers.pendingCount()).toBe(1); // 信頼の監視は止まり、ログイン成功の監視だけが残る。
    const reads = state.reads;
    await timers.advance(10_000);
    expect(state.reads).toBe(reads);
  });

  it('run が終わったら監視を止め、確認の行を外す', async () => {
    const timers = new FakeTimers();
    const state = { screen: TRUST, reads: 0 };
    const trustLive = new FolderTrustLive();
    const rm = make({ panes: trustPanes(state), timers, trustLive });
    const r = await rm.start({ projectId: 'p1' });
    await timers.advance(1_500);
    expect(trustLive.current()).toHaveLength(1);
    rm.kill(r.run.id);
    expect(trustLive.current()).toEqual([]);
    expect(timers.pendingCount()).toBe(0);
  });

  it('確認の行が一覧に載ると、別の PC へ配る runs.live_status が waiting になり、pid は書かない', async () => {
    const timers = new FakeTimers();
    const state = { screen: TRUST, reads: 0 };
    const trustLive = new FolderTrustLive();
    const rm = make({ panes: trustPanes(state), timers, trustLive, now: () => timers.now });
    const r = await rm.start({ projectId: 'p1' });
    await timers.advance(1_500);
    rm.linkRegistry(trustLive.current());
    const row = db.prepare('select live_status, live_reason, pid from runs where id = ?').get(r.run.id) as { live_status: string | null; live_reason: string | null; pid: number | null };
    expect(row).toEqual({ live_status: 'waiting', live_reason: 'permission', pid: null });
  });

  it('trustLive を渡さなければ監視しない', async () => {
    const timers = new FakeTimers();
    const state = { screen: TRUST, reads: 0 };
    await make({ panes: trustPanes(state), timers }).start({ projectId: 'p1' });
    await timers.advance(10_000);
    expect(state.reads).toBe(0);
  });
});

describe('起動の残りと kill の確認（tmux 不要）', () => {
  const deletedAt = (sessionId: string) => (db.prepare('select deleted_at from sessions where id = ?').get(sessionId) as { deleted_at: number | null }).deleted_at;
  const seedPending = (id: string, o: { startedAt?: number; device?: string } = {}) => upsertShared(db, 'sessions', { id, provider: 'codex', provider_session_id: `pending:${id}`, cwd, home_device: o.device ?? 'd', started_at: o.startedAt ?? 1, last_activity_at: 1 }, 'd');

  it('仮の ID のまま長く経ち、生きた run も無い行は、見回りで消す', () => {
    seedPending('p-old');
    const rm = make({ tmux: null, now: () => 40 * 60_000 });
    rm.tick();
    expect(deletedAt('p-old')).not.toBeNull();
  });

  it('run がある（終わったものも）、まだ新しい、他の PC の行は残す', () => {
    seedPending('p-alive');
    upsertShared(db, 'runs', { id: 'rp', session_id: 'p-alive', device_id: 'd', kind: 'start', tmux_name: 'hangar-rp', pid: null, launch_params: '{}', started_at: 1, ended_at: null, heartbeat_at: 1 }, 'd');
    seedPending('p-ended');
    upsertShared(db, 'runs', { id: 'rpe', session_id: 'p-ended', device_id: 'd', kind: 'start', tmux_name: 'hangar-rpe', pid: null, launch_params: '{}', started_at: 1, ended_at: 2, end_reason: 'exited', heartbeat_at: 1 }, 'd');
    seedPending('p-new', { startedAt: 39 * 60_000 });
    seedPending('p-other', { device: 'other' });
    const rm = make({ tmux: null, now: () => 40 * 60_000 });
    rm.tick();
    expect(deletedAt('p-alive')).toBeNull();
    expect(deletedAt('p-ended')).toBeNull();
    expect(deletedAt('p-new')).toBeNull();
    expect(deletedAt('p-other')).toBeNull();
  });

  it('終わった run の live_status を残さない', () => {
    const { runId } = seedRun();
    db.prepare("update runs set live_status = 'waiting', live_reason = 'ask', live_at = 5 where id = ?").run(runId);
    make({ tmux: null }).kill(runId);
    expect(db.prepare('select live_status, live_reason, live_at from runs where id = ?').get(runId)).toEqual({ live_status: null, live_reason: null, live_at: null });
  });

  it('kill で落とせていなければ run を閉じず、tmux から消えたのを見てから killed で閉じる', () => {
    const { runId } = seedRun();
    let listing = 'hangar-r1\n';
    const rm = make({ tmux: new Tmux({ tmuxPath: 'tmux', exec: () => ({ status: 0, stdout: listing, stderr: '' }) }) });
    rm.kill(runId);
    expect(rm.getRun(runId)!.endedAt).toBeNull();
    listing = '';
    expect(rm.tick().ended.map((r) => [r.id, r.endReason])).toEqual([[runId, 'killed']]);
  });
});

describe('ログイン成功の画面に Enter を送る（tmux 不要）', () => {
  const LOGIN_OK = '● Login reached its time limit · Please run /login\n  Login\n  Logged in as someone@example.com\n  ✔ Login successful. Press Enter to continue\n';
  const setup = (state: { screen: string; keys: string[] }) => {
    const panes: PaneOps = {
      open: () => {}, close: () => {}, list: () => [], sendText: () => {}, prepareForOutsideTerminals: () => {},
      sendKey: (_n, k) => { state.keys.push(k); },
      capture: () => state.screen,
    };
    return panes;
  };
  const psidOf = () => (db.prepare('select provider_session_id p from sessions order by rowid desc limit 1').get() as { p: string }).p;

  it('入力待ち（other）の間にこの画面が出たら Enter を 1 回送り、画面が変わるまで重ねて送らない', async () => {
    const timers = new FakeTimers();
    const state = { screen: '❯ ', keys: [] as string[] };
    let waitingFor: 'other' | null = 'other';
    const rm = make({ panes: setup(state), timers, live: () => [waitingFor ? { sessionId: psidOf(), status: 'waiting', waitingFor, name: null, nameSource: null, cwd, pid: 9 } : { sessionId: psidOf(), status: 'busy', name: null, nameSource: null, cwd, pid: 9 }] });
    await rm.start({ projectId: 'p1' });
    await timers.advance(3_000);
    expect(state.keys).toEqual([]);
    state.screen = LOGIN_OK;
    await timers.advance(1_500);
    await timers.advance(3_000);
    expect(state.keys).toEqual(['enter']);
    // waiting から出ている間は、同じ画面が残っていても送らない。
    waitingFor = null;
    await timers.advance(3_000);
    expect(state.keys).toEqual(['enter']);
  });

  it('待ちが other でなければ（質問など）、画面が似ていても送らない', async () => {
    const timers = new FakeTimers();
    const state = { screen: LOGIN_OK, keys: [] as string[] };
    const rm = make({ panes: setup(state), timers, live: () => [{ sessionId: psidOf(), status: 'waiting', waitingFor: 'question', name: null, nameSource: null, cwd, pid: 9 }] });
    await rm.start({ projectId: 'p1' });
    await timers.advance(5_000);
    expect(state.keys).toEqual([]);
  });
});

/** claudeDir の jobs に、バックグラウンドのサービスのジョブの記録（state.json）を置く。 */
function writeJobState(jobId: string, body: { state: string; sessionId: string; respawnFlags: string[] }, dir = claudeDir): void {
  fs.mkdirSync(path.join(dir, 'jobs', jobId), { recursive: true });
  fs.writeFileSync(path.join(dir, 'jobs', jobId, 'state.json'), JSON.stringify({ ...body, daemonShort: jobId }));
}
/** hangar の MCP の置き場にある、その会話の設定ファイルの組。 */
const mcpFiles = (id: string) => [path.join(home, 'mcp', `${id}.json`), path.join(home, 'mcp', `${id}.settings.json`)];
const respawnFlagsFor = (id: string) => ['--settings', mcpFiles(id)[1]!, '--mcp-config', mcpFiles(id)[0]!, '--permission-mode', 'auto', '--model', 'opus'];
const seedMcpFiles = (id: string) => { for (const f of mcpFiles(id)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}'); } };

describe('アカウントを切り替えた再開で、会話の持ち主の問いに答える（tmux 不要）', () => {
  const OWNER = '⏺ ok\n  This session belongs to another account\n  Started as    another account\n  Logged in as  someone@example.com\n  ❯ Exit Claude Code\n    Change login\n    Copy to someone@example.com and continue\n  Enter to confirm · Esc to exit\n';
  const CONFIRM = '⏺ ok\n  Copy this session to someone@example.com?\n  Continuing this conversation in a new account shares its history.\n    Continue\n  ❯ Go Back\n  Enter to confirm · Esc to cancel\n';
  let userHome: string;
  let accounts: AccountStore;
  beforeEach(() => {
    userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rm-owner-'));
    accounts = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
  });
  afterEach(() => fs.rmSync(userHome, { recursive: true, force: true }));
  const panesFor = (state: { screen: string; keys: string[] }): PaneOps => ({
    open: () => {}, close: () => {}, list: () => [], sendText: () => {}, prepareForOutsideTerminals: () => {},
    sendKey: (_n, k) => { state.keys.push(k); },
    capture: () => state.screen,
  });
  const psid = (id: string) => (db.prepare('select provider_session_id p from sessions where id = ?').get(id) as { p: string }).p;

  it('写して続け、claude の登録の新しい ID へ会話の行をつなぎ替える', async () => {
    const timers = new FakeTimers();
    const state = { screen: '❯ ', keys: [] as string[] };
    let entries: LiveSession[] = [];
    const a = accounts.add({ name: '大学' });
    const m = make({ accounts, panes: panesFor(state), timers, live: () => entries });
    const first = await m.start({ projectId: 'p1' });
    addTranscript(first.sessionId);
    m.kill(first.run.id);
    const from = psid(first.sessionId);
    const events: unknown[] = [];
    m.on({ sessionRekeyed: (e) => { events.push(e); } });
    const next = await m.switchAccount(first.sessionId, a.id);
    db.prepare('update runs set pid = 77 where id = ?').run(next.run.id);
    state.screen = OWNER;
    await timers.advance(1_000);
    expect(state.keys).toEqual(['down', 'down', 'enter']);
    state.screen = CONFIRM;
    await timers.advance(1_000);
    expect(state.keys).toEqual(['down', 'down', 'enter', 'up', 'enter']);
    state.screen = '∷ Copied to someone@example.com.\n❯ ';
    await timers.advance(2_000);
    expect(psid(first.sessionId)).toBe(from);
    entries = [{ sessionId: 'copied-id', status: 'idle', name: null, nameSource: null, cwd, pid: 77 }];
    await timers.advance(2_000);
    expect(psid(first.sessionId)).toBe('copied-id');
    expect(events).toEqual([{ sessionId: first.sessionId, from, to: 'copied-id' }]);
  });

  it('切り替えでない再開では、同じ画面が出ても答えない', async () => {
    const timers = new FakeTimers();
    const state = { screen: OWNER, keys: [] as string[] };
    const m = make({ accounts, panes: panesFor(state), timers, live: () => [] });
    const first = await m.start({ projectId: 'p1' });
    addTranscript(first.sessionId);
    m.kill(first.run.id);
    m.resume(first.sessionId);
    await timers.advance(5_000);
    expect(state.keys).toEqual([]);
  });

  // 別の PC から移した会話を違うアカウントで再開し、利用者が端末で「Copy to …」を選んだとき。
  it('切り替えでない再開で利用者が自分で写したら、答えずに会話の行だけをつなぎ替える', async () => {
    const timers = new FakeTimers();
    const state = { screen: OWNER, keys: [] as string[] };
    let entries: LiveSession[] = [];
    const m = make({ accounts, panes: panesFor(state), timers, live: () => entries });
    const first = await m.start({ projectId: 'p1' });
    addTranscript(first.sessionId);
    m.kill(first.run.id);
    const from = psid(first.sessionId);
    const events: unknown[] = [];
    m.on({ sessionRekeyed: (e) => { events.push(e); } });
    const next = m.resume(first.sessionId);
    db.prepare('update runs set pid = 77 where id = ?').run(next.run.id);
    entries = [{ sessionId: from, status: 'idle', name: null, nameSource: null, cwd, pid: 77 }];
    await timers.advance(2_000);
    state.screen = '❯ ';
    entries = [{ sessionId: 'copied-id', status: 'idle', name: null, nameSource: null, cwd, pid: 77 }];
    await timers.advance(2_000);
    expect(state.keys).toEqual([]);
    expect(psid(first.sessionId)).toBe('copied-id');
    expect(events).toEqual([{ sessionId: first.sessionId, from, to: 'copied-id' }]);
  });
});

describe('バックグラウンドのジョブが使う MCP の設定と鍵（tmux 不要）', () => {
  it('run が終わっても、その会話に終わっていないジョブがあれば、設定ファイルと鍵を消さない', () => {
    const { sessionId } = seedRun();
    seedMcpFiles(sessionId);
    issueMcpSecret(db, sessionId, 1);
    writeJobState('j1', { state: 'working', sessionId: `u-${sessionId}`, respawnFlags: respawnFlagsFor(sessionId) });
    make({ tmux: null }).recoverAtStartup();
    expect(db.prepare('select ended_at from runs where id = ?').get('r1')).not.toEqual({ ended_at: null });
    for (const f of mcpFiles(sessionId)) expect(fs.existsSync(f)).toBe(true);
    expect(mcpSecretFor(db, sessionId)).not.toBeNull();
  });

  it('ジョブが終わっていれば（stopped、failed、done）、今までどおり消す', () => {
    const { sessionId } = seedRun();
    seedMcpFiles(sessionId);
    issueMcpSecret(db, sessionId, 1);
    writeJobState('j1', { state: 'stopped', sessionId: `u-${sessionId}`, respawnFlags: respawnFlagsFor(sessionId) });
    make({ tmux: null }).recoverAtStartup();
    for (const f of mcpFiles(sessionId)) expect(fs.existsSync(f)).toBe(false);
    expect(mcpSecretFor(db, sessionId)).toBeNull();
  });

  it('掃除は、終わっていないジョブの respawnFlags が指すファイルと、その会話の鍵を残す。ほかは消す', () => {
    upsertShared(db, 'sessions', { id: 's2', provider: 'claude-code', provider_session_id: 'u-bg', cwd, home_device: 'd', last_activity_at: 1 }, 'd');
    seedMcpFiles('old-a');
    seedMcpFiles('stale');
    issueMcpSecret(db, 's2', 1);
    issueMcpSecret(db, 'stale', 1);
    writeJobState('j1', { state: 'idle', sessionId: 'u-bg', respawnFlags: respawnFlagsFor('old-a') });
    make({ tmux: null }).recoverAtStartup();
    for (const f of mcpFiles('old-a')) expect(fs.existsSync(f)).toBe(true);
    for (const f of mcpFiles('stale')) expect(fs.existsSync(f)).toBe(false);
    expect(mcpSecretFor(db, 's2')).not.toBeNull();
    expect(mcpSecretFor(db, 'stale')).toBeNull();
  });
});

describe.skipIf(!TMUX)('バックグラウンドのジョブへの attach と起動し直しの設定（tmux 上）', () => {
  it('再開の attach は、respawnFlags の指すファイルに今の会話の宛先と鍵、hook の settings を書く', async () => {
    const id = seedOldSession();
    writeJobState('abcd1234', { state: 'idle', sessionId: 'u-old', respawnFlags: respawnFlagsFor('old-a') });
    const f = fakeProcs([], { jobs: [{ id: 'abcd1234', sessionId: 'u-old' }] });
    const r = make({ live: () => [], procs: f.procs }).resume(id);
    expect((await launchedArgs(r.run.id)).slice(0, -1)).toEqual(['attach', 'abcd1234']);
    const [mcpFile, settingsFile] = mcpFiles('old-a');
    const cfg = JSON.parse(fs.readFileSync(mcpFile!, 'utf8'));
    expect(cfg.mcpServers.hangar.url).toBe(`http://127.0.0.1:4177/mcp/s/${id}`);
    expect(cfg.mcpServers.hangar.headers.Authorization).toBe(`Bearer ${mcpSecretFor(db, id)}`);
    const st = JSON.parse(fs.readFileSync(settingsFile!, 'utf8'));
    expect(st.hooks.PreToolUse[0].hooks[0].args.at(-1)).toBe(mcpFile);
    expectMode(mcpFile!, 0o600);
    expectMode(settingsFile!, 0o600);
  });

  it('attach も同じく書く。置き場の外を指すパスには書かない', async () => {
    const id = seedOldSession();
    const outside = path.join(cwd, 'user-settings.json');
    writeJobState('abcd1234', { state: 'idle', sessionId: 'u-old', respawnFlags: ['--settings', outside, '--mcp-config', mcpFiles('old-a')[0]!] });
    const live = [liveEntry({ status: 'idle', background: { jobId: 'abcd1234' } })];
    const r = make({ live: () => live }).attach(id);
    expect((await launchedArgs(r.run.id)).slice(0, -1)).toEqual(['attach', 'abcd1234']);
    expect(fs.readFileSync(mcpFiles('old-a')[0]!, 'utf8')).toContain(`Bearer ${mcpSecretFor(db, id)}`);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('state.json が読めなければ、今までどおり attach し、ずれを記録する', async () => {
    const id = seedOldSession();
    const drifts: Drift[] = [];
    const f = fakeProcs([], { jobs: [{ id: 'abcd1234', sessionId: 'u-old' }] });
    const r = make({ live: () => [], procs: f.procs, compat: { note: (d) => drifts.push(d) } }).resume(id);
    expect((await launchedArgs(r.run.id)).slice(0, -1)).toEqual(['attach', 'abcd1234']);
    expect(drifts).toContainEqual({ contract: 'cli', value: 'job-state=(unreadable)', version: null });
    expect(fs.existsSync(path.join(home, 'mcp', `${id}.json`))).toBe(false);
  });
});
