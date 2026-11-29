import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { BUNDLE_NODE_MAJOR, BUNDLE_TARGETS, buildLauncher, bundleServer, hostBundleTarget, LAUNCHER_MIN_NODE, NATIVE_MODULES, type BundleTarget } from '../scripts/bundle-server.ts';
import { chooseNode, cliLanguage, describeNotFound, type ProbeResult, WINGET_NODE_LTS, windowsNodeCandidates } from '../scripts/launch-cli.ts';
import { NODE_API_MIN, NODE_MIN_LABEL, NODE_PROBE_EXPR } from '../../../packages/server/src/config/nodeRule.ts';
import { bundleWorker, workerMetadata } from '../../../packages/cloud/scripts/build-worker.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const tmp = (p: string): string => fs.mkdtempSync(path.join(os.tmpdir(), p));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * 配布物は Apple silicon の macOS と x64 の Windows 向けにだけ作る。
 * この機械が配布の対象でなければ（Linux など）、起動まで確かめる試験は走らせない。
 * 束の中身を target 別に見る試験は、どの機械でも走る（prebuild は全部 npm の包みに入っている）。
 */
const host = hostBundleTarget();
const onWindows = process.platform === 'win32';

const dirSize = (dir: string): number => {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const p = path.join(e.parentPath, e.name);
    if (e.isFile()) total += fs.lstatSync(p).size;
  }
  return total;
};

/** 誰も待ち受けていないポートを 1 つ取る。 */
async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

async function waitHealth(url: string, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (r.ok && ((await r.json()) as { ok?: boolean }).ok === true) return true;
    } catch {
      // まだ起きていない
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

describe.skipIf(!host)('bundleServer', () => {
  it('server.mjs、cli.mjs、ui、ネイティブモジュール、cloud、manifest、bin/hangar を出し、tsx 無しで起動する', async () => {
    const out = tmp('hangar-dist-');
    const ui = tmp('hangar-ui-');
    const home = tmp('hangar-home-');
    const claude = tmp('hangar-claude-');
    const ws = tmp('hangar-ws-');
    dirs.push(out, ui, home, claude, ws);
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>bundled-ui</title>');
    fs.mkdirSync(path.join(ui, 'assets'));
    fs.writeFileSync(path.join(ui, 'assets', 'index.js'), 'export default 1;\n');
    fs.writeFileSync(path.join(ui, 'assets', 'index.js.map'), '{"version":3}');
    fs.mkdirSync(path.join(claude, 'projects'));
    fs.mkdirSync(path.join(claude, 'sessions'));
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ workspaceRoot: ws, claudeDir: claude }));

    const r = await bundleServer({ repoRoot, outDir: out, uiDist: ui, buildNodeMajor: BUNDLE_NODE_MAJOR });
    // macOS の同梱物は、Windows の対応を足す前から変わらない。launch-cli.mjs は Windows だけに入る。
    expect(r.files.sort()).toEqual(
      onWindows
        ? ['.gitkeep', 'bin', 'cli.mjs', 'cloud', 'docs', 'hangar-run.mjs', 'hangar-serve.mjs', 'launch-cli.mjs', 'manifest.json', 'node_modules', 'server.mjs', 'ui']
        : ['.gitkeep', 'bin', 'cli.mjs', 'cloud', 'docs', 'hangar-run.mjs', 'hangar-serve.mjs', 'manifest.json', 'node_modules', 'server.mjs', 'ui'],
    );

    // バンドルが外部のまま残した import の宛先と、同梱した node_modules がぴたり一致することを見る。
    // 定数をコピーしても何も主張しないが、これは「外に出したものは必ず隣に置いてある」という起動の条件である。
    const bare = [...new Set([...fs.readFileSync(path.join(out, 'server.mjs'), 'utf8').matchAll(/^import[^\n]* from "([^"]+)";$/gm)].map((m) => m[1]!))]
      .filter((sp) => !sp.startsWith('node:'));
    expect(bare.sort()).toEqual([...NATIVE_MODULES].sort());
    expect(fs.readdirSync(path.join(out, 'node_modules')).sort()).toEqual([...NATIVE_MODULES].sort());

    for (const f of [
      'ui/index.html',
      'node_modules/better-sqlite3/package.json',
      'node_modules/better-sqlite3/lib/index.js',
      `node_modules/better-sqlite3/prebuilds/${host}.node`,
      'node_modules/node-pty/package.json',
      'node_modules/node-pty/lib/index.js',
      // Windows の node-pty は 1.2 で winpty をやめ、pty.node（winpty の口）を持たない。ConPTY の conpty.node だけで動く。
      onWindows ? `node_modules/node-pty/prebuilds/${host}/conpty.node` : `node_modules/node-pty/prebuilds/${host}/pty.node`,
      // spawn-helper は macOS の node-pty だけが持つ（Linux の prebuild は pty.node だけ）。
      onWindows ? `node_modules/node-pty/prebuilds/${host}/conpty_console_list.node` : host?.startsWith('linux-') ? `node_modules/node-pty/prebuilds/${host}/pty.node` : `node_modules/node-pty/prebuilds/${host}/spawn-helper`,
      'cloud/worker.mjs',
      'cloud/metadata.json',
    ]) {
      expect(fs.existsSync(path.join(out, f)), f).toBe(true);
    }

    // 実行に要らない重い中身は落とす。特に他のアーキの prebuild を入れると 90MB 近くなる。
    for (const f of [
      'node_modules/better-sqlite3/deps',
      'node_modules/better-sqlite3/src',
      // この機械の target 以外は、全部入っていない。
      ...BUNDLE_TARGETS.filter((t) => t !== host).map((t) => `node_modules/better-sqlite3/prebuilds/${t}.node`),
      'node_modules/node-pty/deps',
      'node_modules/node-pty/third_party',
      ...BUNDLE_TARGETS.filter((t) => t !== host).map((t) => `node_modules/node-pty/prebuilds/${t}`),
      'node_modules/node-pty/prebuilds/darwin-x64',
      // sourcemap は配布物に入れない。UI のコピーの大半を占めるうえ、利用者の役には立たない。
      'ui/assets/index.js.map',
    ]) {
      expect(fs.existsSync(path.join(out, f)), f).toBe(false);
    }
    expect(dirSize(path.join(out, 'node_modules'))).toBeLessThan(15 * 1024 * 1024);

    if (!onWindows) expect(fs.statSync(path.join(out, 'bin/hangar')).mode & 0o111).not.toBe(0);
    expect(fs.existsSync(path.join(out, 'ui/assets/index.js'))).toBe(true);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    // 版は apps/desktop/package.json のもの。版を上げるたびにここを直さなくて済むよう、決め打ちしない。
    const desktopVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/desktop/package.json'), 'utf8')).version;
    // 要る Node は、Node-API の版（nodeApi）と、それを持つ最初の Node の版（nodeMin）で書く。規則の値は nodeRule.ts の 1 か所にある。
    expect(m).toMatchObject({ version: desktopVersion, nodeApi: NODE_API_MIN, nodeMin: NODE_MIN_LABEL, arch: process.arch });
    expect(m).not.toHaveProperty('nodeMajor');
    expect(host).toBe(`${process.platform}-${process.arch}`);
    expect(typeof m.builtAt).toBe('string');
    const js = fs.readFileSync(path.join(out, 'server.mjs'), 'utf8');
    expect(js).not.toContain('from "tsx"');
    expect(js).not.toContain('./server.ts');

    const child = spawn(process.execPath, [path.join(out, 'server.mjs')], {
      env: { ...process.env, HANGAR_HOME: home, HANGAR_CLAUDE_DIR: claude, HANGAR_PORT: '4199', HANGAR_UI_DIST: path.join(out, 'ui') },
      stdio: 'ignore',
    });
    try {
      expect(await waitHealth('http://127.0.0.1:4199/health', 30_000)).toBe(true);
      // サーバの名乗る版は、束ねたときのアプリの版である（packages/server/src/boot/options.ts）。
      expect(((await (await fetch('http://127.0.0.1:4199/health')).json()) as { version: string }).version).toBe(desktopVersion);
      // 素の GET / は 401 の案内を返す。UI はトークン付きの URL でだけ配られる。
      const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
      const html = await (await fetch(`http://127.0.0.1:4199/?t=${token}`)).text();
      expect(html).toContain('bundled-ui');
      // 同梱のセットアップのすゝめ（隣の docs/）を、束ねたサーバが保存先へコピーしている。版の行は束ねたときのアプリの版である。
      for (const name of ['setup-guide.md', 'setup-guide-habits.md']) {
        expect(fs.readFileSync(path.join(out, 'docs', name), 'utf8')).toBe(fs.readFileSync(path.join(repoRoot, 'docs', name), 'utf8'));
        expect(fs.readFileSync(path.join(home, name), 'utf8').split('\n')[0]).toMatch(new RegExp(`^<!-- hangar-setup-guide v${desktopVersion.replace(/\./g, '\\.')} sha256:[0-9a-f]{8} -->$`));
      }
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => child.on('exit', r));
    }
  });

  it.skipIf(onWindows)('bin/hangar が同梱の Node で cli.mjs を動かし、symlink 経由でも鍵つきの URL を出す', async () => {
    const out = tmp('hangar-dist-');
    const ui = tmp('hangar-ui-');
    const home = tmp('hangar-home-');
    const link = tmp('hangar link-');
    dirs.push(out, ui, home, link);
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>bundled-ui</title>');
    await bundleServer({ repoRoot, outDir: out, uiDist: ui, buildNodeMajor: BUNDLE_NODE_MAJOR });
    const env = { ...process.env, HANGAR_HOME: home, HANGAR_NODE: process.execPath };

    const { stdout } = await promisify(execFile)(path.join(out, 'bin/hangar'), ['--help'], { env });
    expect(stdout).toContain('hangar');
    expect(stdout).toContain('setup');

    // docs/install.md が案内する /usr/local/bin/hangar への symlink と同じ形。
    // 配布版だけを持つ利用者がブラウザで入る唯一の道なので、リンク越しに鍵つきの URL まで見る。
    fs.symlinkSync(path.join(out, 'bin/hangar'), path.join(link, 'hangar'));
    const url = (await promisify(execFile)(path.join(link, 'hangar'), ['url', '--port', '4231'], { env })).stdout.trim();
    // 鍵そのものは出さない。形と、控えてあるものと同じであることだけを見る。
    const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
    expect(url.startsWith('http://127.0.0.1:4231/?t=')).toBe(true);
    expect(url.endsWith(token)).toBe(true);
    expect(token.length).toBeGreaterThan(16);
  });

  it.skipIf(onWindows)('bin/hangar start がリンク越しでも隣の server.mjs を子で起動し、同梱の UI を配り、SIGINT で子も降りる', async () => {
    const out = tmp('hangar-dist-');
    const ui = tmp('hangar-ui-');
    const home = tmp('hangar-home-');
    const claude = tmp('hangar-claude-');
    const ws = tmp('hangar-ws-');
    const link = tmp('hangar link-');
    const tmuxDir = tmp('hangar-tmux-');
    dirs.push(out, ui, home, claude, ws, link, tmuxDir);
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>bundled-ui</title>');
    fs.mkdirSync(path.join(claude, 'projects'));
    fs.mkdirSync(path.join(claude, 'sessions'));
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ workspaceRoot: ws, claudeDir: claude }));
    await bundleServer({ repoRoot, outDir: out, uiDist: ui, buildNodeMajor: BUNDLE_NODE_MAJOR });
    // docs/install.md が案内する /usr/local/bin/hangar と同じ形のリンク越しに起動する。
    fs.symlinkSync(path.join(out, 'bin/hangar'), path.join(link, 'hangar'));
    const port = await freePort();
    const { HANGAR_PARENT_PID: _pid, HANGAR_UI_DIST: _ui, HANGAR_PORT: _port, HANGAR_CLOUD_DIR: _cloud, ...base } = process.env;
    const child = spawn(path.join(link, 'hangar'), ['start', '--port', String(port), '--no-open'], {
      env: { ...base, HANGAR_HOME: home, HANGAR_NODE: process.execPath, HANGAR_CLAUDE_DIR: claude, TMUX_TMPDIR: tmuxDir },
    });
    let text = '';
    child.stdout.on('data', (b: Buffer) => { text += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { text += b.toString(); });
    const closed = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    try {
      const until = Date.now() + 30_000;
      while (!text.includes('?t=') && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
      expect(text).toContain(`http://127.0.0.1:${port}/?t=${token}`);
      // bin/hangar が渡した HANGAR_UI_DIST を子のサーバが継いでいる。
      const html = await (await fetch(`http://127.0.0.1:${port}/?t=${token}`)).text();
      expect(html).toContain('bundled-ui');
    } finally {
      // bin/hangar は exec で node に替わるので、この PID は cli.mjs の node である。
      child.kill('SIGINT');
    }
    expect(await closed).toBe(0);
    expect(await waitHealth(`http://127.0.0.1:${port}/health`, 500)).toBe(false);
  });

  it('cli.mjs はサーバ本体を含まない。外に残す import は better-sqlite3 だけで、大きさは 2MB に満たない', async () => {
    const out = tmp('hangar-dist-');
    const ui = tmp('hangar-ui-');
    dirs.push(out, ui);
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>bundled-ui</title>');
    await bundleServer({ repoRoot, outDir: out, uiDist: ui, buildNodeMajor: BUNDLE_NODE_MAJOR });
    const cli = fs.readFileSync(path.join(out, 'cli.mjs'), 'utf8');
    const bare = [...new Set([...cli.matchAll(/^import[^\n]* from "([^"]+)";$/gm)].map((m) => m[1]!))].filter((sp) => !sp.startsWith('node:'));
    // CLI が DB を開くのは本文の床（openTranscriptsFloor、readTranscriptsFrom）のためで、端末（node-pty）は使わない。
    expect(bare).toEqual(['better-sqlite3']);
    // サーバにしか無い関数。CLI がサーバの入口から import すると、esbuild がこれらを束ねてしまう。
    expect(cli).not.toContain('function startServer(');
    expect(cli).not.toContain('function createApp(');
    // 2026-10-07 の試しでは約 240KB だった。サーバを含むと 2MB を超える。
    // 辞書（shared の i18n）を丸ごと束ねるので、段 4 で画面の文が増えるにつれて太る（2026-10-10 に約 550KB）。サーバを含んだかを見分けるには 768KB で足りる。
    // 0.4.0 で参加と PC の一覧、連携の見立ての CLI を足して約 790KB になったので、上限を 1MB にした（サーバを含んだ 2MB とは十分に離れている）。
    // 2026-10-17 に CLI と画面の語をそろえた（サーバーなど）ところ 1MB をわずかに超えたので、上限を 1.5MB にした（サーバーを含んだ 2MB とはまだ離れている）。
    // 2026-10-27 に v0.12 の設定の同期の対象ごとの画面の文を足して 1.5MB をわずかに超えたので、上限を 1.75MB にした。サーバーを含んでいるかは、上の startServer と createApp の試験が先に見分ける。
    // 2026-11-18 に同期の時計のずれの知らせの文を足して 1.75MB をわずかに超えたので、上限を 1.9MB にした。
    // 2026-11-18 に外のできごとの設定の文を足して 1.75MB をわずかに超えたので、上限を 1.8MB にした。
    // 2026-11-18 に main の cli.mjs が 1.75MB のすぐ下まで来て、複数の PR が落ちたので、上限を 2MB にした。
    // 2026-11-18 に起動の指示の無人の段と区切りの問いの文を足して 1.75MB をわずかに超えたので、上限を 2MB にした。サーバーを含んでいるかは、引き続き startServer と createApp の試験で見分ける。
    expect(fs.statSync(path.join(out, 'cli.mjs')).size).toBeLessThan(2 * 1024 * 1024);
  });

  it('cloud/ には Worker を 1 本に束ねた worker.mjs と束縛の定義 metadata.json だけを置き、源のコピーを置かない', async () => {
    const out = tmp('hangar-dist-');
    const ui = tmp('hangar-ui-');
    dirs.push(out, ui);
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>bundled-ui</title>');
    await bundleServer({ repoRoot, outDir: out, uiDist: ui, buildNodeMajor: BUNDLE_NODE_MAJOR });
    // 源（src、wrangler.jsonc、package.json）も、ローカルの秘密や記録（.dev.vars、.env、.wrangler、ログ）も置かない。
    // 束は src/index.ts から到達できるコードだけでできているので、ローカルの秘密のファイルは入りようがない。
    expect(fs.readdirSync(path.join(out, 'cloud')).sort()).toEqual(['metadata.json', 'worker.mjs']);
    const cloudSrc = path.join(repoRoot, 'packages/cloud');
    // 置いた束は、packages/cloud の試験が miniflare で起動しているのと同じ束である。
    expect(fs.readFileSync(path.join(out, 'cloud/worker.mjs'), 'utf8')).toBe(await bundleWorker(cloudSrc));
    expect(JSON.parse(fs.readFileSync(path.join(out, 'cloud/metadata.json'), 'utf8'))).toEqual(workerMetadata(cloudSrc));
  });

  it.skipIf(onWindows)('同梱の hangar の setup cloud は、wrangler を探す前に、clone した場所から実行するよう案内して止まる', async () => {
    const out = tmp('hangar-dist-');
    const ui = tmp('hangar-ui-');
    const home = tmp('hangar-home-');
    const userHome = tmp('hangar-userhome-');
    dirs.push(out, ui, home, userHome);
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>bundled-ui</title>');
    await bundleServer({ repoRoot, outDir: out, uiDist: ui, buildNodeMajor: BUNDLE_NODE_MAJOR });
    // runHangar は PATH と LANG のほかは渡さないので、ローカルの HANGAR_CLOUD_DIR は渡らない。
    const r = await runHangar(path.join(out, 'bin/hangar'), ['setup', 'cloud'], { HANGAR_HOME: home, HANGAR_NODE: process.execPath, HOME: userHome });
    expect(r.code).toBe(1);
    // 存在しない .app の中のパスは見せず、clone してからの手順を全文で案内する。
    expect(r.stderr).not.toContain('src/index.ts');
    expect(r.stderr).toContain('クラウドを作成するには、このリポジトリを clone したディレクトリで実行します');
    expect(r.stderr).toContain('git checkout v');
    expect(r.stderr).toContain('npm run hangar -- setup cloud');
    // 資源を作りに行っていない。参加の記録も書かない。
    expect(fs.existsSync(path.join(home, 'cloud.json'))).toBe(false);
  });

  it('UI のビルドが無ければ、何をすればよいかを述べて止まる', async () => {
    const out = tmp('hangar-dist-');
    const ui = tmp('hangar-ui-');
    dirs.push(out, ui);
    await expect(bundleServer({ repoRoot, outDir: out, uiDist: ui, buildNodeMajor: BUNDLE_NODE_MAJOR })).rejects.toThrow(/npm run build/);
  });
});

/**
 * この環境には存在しない Node のメジャー版。
 * 実物の Node が偶然に当たらないので、探索の道筋を作り物の node だけで決められる。
 */
const UNREACHABLE_API = 99;

/** 作り物の Node の版を、同じ数の Node-API の版と名乗らせる。99 なら v99.0.0、Node-API 99。 */
const fakeVersion = (napi: number): string => `${napi}.0.0`;

/**
 * hangar.sh だけを試すための最小の dist。
 * バンドルを作らずに済むので、Apple silicon 以外でも走る。
 * ディレクトリの名前に空白を入れてあるのは、空白で語分割される壊れ方を常に踏むためである。
 */
function fakeDist(o: { nodeApi?: number | null; arch?: string; manifest?: string } = {}): string {
  const dist = tmp('hangar dist-');
  dirs.push(dist);
  fs.mkdirSync(path.join(dist, 'bin'));
  fs.copyFileSync(path.join(repoRoot, 'apps/desktop/scripts/hangar.sh'), path.join(dist, 'bin', 'hangar'));
  fs.chmodSync(path.join(dist, 'bin', 'hangar'), 0o755);
  // cli.mjs の代わりに、受け取った環境と引数をそのまま印字する探り script を置く。
  fs.writeFileSync(
    path.join(dist, 'cli.mjs'),
    'console.log(JSON.stringify({ ui: process.env.HANGAR_UI_DIST, cloud: process.env.HANGAR_CLOUD_DIR ?? null, node: process.env.HANGAR_TEST_SHIM ?? null, args: process.argv.slice(2) }));\n',
  );
  const api = o.nodeApi === undefined ? UNREACHABLE_API : o.nodeApi;
  if (o.manifest !== undefined) fs.writeFileSync(path.join(dist, 'manifest.json'), o.manifest);
  else if (api !== null) fs.writeFileSync(path.join(dist, 'manifest.json'), JSON.stringify({ version: '0.0.0', nodeApi: api, nodeMin: `${api}.0`, arch: o.arch ?? process.arch }) + '\n');
  return dist;
}

/**
 * 指定した場所に、作り物の Node-API の版を名乗る node を置く。
 * 探索の probe（node -p）には作り物の答え（answer を渡せばそのまま）を返し、実際の起動だけ実物の node へ渡す。
 * どの候補が選ばれたかを知るために、自分の場所を HANGAR_TEST_SHIM で渡す。
 */
function fakeNode(at: string, napi = UNREACHABLE_API, arch = process.arch, answer = `v${fakeVersion(napi)} ${arch} ${napi}`): string {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  const real = JSON.stringify(process.execPath);
  fs.writeFileSync(at, `#!/bin/sh\nif [ "$1" = "-p" ]; then printf '%s\\n' ${JSON.stringify(answer)}; exit 0; fi\nHANGAR_TEST_SHIM=${JSON.stringify(at)}\nexport HANGAR_TEST_SHIM\nexec ${real} "$@"\n`);
  fs.chmodSync(at, 0o755);
  return at;
}

type Ran = { stdout: string; stderr: string; code: number };

/**
 * 素の環境で走らせる。
 * PATH と LANG 以外は渡さないので、ローカルの設定に結果が左右されない。
 * LANG を渡すのは、利用者の環境がそうだからである。
 * bash 3.2 は UTF-8 のロケールのときだけ、`$変数` の直後の多バイト文字を変数名の一部として食う。
 * C ロケールで走らせると、その壊れ方を見逃す。
 */
async function runHangar(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<Ran> {
  try {
    const r = await promisify(execFile)(bin, args, { env: { PATH: process.env.PATH ?? '', LANG: 'ja_JP.UTF-8', ...env }, cwd });
    return { stdout: r.stdout, stderr: r.stderr, code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number };
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', code: err.code ?? -1 };
  }
}

const emptyDirFor = (name: string): string => {
  const d = tmp(name);
  dirs.push(d);
  return d;
};

// hangar.sh は macOS の起動スクリプト。Windows の起動はRust 側の区切りで作る。
describe.skipIf(process.platform === 'win32')('bin/hangar の Node 探索', () => {
  it.each([
    ['空白の無い', 'nd99'],
    ['空白を含む', 'nd 99'],
  ])('settings.json の nodePath が%sパスでも Node を見つけ、UI のディレクトリを渡し、Worker のディレクトリは渡さない', async (_label, leaf) => {
    const dist = fakeDist();
    const node = fakeNode(path.join(emptyDirFor('hangar nodes-'), leaf, 'node'));
    const home = emptyDirFor('hangar home-');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: node }));

    const r = await runHangar(path.join(dist, 'bin/hangar'), ['status', '--port', '4231'], { HANGAR_HOME: home, HOME: emptyDirFor('hangar userhome-') });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      ui: path.join(dist, 'ui'),
      cloud: null,
      node,
      args: ['status', '--port', '4231'],
    });
  });

  it('HANGAR_NODE が空白を含むパスでも Node を見つける', async () => {
    const dist = fakeDist();
    const node = fakeNode(path.join(emptyDirFor('hangar nodes-'), 'n d', 'node'));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_NODE: node, HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(node);
  });

  it('HOME が空白を含むパスでも nvm の Node を見つける', async () => {
    const dist = fakeDist();
    const userHome = emptyDirFor('hangar user home-');
    const node = fakeNode(path.join(userHome, '.nvm/versions/node/v99.0.0/bin/node'));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: emptyDirFor('hangar home-'), HOME: userHome });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(node);
  });

  it('nvm の候補は文字列ではなく版として新しい順に見る', async () => {
    const dist = fakeDist();
    const userHome = emptyDirFor('hangar user home-');
    fakeNode(path.join(userHome, '.nvm/versions/node/v99.9.0/bin/node'));
    const newer = fakeNode(path.join(userHome, '.nvm/versions/node/v99.10.0/bin/node'));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: emptyDirFor('hangar home-'), HOME: userHome });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(newer);
  });

  // Rust 側（node.rs の UNIX_NODE_PLACES）と同じ場所を探す。並びの一致は node.rs の試験が hangar.sh を読んで縛る。
  it.each([
    ['fnm（macOS の既定）', 'Library/Application Support/fnm/node-versions/v99.0.0/installation/bin/node'],
    ['fnm（XDG）', '.local/share/fnm/node-versions/v99.0.0/installation/bin/node'],
    ['fnm（古い版）', '.fnm/node-versions/v99.0.0/installation/bin/node'],
    ['Volta', '.volta/tools/image/node/99.0.0/bin/node'],
    ['mise', '.local/share/mise/installs/node/99.0.0/bin/node'],
    ['asdf', '.asdf/installs/nodejs/99.0.0/bin/node'],
    ['nodenv', '.nodenv/versions/99.0.0/bin/node'],
  ])('%s が入れた Node を見つける', async (_label, rel) => {
    const dist = fakeDist();
    const userHome = emptyDirFor('hangar user home-');
    const node = fakeNode(path.join(userHome, rel));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: emptyDirFor('hangar home-'), HOME: userHome });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(node);
  });

  it('版の管理ツールの候補も版として新しい順に見る。v の無い版の名前でも', async () => {
    const dist = fakeDist();
    const userHome = emptyDirFor('hangar user home-');
    fakeNode(path.join(userHome, '.volta/tools/image/node/99.9.0/bin/node'));
    const newer = fakeNode(path.join(userHome, '.volta/tools/image/node/99.10.0/bin/node'));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: emptyDirFor('hangar home-'), HOME: userHome });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(newer);
  });

  it('mise の別名のディレクトリ（99、lts など）は版と見なさない（Rust 側と同じ）', async () => {
    const dist = fakeDist();
    const userHome = emptyDirFor('hangar user home-');
    fakeNode(path.join(userHome, '.local/share/mise/installs/node/99/bin/node'));
    fakeNode(path.join(userHome, '.local/share/mise/installs/node/lts/bin/node'));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: emptyDirFor('hangar home-'), HOME: userHome });
    expect(r.code).toBe(1);
  });

  it('入れ方の間は表の順に見る。nvm は Volta より先', async () => {
    const dist = fakeDist();
    const userHome = emptyDirFor('hangar user home-');
    fakeNode(path.join(userHome, '.volta/tools/image/node/99.0.0/bin/node'));
    const nvm = fakeNode(path.join(userHome, '.nvm/versions/node/v99.0.0/bin/node'));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: emptyDirFor('hangar home-'), HOME: userHome });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(nvm);
  });

  // 上限は付けない。要る Node-API の版より新しい Node も採る（0.6.0 までは、メジャー版が違えば新しい版でも採らなかった）。
  it('Node-API が要る版より新しい Node も採る', async () => {
    const dist = fakeDist();
    const newer = fakeNode(path.join(emptyDirFor('hangar nodes-'), 'newer', 'node'), UNREACHABLE_API + 1);
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_NODE: newer, HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(newer);
  });

  // Rust 側（node.rs）、launch-cli.ts、設定の確かめ（nodeRule.ts）と同じサンプルの表で、採るかどうかと理由が同じになる。
  it('候補に訊く式と、採る規則は、サンプルの表（node-rule-cases.json）のとおり', async () => {
    const sh = fs.readFileSync(path.join(repoRoot, 'apps/desktop/scripts/hangar.sh'), 'utf8');
    expect(sh).toContain(`-p '${NODE_PROBE_EXPR}'`);
    const table = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/server/src/config/node-rule-cases.json'), 'utf8')) as {
      need: { napi: number; min: string; arch: string };
      cases: { answer: string; fit: 'ok' | 'version' | 'arch' | null }[];
    };
    // この機械の実物の Node（Homebrew など）が後ろの候補で当たらないよう、表の arm64 を、どの実物も名乗らないアーキに読み替える。
    const arch = 'zz64';
    const dist = fakeDist({ manifest: JSON.stringify({ version: '0.0.0', nodeApi: table.need.napi, nodeMin: table.need.min, arch }, null, 2) + '\n' });
    expect(table.need.arch).toBe('arm64');
    for (const c of table.cases) {
      const at = path.join(emptyDirFor('hangar nodes-'), 'n', 'node');
      fs.mkdirSync(path.dirname(at), { recursive: true });
      // 答えは改行を含むことがあるので、そのまま書き出す。
      fs.writeFileSync(path.join(path.dirname(at), 'answer.txt'), c.answer.replaceAll('arm64', arch));
      fs.writeFileSync(at, `#!/bin/sh\nif [ "$1" = "-p" ]; then cat ${JSON.stringify(path.join(path.dirname(at), 'answer.txt'))}; exit 0; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
      fs.chmodSync(at, 0o755);
      const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_NODE: at, HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
      const label = JSON.stringify(c.answer);
      if (c.fit === 'ok') {
        expect(r.code, `${label} ${r.stderr}`).toBe(0);
        continue;
      }
      expect(r.code, label).toBe(1);
      const line = r.stderr.split('\n').find((l) => l.startsWith(`  ${at}: `));
      expect(line, `${label} ${r.stderr}`).toBeDefined();
      if (c.fit === null) expect(line, label).toContain('Node ではありません');
      if (c.fit === 'version') expect(line, label).toContain(`Node ${table.need.min} 以上が必要です`);
      if (c.fit === 'arch') expect(line, label).toContain(`${arch} 用が必要です`);
    }
  });

  it('どの候補も合わなければ、理由と、現在の Node を置き換えないインストール方法と、確認したパスとその理由を述べて exit 1 になる', async () => {
    const dist = fakeDist();
    const home = emptyDirFor('hangar home-');
    const userHome = emptyDirFor('hangar user home-');
    const older = fakeNode(path.join(userHome, '.nvm/versions/node/v98.0.0/bin/node'), 98);
    const broken = path.join(userHome, '.volta/tools/image/node/99.0.0/bin/node');
    fs.mkdirSync(path.dirname(broken), { recursive: true });
    fs.writeFileSync(broken, '#!/bin/sh\necho hello\n');
    fs.chmodSync(broken, 0o755);
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: home, HOME: userHome });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Node ${UNREACHABLE_API}.0 以上（${process.arch}）が見つかりません`);
    expect(r.stderr).toContain(`Node-API ${UNREACHABLE_API} を使うため、Node ${UNREACHABLE_API}.0 以上が必要です`);
    expect(r.stderr).toContain(`brew install node@${UNREACHABLE_API}`);
    expect(r.stderr).toContain(`nvm install ${UNREACHABLE_API}`);
    expect(r.stderr).toContain(path.join(home, 'settings.json'));
    const lines = r.stderr.split('\n');
    const checked = lines.indexOf('確認したパス:');
    expect(checked, r.stderr).toBeGreaterThan(0);
    const listed = lines.slice(checked + 1).filter((l) => l !== '');
    // 固定の場所は、無くても挙げる。この機械に実物があるかどうかで理由は変わるので、場所だけを見る。
    expect(listed.some((l) => l.startsWith('  /opt/homebrew/bin/node: ')), r.stderr).toBe(true);
    expect(listed.some((l) => l.startsWith('  /usr/local/bin/node: ')), r.stderr).toBe(true);
    expect(listed).toContain(`  ${older}: v98.0.0 ${process.arch}（Node-API 98。Node ${UNREACHABLE_API}.0 以上が必要です）`);
    expect(listed).toContain(`  ${broken}: Node ではありません（別の実行ファイルのようです）`);
    expect(listed.findIndex((l) => l.includes(older))).toBeLessThan(listed.findIndex((l) => l.includes(broken)));
  });

  it('manifest.json が無ければ、sed の生のエラーではなく何が起きたかを述べて止まる', async () => {
    const dist = fakeDist({ nodeApi: null });
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
    expect(r.code).toBe(1);
    expect(r.stderr).not.toContain('sed:');
    expect(r.stderr).toContain('manifest.json');
    expect(r.stderr).toContain('再インストールしてください');
  });

  it('manifest.json が壊れていれば、sed の生のエラーではなく何が起きたかを述べて止まる', async () => {
    // 1 鍵 1 行で書かれる前提が崩れたコピーでも、空の版で探し続けて「Node  が見つかりません」と言わない。
    const dist = fakeDist({ manifest: '{ "version": "0.0.0" }\n' });
    const node = fakeNode(path.join(emptyDirFor('hangar nodes-'), 'nd', 'node'));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_NODE: node, HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
    expect(r.code).toBe(1);
    expect(r.stderr).not.toContain('sed:');
    expect(r.stderr).toContain('manifest.json');
    expect(r.stderr).toContain('再インストールしてください');
  });

  // Rust 側（node.rs）は nodePath を絶対パスとしてしか読まない。相対のまま読むと、打った場所にある node を掴み、アプリと CLI で使う Node が食い違う。
  it('nodePath が絶対パスでなければ、打った場所の node を掴まず、そう述べる', async () => {
    const dist = fakeDist();
    const here = emptyDirFor('hangar cwd-');
    fakeNode(path.join(here, 'node'));
    const home = emptyDirFor('hangar home-');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: 'node' }));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: home, HOME: emptyDirFor('hangar userhome-') }, here);
    expect(r.code, r.stdout).toBe(1);
    expect(r.stderr).toContain('  node: 絶対パスではありません');
  });

  it('アーキテクチャが合わない Node は掴まない。版だけが合う Rosetta の x64 を先に見つけても飛ばす', async () => {
    // 同梱のネイティブモジュールは ABI に縛られるので、版が合っても別のアーキでは読めない。
    // アプリ本体（node.rs）は版とアーキの両方を見る。
    // ここも揃える。
    const dist = fakeDist();
    const nodes = emptyDirFor('hangar nodes-');
    // 「別のアーキ」は走っている機械によって変わる。arm64 の Mac では x64 が、x64 の Linux では arm64 が相手になる。
    // ここを x64 に決め打ちすると、x64 の機械では「合っている Node」を作ってしまい、試験が主張を失う。
    const otherArch = process.arch === 'x64' ? 'arm64' : 'x64';
    const wrong = fakeNode(path.join(nodes, otherArch, 'node'), UNREACHABLE_API, otherArch);
    const home = emptyDirFor('hangar home-');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: wrong }));
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_HOME: home, HOME: emptyDirFor('hangar userhome-') });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Node ${UNREACHABLE_API}.0 以上（${process.arch}）が見つかりません`);
    expect(r.stderr).toContain(`  ${wrong}: v${fakeVersion(UNREACHABLE_API)} ${otherArch}（${process.arch} 用が必要です）`);

    // 同じ並びに正しいアーキの Node があれば、そちらを採る。
    const right = fakeNode(path.join(nodes, 'ok', 'node'));
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: wrong }));
    const r2 = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_NODE: right, HANGAR_HOME: home, HOME: emptyDirFor('hangar userhome-') });
    expect(r2.code, r2.stderr).toBe(0);
    expect(JSON.parse(r2.stdout).node).toBe(right);
  });

  it('候補が前置きの行を出しても、健全な Node を取り逃がさない', async () => {
    const dist = fakeDist();
    const at = path.join(emptyDirFor('hangar nodes-'), 'noisy', 'node');
    fakeNode(at);
    const body = fs.readFileSync(at, 'utf8').replace('if [ "$1" = "-p" ]; then', 'if [ "$1" = "-p" ]; then echo "(node:1) Warning: x";');
    expect(body).not.toBe(fs.readFileSync(at, 'utf8'));
    fs.writeFileSync(at, body);
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_NODE: at, HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(at);
  });

  it('候補が後置きの行を出しても、健全な Node を取り逃がさない', async () => {
    // node.rs の parse_probe は行を後ろから探すので、後置きの行があっても読み取る。
    // bin/hangar も同じ扱いにする。
    const dist = fakeDist();
    const at = path.join(emptyDirFor('hangar nodes-'), 'noisy', 'node');
    fakeNode(at);
    const body = fs.readFileSync(at, 'utf8').replace('exit 0; fi', 'echo "trailing junk"; exit 0; fi');
    fs.writeFileSync(at, body);
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_NODE: at, HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(at);
  });

  it('symlink 経由でも実体の dist を使う。多段でも、相対のリンク先でも、空白を含むパスでも', async () => {
    // docs/install.md が案内する /usr/local/bin/hangar はリンクである。
    // 実体まで辿らないと dist が /usr/local になり、配布版だけを持つ利用者はどこにも入れない。
    const dist = fakeDist();
    const node = fakeNode(path.join(emptyDirFor('hangar nodes-'), 'n d', 'node'));
    const a = emptyDirFor('hangar link a-');
    const b = emptyDirFor('hangar link b-');
    // 1 段目は相対のリンク先。2 段目はリンクへのリンク。
    fs.symlinkSync(path.relative(a, path.join(dist, 'bin/hangar')), path.join(a, 'hangar'));
    fs.symlinkSync(path.join(a, 'hangar'), path.join(b, 'hangar'));

    const r = await runHangar(path.join(b, 'hangar'), [], { HANGAR_NODE: node, HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ui: path.join(dist, 'ui'), cloud: null });
  });

  it('利用者が HANGAR_CLOUD_DIR を決めていれば、そのまま CLI へ渡る（開発用の上書きを残す）', async () => {
    const dist = fakeDist();
    const node = fakeNode(path.join(emptyDirFor('hangar nodes-'), 'n d', 'node'));
    const mine = emptyDirFor('hangar cloud-');
    const r = await runHangar(path.join(dist, 'bin/hangar'), [], { HANGAR_NODE: node, HANGAR_CLOUD_DIR: mine, HANGAR_HOME: emptyDirFor('hangar home-'), HOME: emptyDirFor('hangar userhome-') });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).cloud).toBe(mine);
  });

  // `echo CODE | hangar cloud join-request <url>` や `hangar recover` は、利用者の標準入力を CLI が読む。
  // 候補を回す作りが標準入力を候補の一覧に差し替えると、CLI には利用者の入力が渡らない。
  describe('利用者の標準入力', () => {
    /** cli.mjs の代わりに、標準入力を最後まで読み、読んだ中身と、選ばれた node を印字する。 */
    function stdinDist(): string {
      const dist = fakeDist();
      fs.writeFileSync(
        path.join(dist, 'cli.mjs'),
        "import fs from 'node:fs';\n" +
          "console.log(JSON.stringify({ stdin: fs.readFileSync(0, 'utf8'), node: process.env.HANGAR_TEST_SHIM ?? null, args: process.argv.slice(2) }));\n",
      );
      return dist;
    }

    /** 探りの node -p で標準入力を読み切ってしまう node（包みの script にありうる形）。 */
    function drainingNode(at: string, napi = UNREACHABLE_API): string {
      fakeNode(at, napi);
      fs.writeFileSync(at, fs.readFileSync(at, 'utf8').replace('if [ "$1" = "-p" ]; then ', 'if [ "$1" = "-p" ]; then cat >/dev/null; '));
      return at;
    }

    const runWithInput = (bin: string, args: string[], input: string, env: NodeJS.ProcessEnv) =>
      spawnSync(bin, args, { input, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', LANG: 'ja_JP.UTF-8', ...env } });

    it('パイプで渡した標準入力が、そのまま CLI に渡る', () => {
      const dist = stdinDist();
      const node = fakeNode(path.join(emptyDirFor('hangar nodes-'), 'n d', 'node'));
      const input = 'ABCD-1234\n2 行目\n';
      const r = runWithInput(path.join(dist, 'bin/hangar'), ['cloud', 'join-request', 'https://example.invalid'], input, {
        HANGAR_NODE: node,
        HANGAR_HOME: emptyDirFor('hangar home-'),
        HOME: emptyDirFor('hangar userhome-'),
      });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ stdin: input, node, args: ['cloud', 'join-request', 'https://example.invalid'] });
    });

    it('探りの node が標準入力を読んでも、利用者の入力も候補の一覧も食われない', () => {
      const dist = stdinDist();
      const nodes = emptyDirFor('hangar nodes-');
      // 先に見る HANGAR_NODE は版が足りずに外れ、次の nodePath が選ばれる。どちらも探りで標準入力を読み切る。
      const old = drainingNode(path.join(nodes, 'old', 'node'), 1);
      const good = drainingNode(path.join(nodes, 'good', 'node'));
      const home = emptyDirFor('hangar home-');
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: good }));
      const input = 'recovery words\n';
      const r = runWithInput(path.join(dist, 'bin/hangar'), ['recover'], input, { HANGAR_NODE: old, HANGAR_HOME: home, HOME: emptyDirFor('hangar userhome-') });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ stdin: input, node: good, args: ['recover'] });
    });
  });
});

describe('bundleServer が途中で失敗したとき', () => {
  it('git が追跡している .gitkeep を消したまま残さない', async () => {
    const out = emptyDirFor('hangar-dist-');
    const ui = emptyDirFor('hangar-ui-');
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>bundled-ui</title>');
    fs.writeFileSync(path.join(out, '.gitkeep'), '');

    // entryPoints が見つからず esbuild が投げる。emptyDir の後、最後の書き直しより前である。
    await expect(bundleServer({ repoRoot: path.join(out, 'no-such-repo'), outDir: out, uiDist: ui, buildNodeMajor: BUNDLE_NODE_MAJOR })).rejects.toThrow();
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.existsSync(path.join(out, '.gitkeep'))).toBe(true);
  });
});

/** 束の中の全ファイルを、束の根からの相対パス（/ 区切り）で返す。 */
const listAll = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'));

/**
 * 同梱する prebuild は target 別に決まる。
 * 他の target のものが 1 つでも入ると、配布物が太る（node-pty の win32 だけで 58MB）。
 * 束の作り方は、作る機械に依らない。macOS でも Linux でも Windows 向けの束を作れて、中身は同じになる。
 */
describe('bundleServer の target 別の同梱物', () => {
  const make = async (target: BundleTarget): Promise<string> => {
    const out = tmp('hangar-dist-');
    const ui = tmp('hangar-ui-');
    dirs.push(out, ui);
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>bundled-ui</title>');
    await bundleServer({ repoRoot, outDir: out, uiDist: ui, target, buildNodeMajor: BUNDLE_NODE_MAJOR });
    return out;
  };

  // 束は CI と同じ Node 22 で作る。manifest に書くのは規則の値（nodeApi、nodeMin）で、作る Node の版ではない。
  // ネイティブモジュールは Node-API で作られていて、作る Node の版に縛られないが、作る道筋は 1 つに固めておく。
  it('束を作る Node は 22 に固定し、別のメジャー版の Node で作ろうとしたら、何も書かずに止まる', async () => {
    expect(BUNDLE_NODE_MAJOR).toBe(22);
    const out = tmp('hangar-dist-');
    dirs.push(out);
    fs.writeFileSync(path.join(out, 'keep.txt'), 'x');
    await expect(bundleServer({ repoRoot, outDir: out, uiDist: tmp('hangar-ui-'), target: 'darwin-arm64', buildNodeMajor: 24 })).rejects.toThrow(/Node 22.*24|24.*Node 22/s);
    expect(fs.readdirSync(out)).toEqual(['keep.txt']);
  });

  // 起動の失敗のカードは、Rust 側が版を渡さなかったときに同じ値を書く。
  it('起動の失敗のカード（boot-fail.js）が既定に使う値は、規則の値（nodeRule.ts）と同じ', async () => {
    const bootFail = (await import(pathToFileURL(path.join(repoRoot, 'apps/desktop/loading/boot-fail.js')).href)) as { DEFAULT_NODE_MIN: string; DEFAULT_NODE_API: number };
    expect(bootFail.DEFAULT_NODE_MIN).toBe(NODE_MIN_LABEL);
    expect(bootFail.DEFAULT_NODE_API).toBe(NODE_API_MIN);
  });

  // hangar.cmd は JSON を読めないので、Node が 1 つも無いときの文に版を書いておく。規則の値と同じにする。
  it('hangar.cmd の、Node が無いときの文の版は、規則の値と同じ', () => {
    const cmd = fs.readFileSync(path.join(repoRoot, 'apps/desktop/scripts/hangar.cmd'), 'utf8');
    expect(cmd).toContain(`Node.js ${NODE_MIN_LABEL} or later`);
  });

  // hangar.cmd は、launch-cli.mjs を読めない古い Node を飛ばす。飛ばす境目は、launch-cli.mjs を作るときの target と同じ版である。
  it('hangar.cmd が飛ばす古い Node の境目は、launch-cli.mjs の target の版と同じ', () => {
    const cmd = fs.readFileSync(path.join(repoRoot, 'apps/desktop/scripts/hangar.cmd'), 'utf8');
    const floors = [...cmd.matchAll(/GEQ (\d+)/g)].map((x) => Number(x[1]));
    expect(floors.length).toBeGreaterThan(0);
    for (const f of floors) expect(f).toBe(LAUNCHER_MIN_NODE);
    const src = fs.readFileSync(path.join(repoRoot, 'apps/desktop/scripts/bundle-server.ts'), 'utf8');
    expect(src).toContain('target: `node${LAUNCHER_MIN_NODE}`');
  });

  it('対応する target は darwin-arm64、win32-x64、linux-x64、linux-arm64 だけである', () => {
    expect([...BUNDLE_TARGETS]).toEqual(['darwin-arm64', 'win32-x64', 'linux-x64', 'linux-arm64']);
    expect(hostBundleTarget('darwin', 'arm64')).toBe('darwin-arm64');
    expect(hostBundleTarget('win32', 'x64')).toBe('win32-x64');
    expect(hostBundleTarget('linux', 'x64')).toBe('linux-x64');
    expect(hostBundleTarget('linux', 'arm64')).toBe('linux-arm64');
    // 作らないものは、黙って別の target の束にせず、無いと答える。
    expect(hostBundleTarget('darwin', 'x64')).toBeUndefined();
    expect(hostBundleTarget('win32', 'arm64')).toBeUndefined();
    expect(hostBundleTarget('linux', 'arm')).toBeUndefined();
  });

  it.each(['linux-x64', 'linux-arm64'] as const)('%s：その arch の prebuild だけを置き、Windows 用の物を置かない', async (target) => {
    const out = await make(target);
    const files = listAll(out);
    expect(files).toContain('bin/hangar');
    expect(files).toContain('server.mjs');
    expect(files).toContain('cli.mjs');
    expect(files).toContain(`node_modules/better-sqlite3/prebuilds/${target}.node`);
    expect(files.filter((f) => f.includes('prebuilds/') && !f.includes(target))).toEqual([]);
    expect(files).not.toContain('bin/hangar.cmd');
    expect(files).not.toContain('launch-cli.mjs');
    expect(JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')).arch).toBe(target.split('-')[1]);
  });

  it('darwin-arm64：darwin の prebuild と bin/hangar（sh）だけで、Windows 用の物を置かない', async () => {
    const out = await make('darwin-arm64');
    const files = listAll(out);
    expect(files).toContain('bin/hangar');
    expect(files).toContain('node_modules/better-sqlite3/prebuilds/darwin-arm64.node');
    expect(files).toContain('node_modules/node-pty/prebuilds/darwin-arm64/pty.node');
    expect(files).toContain('node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper');
    expect(files.filter((f) => f.includes('prebuilds/') && !f.includes('darwin-arm64'))).toEqual([]);
    expect(files).not.toContain('bin/hangar.cmd');
    expect(files).not.toContain('launch-cli.mjs');
    expect(JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')).arch).toBe('arm64');
  });

  it('win32-x64：win32 の prebuild と bin/hangar.cmd、Git Bash 用の bin/hangar、launch-cli.mjs を置き、darwin 用の物を置かない', async () => {
    const out = await make('win32-x64');
    const files = listAll(out);
    expect(files).toContain('bin/hangar.cmd');
    expect(files).toContain('launch-cli.mjs');
    expect(files).toContain('hangar-run.mjs');
    expect(files).toContain('hangar-serve.mjs');
    expect(files).toContain('node_modules/better-sqlite3/prebuilds/win32-x64.node');
    // ConPTY（Windows 11 の疑似端末）が要るものが揃っている。node-pty 1.2 で winpty をやめたので、pty.node は無い。
    for (const f of ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe']) {
      expect(files, f).toContain(`node_modules/node-pty/prebuilds/win32-x64/${f}`);
    }
    expect(files.filter((f) => f.includes('prebuilds/') && !f.includes('win32-x64'))).toEqual([]);
    // デバッグの記号（.pdb）は実行に要らず、node-pty だけで 22MB ある。
    expect(files.filter((f) => f.endsWith('.pdb'))).toEqual([]);
    expect(dirSize(path.join(out, 'node_modules'))).toBeLessThan(15 * 1024 * 1024);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')).arch).toBe('x64');
    // cmd が呼ぶ入口は、束の外の依存を持たず、そのまま動く 1 ファイルである。
    expect(fs.readFileSync(path.join(out, 'launch-cli.mjs'), 'utf8')).not.toMatch(/^import[^\n]* from "(?!node:)/m);
    // hangar.cmd は CRLF で、束の根の launch-cli.mjs を呼ぶ。
    const cmd = fs.readFileSync(path.join(out, 'bin/hangar.cmd'), 'utf8');
    expect(cmd).toContain('launch-cli.mjs');
    expect(cmd.split('\n').every((l) => l === '' || l.endsWith('\r'))).toBe(true);
    // Git Bash 用の bin/hangar は、拡張子の無い sh で、LF だけで、束の根の launch-cli.mjs と hangar.cmd を呼ぶ（macOS の bin/hangar とは別物）。
    const sh = fs.readFileSync(path.join(out, 'bin/hangar'), 'utf8');
    expect(sh.startsWith('#!/bin/sh\n')).toBe(true);
    expect(sh).not.toContain('\r');
    expect(sh).toContain('launch-cli.mjs');
    expect(sh).toContain('hangar.cmd');
    expect(sh).toBe(fs.readFileSync(path.join(repoRoot, 'apps/desktop/scripts/hangar-gitbash.sh'), 'utf8'));
  });

  // bin/hangar（Git Bash 用）も、launch-cli.mjs を読めない古い Node を飛ばす。境目は hangar.cmd と同じく、launch-cli.mjs の target の版である。
  it('bin/hangar（Git Bash 用）が飛ばす古い Node の境目は、launch-cli.mjs の target の版と同じ', () => {
    const sh = fs.readFileSync(path.join(repoRoot, 'apps/desktop/scripts/hangar-gitbash.sh'), 'utf8');
    const floors = [...sh.matchAll(/-ge (\d+)/g)].map((x) => Number(x[1]));
    expect(floors.length).toBeGreaterThan(0);
    for (const f of floors) expect(f).toBe(LAUNCHER_MIN_NODE);
  });
});

// Git Bash 用の shim を、ローカルの sh で動かす。cygpath が無い機械では、パスの変換は何もしない形になる。
// Windows の実機で Git Bash から動かすことは、CI の windows ジョブ（windows-installer の action）が見る。
describe.skipIf(process.platform === 'win32')('bin/hangar（Git Bash 用の shim）', () => {
  const shimSrc = path.join(repoRoot, 'apps/desktop/scripts/hangar-gitbash.sh');

  /** 束の形の作り物。launch-cli.mjs は受け取った引数を JSON で印字し、HANGAR_EXIT があればその終了コードで終わる。空白を含むパスに置く。 */
  function shimDist(): string {
    const dist = path.join(tmp('hangar shim-'), 'Hangar app');
    dirs.push(path.dirname(dist));
    fs.mkdirSync(path.join(dist, 'bin'), { recursive: true });
    fs.copyFileSync(shimSrc, path.join(dist, 'bin/hangar'));
    fs.writeFileSync(
      path.join(dist, 'launch-cli.mjs'),
      "console.log(JSON.stringify(process.argv.slice(2)));\nprocess.exit(Number(process.env.HANGAR_EXIT ?? 0));\n",
    );
    return dist;
  }

  /** 実行できる小さなスクリプト（node や cmd.exe の身代わり）を置く。 */
  function fakeBin(dir: string, name: string, body: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, name);
    fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return f;
  }

  const run = (dist: string, args: string[], env: Record<string, string>) =>
    spawnSync('/bin/sh', [path.join(dist, 'bin/hangar'), ...args], { encoding: 'utf8', env: { HOME: os.tmpdir(), ...env } });

  it('PATH の node で launch-cli.mjs を動かし、引数をそのまま渡し、終了コードを返す', () => {
    const dist = shimDist();
    const nodeDir = path.dirname(process.execPath);
    const args = ['status', 'a b', '$HOME', '*', "it's", '"q"', '&', '%PATH%', ''];
    const r = run(dist, args, { PATH: `${nodeDir}:/usr/bin:/bin`, HANGAR_EXIT: '7' });
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual(args);
    expect(r.status).toBe(7);
  });

  it('HANGAR_NODE を PATH の node より先に使う。HANGAR_NODE が使えなければ PATH の node に進む', () => {
    const dist = shimDist();
    const nodeDir = tmp('hangar shimnode-');
    dirs.push(nodeDir);
    // 身代わりの node は `-p` に 22 と答えれば合い、ほかの呼ばれ方には引数を印字する。
    const good = fakeBin(path.join(nodeDir, 'a b'), 'node', 'case "$1" in -p) echo 22;; *) echo "ran $@";; esac');
    const r1 = run(dist, ['x'], { PATH: '/usr/bin:/bin', HANGAR_NODE: good });
    expect(r1.stdout.trim()).toMatch(/^ran .*launch-cli\.mjs x$/);
    const r2 = run(dist, ['x'], { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HANGAR_NODE: '/no/such/node' });
    expect(JSON.parse(r2.stdout)).toEqual(['x']);
  });

  it('PATH の node が無い、または古い（Node 16 未満）ときは hangar.cmd に渡す。引数もそのまま渡す', () => {
    const dist = shimDist();
    fs.writeFileSync(path.join(dist, 'bin/hangar.cmd'), '');
    const bin = tmp('hangar shimbin-');
    dirs.push(bin);
    fakeBin(bin, 'cmd.exe', 'printf "%s\\n" "$@"');
    const want = ['//c', path.join(dist, 'bin/hangar.cmd'), 'status', 'a b'];
    // node が PATH に無い。
    const r1 = run(dist, ['status', 'a b'], { PATH: `${bin}:/usr/bin:/bin` });
    if (!fs.existsSync('/usr/bin/node') && !fs.existsSync('/bin/node')) expect(r1.stdout.trimEnd().split('\n')).toEqual(want);
    // node が古い。
    fakeBin(bin, 'node', 'echo 14');
    const r2 = run(dist, ['status', 'a b'], { PATH: `${bin}:/usr/bin:/bin` });
    expect(r2.stdout.trimEnd().split('\n')).toEqual(want);
    // node が壊れていて数を返さない。
    fakeBin(bin, 'node', 'echo oops; exit 1');
    const r3 = run(dist, ['status', 'a b'], { PATH: `${bin}:/usr/bin:/bin` });
    expect(r3.stdout.trimEnd().split('\n')).toEqual(want);
  });

  it('パイプで渡した標準入力が、そのまま launch-cli.mjs に渡る', () => {
    const dist = shimDist();
    fs.writeFileSync(path.join(dist, 'launch-cli.mjs'), "import fs from 'node:fs';\nconsole.log(JSON.stringify(fs.readFileSync(0, 'utf8')));\n");
    const input = 'ABCD-1234\n';
    const r = spawnSync('/bin/sh', [path.join(dist, 'bin/hangar'), 'recover'], {
      input,
      encoding: 'utf8',
      env: { HOME: os.tmpdir(), PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
    });
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toBe(input);
  });
});

describe('launch-cli（Windows の bin/hangar.cmd が呼ぶ入口）', () => {
  const napi = Number(process.versions.napi);
  const version = process.versions.node;
  /** 走っている Node に合う manifest。 */
  const fits = (arch: string = process.arch) => ({ version: '0.0.0', nodeApi: napi, nodeMin: '22.14', arch });
  /** どの実物の Node も合わない manifest。 */
  const unreachable = { version: '0.0.0', nodeApi: 99, nodeMin: '99.0', arch: process.arch };

  /** 作り物の dist。launch-cli.mjs は実物と同じ作り方で作り、cli.mjs は受け取った引数と環境を印字するだけの物に替える。 */
  async function fakeLaunchDist(manifest: object | null): Promise<string> {
    const dist = tmp('hangar dist-');
    dirs.push(dist);
    await buildLauncher(path.join(dist, 'launch-cli.mjs'));
    fs.writeFileSync(
      path.join(dist, 'cli.mjs'),
      'console.log(JSON.stringify({ ui: process.env.HANGAR_UI_DIST, args: process.argv.slice(2), node: process.execPath, launched: process.env.HANGAR_LAUNCHED ?? null }));\n',
    );
    if (manifest) fs.writeFileSync(path.join(dist, 'manifest.json'), JSON.stringify(manifest) + '\n');
    // 入口は自分のディレクトリを実体のパスで知る（macOS の /var は /private/var、Windows の短い名前）。比べる側も実体にそろえるため、実在させておく。
    fs.mkdirSync(path.join(dist, 'ui'));
    return dist;
  }

  /** 印字された UI のディレクトリが、dist の ui と同じ実体であること。 */
  const sameUi = (printed: string | undefined, dist: string): boolean =>
    printed !== undefined && fs.realpathSync.native(printed) === fs.realpathSync.native(path.join(dist, 'ui'));

  const run = (dist: string, args: string[], env: NodeJS.ProcessEnv = {}): Ran => {
    const r = spawnSync(process.execPath, [path.join(dist, 'launch-cli.mjs'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, HANGAR_NODE: '', HANGAR_LAUNCHED: '', ...env },
    });
    return { stdout: r.stdout, stderr: r.stderr, code: r.status ?? -1 };
  };

  it('走っている Node が manifest と合えば、そのまま cli.mjs を動かし、UI のディレクトリを渡す', async () => {
    const dist = await fakeLaunchDist(fits());
    const r = run(dist, ['status', '--port', '4231']);
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { ui?: string; args: string[]; node: string };
    expect(sameUi(out.ui, dist)).toBe(true);
    expect(out.args).toEqual(['status', '--port', '4231']);
    expect(out.node).toBe(process.execPath);
  });

  it('どの候補も合わなければ、探した Node と次の操作を述べて exit 1 になる', async () => {
    const dist = await fakeLaunchDist(unreachable);
    const home = emptyDirFor('hangar home-');
    // 文の言語は設定か OS の言語で決まる。この機械の言語に左右されないよう、設定で日本語に決める。
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ language: 'ja' }));
    const r = run(dist, [], { HANGAR_HOME: home, HANGAR_NODE: process.execPath });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Node 99.0 以上（${process.arch}）が見つかりません`);
    expect(r.stderr).toContain('Node-API 99 を使うため');
    expect(r.stderr).toContain('winget install -e --id OpenJS.NodeJS.LTS');
    expect(r.stderr).toContain('HANGAR_NODE');
    expect(r.stderr).toContain(path.join(home, 'settings.json'));
  });

  it('設定の言語が英語なら、見つからないときの文も英語で述べる', async () => {
    const dist = await fakeLaunchDist(unreachable);
    const home = emptyDirFor('hangar home-');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ language: 'en' }));
    const r = run(dist, [], { HANGAR_HOME: home, HANGAR_NODE: process.execPath });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Node 99.0 or later (${process.arch}) was not found.`);
    expect(r.stderr).toContain('winget install -e --id OpenJS.NodeJS.LTS');
    expect(r.stderr).toContain('nvm install 99');
    expect(r.stderr).not.toContain('見つかりません');
  });

  // 英語の OS で入れたばかりの状態（設定が無い）。Rust 側のカード、サーバ、UI と同じく、OS の表示言語で英語になる。
  it('設定が無ければ OS の表示言語で述べ、設定は書かない（書くのはRust 側かサーバ）', async () => {
    const dist = await fakeLaunchDist(unreachable);
    const home = emptyDirFor('hangar home-');
    const r = run(dist, [], { HANGAR_HOME: home, HANGAR_NODE: process.execPath, HANGAR_OS_LANGUAGE: 'en' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Node 99.0 or later (${process.arch}) was not found.`);
    expect(r.stderr).not.toContain('見つかりません');
    expect(fs.existsSync(path.join(home, 'settings.json'))).toBe(false);
  });

  it('設定はあるが言語が無い（OS に合わせる前からの利用者）なら、英語の OS でも日本語で述べる', async () => {
    const dist = await fakeLaunchDist(unreachable);
    const home = emptyDirFor('hangar home-');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: null }));
    const r = run(dist, [], { HANGAR_HOME: home, HANGAR_NODE: process.execPath, HANGAR_OS_LANGUAGE: 'en' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Node 99.0 以上（${process.arch}）が見つかりません`);
  });

  it('manifest.json が無ければ、何が起きたかを述べて止まる', async () => {
    const dist = await fakeLaunchDist(null);
    const r = run(dist, []);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('manifest.json');
    expect(r.stderr).toContain('再インストールしてください');
  });

  it('manifest.json が壊れていれば、版を読めないと述べて止まる', async () => {
    const dist = await fakeLaunchDist({ version: '0.0.0' });
    const r = run(dist, []);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('manifest.json');
  });

  it('0.6.0 までの manifest（メジャー版だけ）も、版を読めないと述べて止まる', async () => {
    const dist = await fakeLaunchDist({ version: '0.0.0', nodeMajor: 22, arch: process.arch });
    const r = run(dist, []);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('manifest.json');
  });

  // 偽の node は sh で書くので、Windows では作らない。選び方そのものは下の chooseNode の試験が縛る。
  it.skipIf(onWindows)('走っている Node が合わないとき、settings.json の nodePath の Node へ引数ごと渡し直す', async () => {
    const otherArch = process.arch === 'x64' ? 'arm64' : 'x64';
    const dist = await fakeLaunchDist(fits(otherArch));
    const nodes = emptyDirFor('hangar nodes-');
    const fake = path.join(nodes, 'n d', 'node');
    fs.mkdirSync(path.dirname(fake));
    // 探り（-p）にだけ、manifest に合う答えを名乗る。それ以外は実物の node へ渡す。
    fs.writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "-p" ]; then echo "v${version} ${otherArch} ${napi}"; exit 0; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    fs.chmodSync(fake, 0o755);
    const home = emptyDirFor('hangar home-');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: fake }));
    const r = run(dist, ['url', '--port', '4231'], { HANGAR_HOME: home });
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { ui?: string; args: string[] };
    expect(sameUi(out.ui, dist)).toBe(true);
    expect(out.args).toEqual(['url', '--port', '4231']);
  });

  // 渡し直しの印は、渡された側が読んだらすぐ消す。cli.mjs と、hangar start が起動するサーバ、tmux、ペインへ持ち込まない。
  it('渡し直しの印 HANGAR_LAUNCHED は、cli.mjs を読む前に環境から消す', async () => {
    const dist = await fakeLaunchDist(fits());
    const r = run(dist, ['url'], { HANGAR_LAUNCHED: '1' });
    expect(r.code, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as { launched: string | null }).launched).toBeNull();
  });

  // Rust 側（node.rs）は nodePath を絶対パスとしてしか読まない。名前だけの nodePath を PATH から引くと、アプリと CLI で使う Node が食い違う。
  it('設定の nodePath が絶対パスでなければ、PATH から引かずに「ありません」と扱う', async () => {
    const dist = await fakeLaunchDist(unreachable);
    const home = emptyDirFor('hangar home-');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: 'node', language: 'ja' }));
    const r = run(dist, [], { HANGAR_HOME: home });
    expect(r.code).toBe(1);
    const line = r.stderr.split(/\r?\n/).find((l) => /^\s+\d+\. node：/.test(l));
    expect(line, r.stderr).toContain('ありません');
  });

  it('どの候補も合わなければ、確認したパスを検索した順に挙げ、それぞれが合わなかった理由を述べる', async () => {
    const dist = await fakeLaunchDist(unreachable);
    const home = emptyDirFor('hangar home-');
    const missing = path.join(emptyDirFor('hangar nodes-'), 'none', 'node.exe');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ nodePath: missing, language: 'ja' }));
    const r = run(dist, [], { HANGAR_HOME: home, HANGAR_NODE: process.execPath });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`実行中の Node：${version}（${process.arch}）`);
    expect(r.stderr).toContain('確認したパス');
    const lines = r.stderr.split(/\r?\n/);
    // 調べた場所の行（番号付き）の中で探す。
    const at = (p: string) => lines.findIndex((l) => /^\s+\d+\. /.test(l) && l.includes(p));
    expect(at(process.execPath)).toBeGreaterThan(-1);
    expect(at(missing)).toBeGreaterThan(at(process.execPath));
    expect(lines[at(process.execPath)]).toContain(`Node ${version}（${process.arch}）`);
    expect(lines[at(process.execPath)]).toContain(`Node ${UNREACHABLE_API}.0 以上が必要です`);
    expect(lines[at(missing)]).toContain('ありません');
  });

  describe('chooseNode', () => {
    const want = { napi: 10, min: '22.14', arch: 'x64' };
    const answers: Record<string, ProbeResult> = {
      'C:\\a\\node.exe': 'failed',
      'C:\\b\\node.exe': { version: '20.18.0', napi: 9, arch: 'x64' },
      'C:\\c\\node.exe': { version: '22.14.0', napi: 10, arch: 'arm64' },
      'C:\\d\\node.exe': { version: '24.18.0', napi: 10, arch: 'x64' },
      'C:\\e\\node.exe': { version: '22.14.0', napi: 10, arch: 'x64' },
      'C:\\m\\node.exe': 'missing',
    };
    it('先頭から見て、Node-API もアーキも合う最初の 1 つを採る。新しい版も採り、起動できない候補や古い版は飛ばす', () => {
      expect(chooseNode(Object.keys(answers), want, (p) => answers[p]!).node).toBe('C:\\d\\node.exe');
    });
    it('採るまでに調べた候補と、その答えを順に返す', () => {
      expect(chooseNode(Object.keys(answers), want, (p) => answers[p]!).tried).toEqual([
        { node: 'C:\\a\\node.exe', result: 'failed' },
        { node: 'C:\\b\\node.exe', result: { version: '20.18.0', napi: 9, arch: 'x64' } },
        { node: 'C:\\c\\node.exe', result: { version: '22.14.0', napi: 10, arch: 'arm64' } },
        { node: 'C:\\d\\node.exe', result: { version: '24.18.0', napi: 10, arch: 'x64' } },
      ]);
    });
    it('1 つも合わなければ node は undefined で、調べた候補を全部返す', () => {
      const got = chooseNode(['C:\\a\\node.exe', 'C:\\m\\node.exe', 'C:\\c\\node.exe'], want, (p) => answers[p]!);
      expect(got.node).toBeUndefined();
      expect(got.tried.map((t) => t.node)).toEqual(['C:\\a\\node.exe', 'C:\\m\\node.exe', 'C:\\c\\node.exe']);
    });
    it('同じ場所を 2 度は探らない。Windows のパスなので大文字小文字は区別しない', () => {
      const seen: string[] = [];
      chooseNode(['C:\\a\\node.exe', 'C:\\a\\node.exe', 'c:\\A\\NODE.EXE', 'C:\\b\\node.exe'], want, (p) => (seen.push(p), 'failed'));
      expect(seen).toEqual(['C:\\a\\node.exe', 'C:\\b\\node.exe']);
    });
    // Rust 側（node.rs）と設定の確かめ（nodeRule.ts）と同じサンプルの表で、同じ答えになる。
    it('サンプルの表（node-rule-cases.json）のとおりに採る', () => {
      const table = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/server/src/config/node-rule-cases.json'), 'utf8')) as {
        need: { napi: number; min: string; arch: string };
        cases: { answer: string; version?: string; napi?: number; arch?: string; fit: 'ok' | 'version' | 'arch' | null; fitOnWindows?: string }[];
      };
      for (const c of table.cases) {
        if (c.fit === null) continue;
        const r: ProbeResult = { version: c.version!, napi: c.napi!, arch: c.arch! };
        // この入口は Windows だけで動くので、どの OS の上で試験しても、Windows の答え（fitOnWindows）で採るかどうかを見る。
        expect(chooseNode(['C:\\n\\node.exe'], table.need, () => r).node, c.answer).toBe((c.fitOnWindows ?? c.fit) === 'ok' ? 'C:\\n\\node.exe' : undefined);
      }
    });
    // Windows で Node 24.0 から 24.15 は黙って落ちる（nodejs/node#63620）。ほかに合う候補があればそちらを採る。
    it('Node 24.15 は飛ばし、後ろの 24.16 以上や 22 系を採る', () => {
      const got: Record<string, ProbeResult> = {
        'C:\\a\\node.exe': { version: '24.15.0', napi: 10, arch: 'x64' },
        'C:\\b\\node.exe': { version: '24.0.0', napi: 10, arch: 'x64' },
        'C:\\c\\node.exe': { version: '22.14.0', napi: 10, arch: 'x64' },
        'C:\\d\\node.exe': { version: '24.16.0', napi: 10, arch: 'x64' },
      };
      const r = chooseNode(Object.keys(got), want, (p) => got[p]!);
      expect(r.node).toBe('C:\\c\\node.exe');
      expect(r.tried.map((t) => t.node)).toEqual(['C:\\a\\node.exe', 'C:\\b\\node.exe', 'C:\\c\\node.exe']);
      expect(chooseNode(['C:\\a\\node.exe', 'C:\\d\\node.exe'], want, (p) => got[p]!).node).toBe('C:\\d\\node.exe');
      expect(chooseNode(['C:\\a\\node.exe', 'C:\\b\\node.exe'], want, (p) => got[p]!).node).toBeUndefined();
    });
  });

  describe('describeNotFound', () => {
    const want = { napi: 10, min: '22.14', arch: 'x64' };
    const v24 = { version: '24.18.0', napi: 10, arch: 'ia32' };
    const tried = [
      { node: 'C:\\Program Files\\nodejs\\node.exe', result: 'missing' as const },
      { node: 'C:\\fnm\\node.exe', result: { version: '20.18.0', napi: 9, arch: 'x64' } },
      { node: 'C:\\x\\node.exe', result: 'failed' as const },
      { node: 'C:\\y\\node.exe', result: 'timeout' as const },
      { node: 'C:\\z\\node.exe', result: { version: '22.14.0', napi: 10, arch: 'arm64' } },
    ];
    it('検索した順に番号を振り、ファイルが無い、応答しない、タイムアウト、バージョンが古い、アーキテクチャが違う、を分けて書く', () => {
      const text = describeNotFound(want, { path: 'C:\\fnm\\node.exe', result: { version: '20.18.0', napi: 9, arch: 'x64' } }, tried, 'C:\\Users\\me\\.agent-hangar\\settings.json');
      expect(text).toContain('Node 22.14 以上（x64）が見つかりません。');
      expect(text).toContain('Hangar のデータベースとターミナルのネイティブモジュールは Node-API 10 を使うため、Node 22.14 以上が必要です。');
      expect(text).toContain('実行中の Node：20.18.0（x64）、C:\\fnm\\node.exe');
      const lines = text.split('\n');
      expect(lines).toContain('  1. C:\\Program Files\\nodejs\\node.exe：ありません');
      expect(lines).toContain('  2. C:\\fnm\\node.exe：Node 20.18.0（x64）。Node 22.14 以上が必要です');
      expect(lines).toContain('  3. C:\\x\\node.exe：起動できないか、Node として応答しません');
      expect(lines).toContain('  4. C:\\y\\node.exe：5 秒以内に応答しませんでした（タイムアウト）');
      expect(lines).toContain('  5. C:\\z\\node.exe：Node 22.14.0（arm64）。x64 用が必要です');
      expect(text).toContain('HANGAR_NODE');
      expect(text).toContain('C:\\Users\\me\\.agent-hangar\\settings.json');
    });
    // Windows で使えない Node（24.0 から 24.15）しか無いときは、Node 24.16 以上へ更新するよう勧める。
    it('Windows で使えない Node の候補は、その理由を書き、24.16 以上へ更新するよう勧める', () => {
      const bad = { version: '24.15.0', napi: 10, arch: 'x64' };
      const ja = describeNotFound(want, { path: 'C:\\n\\node.exe', result: bad }, [{ node: 'C:\\n\\node.exe', result: bad }], 's.json');
      expect(ja.split('\n')).toContain('  1. C:\\n\\node.exe：Node 24.15.0（x64）。Windows で突然終了することがあるため、Node 24.16 以上へ更新してください');
      expect(ja).toContain('Node 24.0 から 24.15 は Windows で通信時に落ちる不具合があるため、Node 24.16 以上に更新してください。');
      const en = describeNotFound(want, { path: 'C:\\n\\node.exe', result: bad }, [{ node: 'C:\\n\\node.exe', result: bad }], 's.json', 'en');
      expect(en.split('\n')).toContain('  1. C:\\n\\node.exe: Node 24.15.0 (x64), can crash on Windows; update to Node 24.16 or later');
      expect(en).toContain('Node 24.0–24.15 can crash when opening connections on Windows. Update to Node 24.16 or later.');
      expect(en).not.toMatch(/[\u3040-\u30ff\u3400-\u9fff\uff08\uff09\uff1a\u3001\u3002]/);
      // 使えない版が無ければ、この勧めは出ない。
      expect(describeNotFound(want, { path: 'node', result: v24 }, tried, 's.json')).not.toContain('24.16');
    });
    it('候補が 1 つも無ければ、そう述べる', () => {
      const text = describeNotFound(want, { path: 'node', result: v24 }, [], 'settings.json');
      expect(text).toContain('確認したパスはありません');
    });
    // 今の Node（hangar.cmd が見つけて、この入口を動かしている Node）は合わないので、置き換えない入れ方を先に案内する。
    // 公式の zip を別のフォルダに展開する道、nvm-windows、指し方、最後に winget の LTS（今の Node を置き換える）の順である。
    it('入れ方は、今の Node を置き換えない zip を先に、nvm-windows、指し方、置き換える winget の順に案内する', () => {
      const text = describeNotFound(want, { path: 'node', result: v24 }, [], 'C:\\s\\settings.json');
      const lines = text.trimEnd().split('\n');
      const zip = lines.findIndex((l) => l.includes('zip') && l.includes('Node 22') && l.includes('%LOCALAPPDATA%\\Programs\\node22'));
      const nvm = lines.findIndex((l) => l.includes('nvm-windows') && l.includes('nvm install 22'));
      const elsewhere = lines.findIndex((l) => l.includes('HANGAR_NODE') && l.includes('C:\\s\\settings.json'));
      const winget = lines.findIndex((l) => l.includes('winget install -e --id OpenJS.NodeJS.LTS'));
      expect(zip).toBeGreaterThan(-1);
      expect(nvm).toBeGreaterThan(zip);
      expect(elsewhere).toBeGreaterThan(nvm);
      expect(winget).toBeGreaterThan(elsewhere);
      expect(lines[winget]).toContain('置き換わります');
      expect(WINGET_NODE_LTS).toBe('winget install -e --id OpenJS.NodeJS.LTS');
    });
    // 探す場所はRust 側と docs/install.md に合わせる（fnm、Volta、scoop、PATH）。Rust 側の文（node.rs の詳細）と同じ中身である。
    it('nvm-windows の行は、fnm、Volta、scoop と PATH も探すと言い、Rust 側のカードと同じ文にする', () => {
      const me = { path: 'node', result: 'failed' as const };
      expect(describeNotFound(want, me, [], 's.json').split('\n')).toContain('nvm-windows を使う場合は、nvm install 22 でインストールしたバージョンも検出します（fnm、Volta、scoop でインストールしたバージョンと、PATH にあるバージョンも検索します）。');
      expect(describeNotFound(want, me, [], 's.json', 'en').split('\n')).toContain('With nvm-windows, a version installed with nvm install 22 is found too (Hangar also looks in fnm, Volta, scoop, and PATH).');
    });
    it('英語でも、同じ並びで、日本語を混ぜずに書く', () => {
      const text = describeNotFound(want, { path: 'C:\\fnm\\node.exe', result: { version: '20.18.0', napi: 9, arch: 'x64' } }, tried, 'C:\\Users\\me\\.agent-hangar\\settings.json', 'en');
      expect(text.startsWith('Node 22.14 or later (x64) was not found.\n')).toBe(true);
      expect(text).toContain("Hangar's database and terminal parts use Node-API 10, so Node 22.14 or later is needed.");
      expect(text).toContain('Node running now: 20.18.0 (x64), C:\\fnm\\node.exe');
      const lines = text.split('\n');
      expect(lines).toContain('  1. C:\\Program Files\\nodejs\\node.exe: no such file');
      expect(lines).toContain('  2. C:\\fnm\\node.exe: Node 20.18.0 (x64), too old');
      expect(lines).toContain('  3. C:\\x\\node.exe: cannot start it, or it does not answer as Node');
      expect(lines).toContain('  4. C:\\y\\node.exe: no answer in time');
      expect(lines).toContain('  5. C:\\z\\node.exe: Node 22.14.0 (arm64), wrong architecture');
      expect(text).toContain('winget install -e --id OpenJS.NodeJS.LTS');
      expect(text).toContain('nvm install 22');
      expect(text).toContain('HANGAR_NODE');
      expect(text).not.toMatch(/[\u3040-\u30ff\u3400-\u9fff\uff08\uff09\uff1a\u3001\u3002]/);
      const none = describeNotFound(want, { path: 'node', result: 'failed' }, [], 'settings.json', 'en');
      expect(none).toContain('No places to check.');
      expect(none).toContain('Node running now: unknown version, node');
    });
  });

  // 見つからないときの文の言語は、Rust 側のカードと同じ決め方にする（bootfail.rs の choose_language）。
  // 設定の language が ja か en ならそれ、無ければ OS の言語（日本語なら ja、ほかは en）、それも分からなければ日本語。
  describe('cliLanguage', () => {
    // 決め方はサーバの設定の読み込みとRust 側のカードと同じ（packages/server/src/i18n/osLanguage.ts の decideLanguage）。
    it('設定の language、設定はあるが言語が無ければ日本語、設定が無いか読めなければ OS の表示言語（読めなければ英語）', () => {
      expect(cliLanguage('{"language":"en"}', () => 'ja')).toBe('en');
      expect(cliLanguage('{"language":"ja"}', () => 'en')).toBe('ja');
      expect(cliLanguage('{"nodePath":"x"}', () => 'en')).toBe('ja');
      expect(cliLanguage('{"language":"fr"}', () => 'en')).toBe('ja');
      expect(cliLanguage(undefined, () => 'en')).toBe('en');
      expect(cliLanguage(undefined, () => 'ja')).toBe('ja');
      expect(cliLanguage('not json', () => 'en')).toBe('en');
      expect(cliLanguage(undefined, () => undefined)).toBe('en');
    });
  });

  describe('windowsNodeCandidates', () => {
    const exists = (files: string[]) => (p: string) => files.some((f) => f.toLowerCase() === p.toLowerCase());
    it('HANGAR_NODE、設定の nodePath、公式の入れ先、nvm-windows、PATH の順に並べ、nvm は新しい版から（Rust 側の node.rs と同じ並び）', () => {
      const env = {
        HANGAR_NODE: 'D:\\mine\\node.exe',
        ProgramFiles: 'C:\\Program Files',
        LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
        NVM_HOME: 'C:\\Users\\me\\AppData\\Roaming\\nvm',
        NVM_SYMLINK: 'C:\\Program Files\\nodejs',
        Path: 'C:\\Users\\me\\bin;C:\\Users\\me\\AppData\\Local\\Volta\\bin',
      };
      const files = [
        'C:\\Users\\me\\AppData\\Roaming\\nvm\\v20.1.0\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.14.0\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.9.0\\node.exe',
        'C:\\Users\\me\\AppData\\Local\\Volta\\bin\\node.exe',
      ];
      const got = windowsNodeCandidates(env, 'E:\\custom\\node.exe', () => ['v20.1.0', 'v22.14.0', 'v22.9.0', 'junk', 'settings.txt'], exists(files));
      expect(got).toEqual([
        'D:\\mine\\node.exe',
        'E:\\custom\\node.exe',
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\Users\\me\\AppData\\Local\\Programs\\nodejs\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.14.0\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.9.0\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\nvm\\v20.1.0\\node.exe',
        'C:\\Users\\me\\AppData\\Local\\Volta\\bin\\node.exe',
      ]);
    });
    it('PATH のすべての node.exe を、PATH の順に候補にする。実在しない項目、空の項目、引用符、相対の項目を扱う', () => {
      const fnm = 'C:\\Users\\me\\AppData\\Local\\fnm_multishells\\1234_5678';
      const winget = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.22_Microsoft.Winget.Source_8wekyb3d8bbwe\\node-v22.20.0-win-x64';
      const env = { PATH: `${fnm};;"${winget}";C:\\Windows\\system32;.\\rel` };
      const got = windowsNodeCandidates(env, undefined, () => [], exists([`${fnm}\\node.exe`, `${winget}\\node.exe`, 'rel\\node.exe']));
      expect(got).toEqual([`${fnm}\\node.exe`, `${winget}\\node.exe`]);
    });
    it('PATH に v20 と v22 が並ぶと、前の v20 を飛ばして後ろの v22 を採る（A19）', () => {
      const fnm = 'C:\\Users\\me\\AppData\\Local\\fnm_multishells\\1234_5678';
      const winget = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links';
      const env = { Path: `${fnm};${winget}`, ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
      const candidates = windowsNodeCandidates(env, undefined, () => [], exists([`${fnm}\\node.exe`, `${winget}\\node.exe`]));
      const v20 = { version: '20.18.0', napi: 9, arch: 'x64' };
      const v22 = { version: '22.20.0', napi: 10, arch: 'x64' };
      const answers: Record<string, ProbeResult> = { [`${fnm}\\node.exe`]: v20, [`${winget}\\node.exe`]: v22 };
      const got = chooseNode(candidates, { napi: 10, min: '22.14', arch: 'x64' }, (p) => answers[p] ?? 'missing');
      expect(got.node).toBe(`${winget}\\node.exe`);
      expect(got.tried.map((t) => [t.node, t.result])).toEqual([
        ['C:\\Program Files\\nodejs\\node.exe', 'missing'],
        ['C:\\Users\\me\\AppData\\Local\\Programs\\nodejs\\node.exe', 'missing'],
        [`${fnm}\\node.exe`, v20],
        [`${winget}\\node.exe`, v22],
      ]);
    });
    // Rust 側の node.rs の windows_node_paths と同じ並び。fnm、Volta、scoop は版ごとの実体の場所を、新しい版から並べる。
    it('nvm-windows のあと PATH の前に、fnm、Volta、scoop の版ごとの Node を新しい版から並べる', () => {
      const env = {
        LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
        APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
        USERPROFILE: 'C:\\Users\\me',
        Path: 'C:\\tools',
      };
      const dirs: Record<string, string[]> = {
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions': ['v20.5.0', 'v22.14.0', '.downloads'],
        'C:\\Users\\me\\AppData\\Local\\Volta\\tools\\image\\node': ['22.9.0', '24.1.0'],
        'C:\\Users\\me\\scoop\\apps': ['python', 'nodejs-lts', 'nodejs'],
        'C:\\Users\\me\\scoop\\apps\\nodejs-lts': ['22.11.0', 'current'],
        'C:\\Users\\me\\scoop\\apps\\nodejs': ['24.0.0'],
        'C:\\Users\\me\\scoop\\apps\\python': ['3.12.0'],
      };
      const files = [
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v20.5.0\\installation\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v22.14.0\\installation\\node.exe',
        'C:\\Users\\me\\AppData\\Local\\Volta\\tools\\image\\node\\22.9.0\\node.exe',
        'C:\\Users\\me\\AppData\\Local\\Volta\\tools\\image\\node\\24.1.0\\node.exe',
        'C:\\Users\\me\\scoop\\apps\\nodejs-lts\\22.11.0\\node.exe',
        'C:\\Users\\me\\scoop\\apps\\nodejs-lts\\current\\node.exe',
        'C:\\Users\\me\\scoop\\apps\\nodejs\\24.0.0\\node.exe',
        'C:\\Users\\me\\scoop\\apps\\python\\3.12.0\\node.exe',
        'C:\\tools\\node.exe',
      ];
      expect(windowsNodeCandidates(env, undefined, (d) => dirs[d] ?? [], exists(files))).toEqual([
        'C:\\Users\\me\\AppData\\Local\\Programs\\nodejs\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v22.14.0\\installation\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v20.5.0\\installation\\node.exe',
        'C:\\Users\\me\\AppData\\Local\\Volta\\tools\\image\\node\\24.1.0\\node.exe',
        'C:\\Users\\me\\AppData\\Local\\Volta\\tools\\image\\node\\22.9.0\\node.exe',
        'C:\\Users\\me\\scoop\\apps\\nodejs\\24.0.0\\node.exe',
        'C:\\Users\\me\\scoop\\apps\\nodejs-lts\\22.11.0\\node.exe',
        'C:\\tools\\node.exe',
      ]);
    });
    it('FNM_DIR、VOLTA_HOME、SCOOP があれば、既定の場所の代わりにそちらを見る', () => {
      const env = { APPDATA: 'C:\\R', LOCALAPPDATA: 'C:\\L', USERPROFILE: 'C:\\U', FNM_DIR: 'D:\\fnm', VOLTA_HOME: 'D:\\volta', SCOOP: 'D:\\scoop' };
      const dirs: Record<string, string[]> = {
        'D:\\fnm\\node-versions': ['v22.2.0'],
        'D:\\volta\\tools\\image\\node': ['22.3.0'],
        'D:\\scoop\\apps': ['nodejs22'],
        'D:\\scoop\\apps\\nodejs22': ['22.4.0'],
        'C:\\R\\fnm\\node-versions': ['v22.9.9'],
      };
      expect(windowsNodeCandidates(env, undefined, (d) => dirs[d] ?? [], () => true)).toEqual([
        'C:\\L\\Programs\\nodejs\\node.exe',
        'D:\\fnm\\node-versions\\v22.2.0\\installation\\node.exe',
        'D:\\volta\\tools\\image\\node\\22.3.0\\node.exe',
        'D:\\scoop\\apps\\nodejs22\\22.4.0\\node.exe',
      ]);
    });
    it('同じ場所は大文字小文字を問わず 1 度だけ並べる', () => {
      const env = { ProgramFiles: 'C:\\Program Files', PATH: 'c:\\program files\\nodejs' };
      expect(windowsNodeCandidates(env, undefined, () => [], () => true)).toEqual(['C:\\Program Files\\nodejs\\node.exe']);
    });
    it('環境変数が無ければ、その分は候補に出さない', () => {
      expect(windowsNodeCandidates({}, undefined, () => [], () => true)).toEqual([]);
    });
  });
});
