import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { posixIt } from '../../test/platform.ts';
import { trustKeyOf } from '../provider/claude-code/config/claudeJson.ts';
import { launchTrustDirs, trustAddDirsBeforeLaunch, trustBeforeLaunch, trustedPlaces, trustedWorkspaceOf, trustWorkspaceFolders, workspaceTrustDirs } from './folderTrust.ts';

let root: string;
let home: string;
beforeEach(() => {
  // 実装と同じく native で解く。Windows の一時のディレクトリは 8.3 の短い名前（RUNNER~1）で返り、native だけが長い名前に直す。
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ft-')));
  home = path.join(root, '.agent-hangar');
  fs.mkdirSync(home);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('trustedPlaces', () => {
  it('クイックセッションの 2 つのディレクトリと統括のディレクトリはいつも、作業フォルダは同意したときだけ', () => {
    const quick = [path.join(home, 'quick-sessions'), path.join(home, 'scratch'), path.join(home, 'orchestrator')];
    expect(trustedPlaces({ hangarHome: home, trustedWorkspace: null })).toEqual(quick);
    expect(trustedPlaces({ hangarHome: home, trustedWorkspace: '/w' })).toEqual([...quick, '/w']);
  });
});

describe('trustBeforeLaunch（統括）', () => {
  it('統括のディレクトリで起動する前に、そのディレクトリを信頼済みにする', () => {
    const userHome = path.join(root, 'user');
    fs.mkdirSync(userHome);
    const file = path.join(userHome, '.claude.json');
    fs.writeFileSync(file, JSON.stringify({ projects: {} }));
    const cwd = path.join(home, 'orchestrator');
    fs.mkdirSync(cwd);
    const added = trustBeforeLaunch({ hangarHome: home, homeDir: userHome, trustedWorkspace: () => null }, null, cwd);
    expect(added).toHaveLength(1);
    const projects = (JSON.parse(fs.readFileSync(file, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }).projects;
    expect(projects[added[0]!]).toEqual({ hasTrustDialogAccepted: true });
  });
});

describe('trustedWorkspaceOf', () => {
  it('同意した場所が、いまの作業フォルダと同じときだけ返す', () => {
    // 返すのは resolve の形（Windows ではいまのドライブが付く）。
    const w = path.resolve('/w');
    expect(trustedWorkspaceOf({ workspaceRoot: '/w', trustedWorkspaceRoot: '/w' })).toBe(w);
    expect(trustedWorkspaceOf({ workspaceRoot: '/w/', trustedWorkspaceRoot: '/w' })).toBe(w);
    expect(trustedWorkspaceOf({ workspaceRoot: '/x', trustedWorkspaceRoot: '/w' })).toBeNull();
    expect(trustedWorkspaceOf({ workspaceRoot: '', trustedWorkspaceRoot: '' })).toBeNull();
    expect(trustedWorkspaceOf({ workspaceRoot: '/w' })).toBeNull();
    expect(trustedWorkspaceOf({ workspaceRoot: '/w', trustedWorkspaceRoot: null })).toBeNull();
  });
});

describe('launchTrustDirs', () => {
  it('ディレクトリの下のふつうのフォルダは、ディレクトリそのものだけ（親の信頼が子に及ぶ）', () => {
    const quick = path.join(home, 'quick-sessions');
    const cwd = path.join(quick, '20261016-120000');
    fs.mkdirSync(cwd, { recursive: true });
    expect(launchTrustDirs(cwd, trustedPlaces({ hangarHome: home, trustedWorkspace: null }))).toEqual([quick]);
  });

  it('前のディレクトリ（scratch）の下も同じ', () => {
    const legacy = path.join(home, 'scratch');
    const cwd = path.join(legacy, 'old');
    fs.mkdirSync(cwd, { recursive: true });
    expect(launchTrustDirs(cwd, trustedPlaces({ hangarHome: home, trustedWorkspace: null }))).toEqual([legacy]);
  });

  it('git のリポジトリの中は親の信頼が及ばないので、リポジトリの根も足す（実物の claude で確かめた）', () => {
    const ws = path.join(root, 'workspace');
    const repo = path.join(ws, 'app');
    const sub = path.join(repo, 'packages', 'x');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'));
    const places = trustedPlaces({ hangarHome: home, trustedWorkspace: ws });
    expect(launchTrustDirs(sub, places)).toEqual([ws, repo]);
    expect(launchTrustDirs(repo, places)).toEqual([ws, repo]);
  });

  it('worktree の .git（ファイル）もリポジトリの根として見る', () => {
    const ws = path.join(root, 'workspace');
    const wt = path.join(ws, 'app-wt');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /elsewhere\n');
    expect(launchTrustDirs(wt, trustedPlaces({ hangarHome: home, trustedWorkspace: ws }))).toEqual([ws, wt]);
  });

  it('入れ子のリポジトリの中では、いちばん近いリポジトリの根だけを書く', () => {
    const ws = path.join(root, 'workspace');
    const outer = path.join(ws, 'outer');
    const inner = path.join(outer, 'vendor', 'inner');
    const sub = path.join(inner, 'src');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(path.join(outer, '.git'));
    fs.mkdirSync(path.join(inner, '.git'));
    const places = trustedPlaces({ hangarHome: home, trustedWorkspace: ws });
    expect(launchTrustDirs(sub, places)).toEqual([ws, inner]);
    expect(launchTrustDirs(path.join(outer, 'vendor'), places)).toEqual([ws, outer]);
  });

  posixIt('ディレクトリの下のリンクがディレクトリの外を指すときは書かない（リンクの先の実体で判定する）', () => {
    const ws = path.join(root, 'workspace');
    const outside = path.join(root, 'elsewhere', 'repo');
    fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.symlinkSync(outside, path.join(ws, 'link'));
    const quick = path.join(home, 'quick-sessions');
    fs.mkdirSync(quick, { recursive: true });
    fs.symlinkSync(outside, path.join(quick, 'link'));
    const places = trustedPlaces({ hangarHome: home, trustedWorkspace: ws });
    expect(launchTrustDirs(path.join(ws, 'link'), places)).toEqual([]);
    expect(launchTrustDirs(path.join(quick, 'link'), places)).toEqual([]);
  });

  posixIt('ディレクトリそのものがリンクでも、実体どうしで比べるので書く', () => {
    const real = path.join(root, 'real-ws');
    const repo = path.join(real, 'app');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const ws = path.join(root, 'ws-link');
    fs.symlinkSync(real, ws);
    const places = trustedPlaces({ hangarHome: home, trustedWorkspace: ws });
    expect(launchTrustDirs(path.join(ws, 'app'), places)).toEqual([real, repo]);
    expect(launchTrustDirs(repo, places)).toEqual([real, repo]);
  });

  it('ディレクトリの外は何もしない。同意していない作業フォルダの下も、名前が scratch なだけのフォルダも', () => {
    const ws = path.join(root, 'workspace');
    const mine = path.join(root, 'workspace', 'scratch', 'x');
    fs.mkdirSync(mine, { recursive: true });
    const places = trustedPlaces({ hangarHome: home, trustedWorkspace: null });
    expect(launchTrustDirs(mine, places)).toEqual([]);
    expect(launchTrustDirs(ws, places)).toEqual([]);
    expect(launchTrustDirs(path.join(root, 'workspace2'), trustedPlaces({ hangarHome: home, trustedWorkspace: ws }))).toEqual([]);
  });
});

describe('workspaceTrustDirs', () => {
  it('作業フォルダそのものと、直下の git のリポジトリ（隠しフォルダとファイルは除く）', () => {
    const ws = path.join(root, 'workspace');
    for (const d of ['repo1', 'plain', '.hidden', 'repo2']) fs.mkdirSync(path.join(ws, d), { recursive: true });
    fs.mkdirSync(path.join(ws, 'repo1', '.git'));
    fs.writeFileSync(path.join(ws, 'repo2', '.git'), 'gitdir: x\n');
    fs.mkdirSync(path.join(ws, '.hidden', '.git'));
    fs.writeFileSync(path.join(ws, 'file.txt'), '');
    expect(workspaceTrustDirs(ws)).toEqual([ws, path.join(ws, 'repo1'), path.join(ws, 'repo2')]);
  });

  it('無い場所は空', () => {
    expect(workspaceTrustDirs(path.join(root, 'none'))).toEqual([]);
  });
});

describe('trustBeforeLaunch（起動するアカウントの .claude.json に書く）', () => {
  const projects = (file: string) => (JSON.parse(fs.readFileSync(file, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }).projects;

  it('最初のアカウントはホームの直下、ほかのアカウントはディレクトリの直下に書き、もう一方には書かない', () => {
    const userHome = path.join(root, 'user');
    const univ = path.join(userHome, '.claude-univ');
    fs.mkdirSync(univ, { recursive: true });
    const primaryFile = path.join(userHome, '.claude.json');
    const univFile = path.join(univ, '.claude.json');
    fs.writeFileSync(primaryFile, JSON.stringify({ projects: {} }));
    fs.writeFileSync(univFile, JSON.stringify({ projects: {} }));
    const quick = path.join(home, 'quick-sessions');
    const cwd = path.join(quick, '20261016-120000');
    fs.mkdirSync(cwd, { recursive: true });
    const deps = { hangarHome: home, homeDir: userHome, trustedWorkspace: () => null };

    // 返すのも書くのも信頼の鍵（Windows では / 区切り）。
    const key = trustKeyOf(quick);
    expect(trustBeforeLaunch(deps, univ, cwd)).toEqual([key]);
    expect(projects(univFile)[key]).toEqual({ hasTrustDialogAccepted: true });
    expect(projects(primaryFile)).toEqual({});

    expect(trustBeforeLaunch(deps, null, cwd)).toEqual([key]);
    expect(projects(primaryFile)[key]).toEqual({ hasTrustDialogAccepted: true });
    // 2 回目からは書かない（控えも増えない）
    const backups = fs.readdirSync(path.join(home, 'backups')).length;
    expect(trustBeforeLaunch(deps, null, cwd)).toEqual([]);
    expect(fs.readdirSync(path.join(home, 'backups')).length).toBe(backups);
  });

  it('ディレクトリの外では何も読まず、何も書かない', () => {
    const userHome = path.join(root, 'user');
    fs.mkdirSync(userHome);
    fs.writeFileSync(path.join(userHome, '.claude.json'), '{ broken');
    expect(trustBeforeLaunch({ hangarHome: home, homeDir: userHome, trustedWorkspace: () => null }, null, root)).toEqual([]);
  });
});

describe('trustWorkspaceFolders', () => {
  it('全部の書く先に、作業フォルダと直下のリポジトリを書く。無いファイルは作らず、壊れたファイルはその行だけ失敗にする', () => {
    const ws = path.join(root, 'workspace');
    fs.mkdirSync(path.join(ws, 'repo', '.git'), { recursive: true });
    const ok = path.join(root, 'a.json');
    const none = path.join(root, 'none.json');
    const broken = path.join(root, 'broken.json');
    // dirs はパスの形、added と .claude.json の鍵は信頼の鍵の形（Windows では / 区切り）。
    const repoKey = trustKeyOf(path.join(ws, 'repo'));
    fs.writeFileSync(ok, JSON.stringify({ projects: { [trustKeyOf(ws)]: { hasTrustDialogAccepted: true } } }));
    fs.writeFileSync(broken, '{ broken');
    const backupDir = path.join(home, 'backups');

    const dry = trustWorkspaceFolders({ root: ws, files: [ok, none, broken], backupDir, dryRun: true });
    expect(dry.dirs).toEqual([ws, path.join(ws, 'repo')]);
    expect(dry.files[0]).toEqual({ file: ok, added: [repoKey], missing: false });
    expect(dry.files[1]).toEqual({ file: none, added: [], missing: true });
    expect(dry.files[2]!.error).toBeTruthy();
    expect(fs.existsSync(backupDir)).toBe(false);

    const done = trustWorkspaceFolders({ root: ws, files: [ok, none, broken], backupDir, dryRun: false });
    expect(done.files[0]!.added).toEqual([repoKey]);
    expect(fs.existsSync(none)).toBe(false);
    expect(fs.readFileSync(broken, 'utf8')).toBe('{ broken');
    expect((JSON.parse(fs.readFileSync(ok, 'utf8')) as { projects: Record<string, unknown> }).projects[repoKey]).toEqual({ hasTrustDialogAccepted: true });
  });
});

describe('trustAddDirsBeforeLaunch（--add-dir）', () => {
  const deps = () => ({ hangarHome: home, homeDir: path.join(root, 'user'), trustedWorkspace: () => null });
  const setup = (projects: Record<string, unknown>) => {
    fs.mkdirSync(path.join(root, 'user'), { recursive: true });
    const file = path.join(root, 'user', '.claude.json');
    fs.writeFileSync(file, JSON.stringify({ numStartups: 1, projects }));
    return file;
  };
  const read = (file: string) => (JSON.parse(fs.readFileSync(file, 'utf8')) as { numStartups: number; projects: Record<string, { hasTrustDialogAccepted?: boolean }> });

  it('信頼済みの親の下のフォルダは、そのフォルダ自身を信頼済みにして書く', () => {
    const ws = path.join(root, 'workspace');
    const core = path.join(ws, 'hiro-core');
    fs.mkdirSync(core, { recursive: true });
    const file = setup({ [trustKeyOf(ws)]: { hasTrustDialogAccepted: true } });
    const added = trustAddDirsBeforeLaunch(deps(), null, [core]);
    expect(added).toEqual([trustKeyOf(core)]);
    const j = read(file);
    expect(j.numStartups).toBe(1);
    expect(j.projects[trustKeyOf(core)]).toEqual({ hasTrustDialogAccepted: true });
    expect(j.projects[trustKeyOf(ws)]).toEqual({ hasTrustDialogAccepted: true });
  });

  it('信頼済みの親の下に無いフォルダは書かない（勝手に信頼しない）', () => {
    const ws = path.join(root, 'workspace');
    const other = path.join(root, 'elsewhere', 'repo');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    const file = setup({ [trustKeyOf(ws)]: { hasTrustDialogAccepted: true } });
    const before = fs.readFileSync(file, 'utf8');
    expect(trustAddDirsBeforeLaunch(deps(), null, [other])).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('親の行が false なら信頼済みの親とは見ない', () => {
    const ws = path.join(root, 'workspace');
    const core = path.join(ws, 'hiro-core');
    fs.mkdirSync(core, { recursive: true });
    setup({ [trustKeyOf(ws)]: { hasTrustDialogAccepted: false } });
    expect(trustAddDirsBeforeLaunch(deps(), null, [core])).toEqual([]);
  });

  it('混ぜて渡したら、信頼済みの親の下のものだけ書く', () => {
    const ws = path.join(root, 'workspace');
    const a = path.join(ws, 'a');
    const out = path.join(root, 'out');
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(out, { recursive: true });
    const file = setup({ [trustKeyOf(ws)]: { hasTrustDialogAccepted: true } });
    expect(trustAddDirsBeforeLaunch(deps(), null, [a, out])).toEqual([trustKeyOf(a)]);
    expect(read(file).projects[trustKeyOf(out)]).toBeUndefined();
  });

  it('configDir を渡せば、そのアカウントの .claude.json を見る', () => {
    const ws = path.join(root, 'workspace');
    const core = path.join(ws, 'core');
    fs.mkdirSync(core, { recursive: true });
    const dir = path.join(root, 'acct');
    fs.mkdirSync(dir);
    const file = path.join(dir, '.claude.json');
    fs.writeFileSync(file, JSON.stringify({ projects: { [trustKeyOf(ws)]: { hasTrustDialogAccepted: true } } }));
    expect(trustAddDirsBeforeLaunch(deps(), dir, [core])).toEqual([trustKeyOf(core)]);
  });

  it('設定ファイルが無ければ何もしない・空の指定でも何もしない', () => {
    const core = path.join(root, 'core');
    fs.mkdirSync(core);
    expect(trustAddDirsBeforeLaunch(deps(), null, [core])).toEqual([]);
    setup({});
    expect(trustAddDirsBeforeLaunch(deps(), null, [])).toEqual([]);
  });
});
