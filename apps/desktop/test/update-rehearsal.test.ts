import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { VERSION_FILES, compareVersions } from '../scripts/release-plan.ts';
import { REHEARSAL_SCRIPT, injectRehearsal, nextVersion, rehearsalConfig, stageUpdate } from '../scripts/update-rehearsal.ts';

/**
 * CI で、本当の更新の経路を 1 回通す（版 A のアプリ本体を入れて起動し、版 B へ updater で更新し、起き直したアプリ本体が版 B を名乗ることを見る）。
 * 鍵は CI の中で作る使い捨ての鍵で、マニフェストはローカルの HTTP で配る。
 * ここでは、その準備をするスクリプト（scripts/update-rehearsal.ts）と、CI の段の配線を確かめる。
 */
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(app, '../..');
const script = path.join(app, 'scripts/update-rehearsal.ts');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'update-rehearsal-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('版 B の版', () => {
  it('版 A より新しい版（patch を 1 つ上げ、プレリリースを外す）', () => {
    expect(nextVersion('0.2.0-rc.5')).toBe('0.2.1');
    expect(nextVersion('1.4.2')).toBe('1.4.3');
    for (const v of ['0.2.0-rc.5', '0.2.0', '1.4.2', '0.9.9-beta.1']) expect(compareVersions(nextVersion(v), v)).toBe(1);
  });
  it('semver でなければ止める', () => {
    expect(() => nextVersion('v0.2.0')).toThrow();
    expect(() => nextVersion('0.2')).toThrow();
  });
});

describe('試しの build に重ねる設定', () => {
  const conf = JSON.parse(read('apps/desktop/src-tauri/tauri.conf.json'));
  it('使い捨ての公開鍵と、ローカルのマニフェストを指し、更新物を作る', () => {
    const c = rehearsalConfig('PUBKEY', 47181);
    expect(c.plugins.updater.pubkey).toBe('PUBKEY');
    expect(c.plugins.updater.endpoints).toEqual(['http://127.0.0.1:47181/latest.json']);
    // ローカルのマニフェストは http なので、updater に許させる。この設定は試しの build にだけ重ねる。
    expect(c.plugins.updater.dangerousInsecureTransportProtocol).toBe(true);
    expect(c.bundle.createUpdaterArtifacts).toBe(true);
    // 版は重ねない。版 B は set-version で 5 つの在りかをそろえて上げる（サーバの版も上がる）。
    expect(JSON.stringify(c)).not.toContain('"version"');
  });
  // ふだんの build（ローカル、ci の配布物、release）には効かない。マニフェストは https の GitHub だけで、http は許さない。
  it('ふだんの設定は http のマニフェストを許さず、配布の道は試しの設定を重ねない', () => {
    expect(conf.plugins.updater.dangerousInsecureTransportProtocol).toBeUndefined();
    for (const e of conf.plugins.updater.endpoints as string[]) expect(e).toMatch(/^https:\/\/github\.com\//);
    expect(read('.github/workflows/release.yml')).not.toContain('update-rehearsal');
    expect(read('.github/actions/windows-installer/action.yml')).not.toContain('update-rehearsal');
  });
  it('スクリプトは鍵のディレクトリと番号から、設定のファイルを書く', async () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'k.pub'), 'PUBKEY\n');
    const out = path.join(d, 'rehearsal.conf.json');
    const r = await run(['config', path.join(d, 'k.pub'), '47182', out]);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual(rehearsalConfig('PUBKEY', 47182));
  });
});

describe('ローカルのマニフェスト', () => {
  it('更新物を配るディレクトリへコピーし、署名の中身と、ディレクトリの URL をマニフェストに書く', () => {
    const d = tmp();
    const src = path.join(d, 'build');
    const serve = path.join(d, 'serve');
    fs.mkdirSync(src);
    const artifact = path.join(src, 'Hangar_0.2.1_x64-setup.exe');
    fs.writeFileSync(artifact, 'installer');
    fs.writeFileSync(`${artifact}.sig`, 'SIGNATURE\n');
    const m = stageUpdate({ serveDir: serve, version: '0.2.1', platform: 'windows-x86_64', artifact, port: 47183, now: new Date('2026-10-11T00:00:00Z') });
    expect(m).toEqual({
      version: '0.2.1',
      notes: '',
      pub_date: '2026-10-11T00:00:00.000Z',
      platforms: { 'windows-x86_64': { url: 'http://127.0.0.1:47183/Hangar_0.2.1_x64-setup.exe', signature: 'SIGNATURE' } },
    });
    expect(fs.readFileSync(path.join(serve, 'Hangar_0.2.1_x64-setup.exe'), 'utf8')).toBe('installer');
    expect(JSON.parse(fs.readFileSync(path.join(serve, 'latest.json'), 'utf8'))).toEqual(m);
  });
  it('署名が無ければ止める（鍵を渡し忘れた build）', () => {
    const d = tmp();
    const artifact = path.join(d, 'Hangar.app.tar.gz');
    fs.writeFileSync(artifact, 'x');
    expect(() => stageUpdate({ serveDir: path.join(d, 's'), version: '0.2.1', platform: 'darwin-aarch64', artifact, port: 1 })).toThrow(/\.sig/);
  });
  it('ディレクトリのファイルだけを配り、外へ抜ける道は 404 にして、受けた要求を 1 行ずつ書く', async () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'latest.json'), '{"version":"0.2.1"}');
    fs.writeFileSync(path.join(path.dirname(d), `${path.basename(d)}-outside.txt`), 'secret');
    dirs.push(path.join(path.dirname(d), `${path.basename(d)}-outside.txt`));
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, 'serve', d, '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (c: Buffer) => {
          buf += c.toString();
          const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(buf);
          if (m) resolve(Number(m[1]));
        });
        child.on('exit', (code) => reject(new Error(`serve exited ${code}`)));
      });
      const ok = await fetch(`http://127.0.0.1:${port}/latest.json`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ version: '0.2.1' });
      expect((await fetch(`http://127.0.0.1:${port}/..%2F${path.basename(d)}-outside.txt`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/nothing`)).status).toBe(404);
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString()));
      await fetch(`http://127.0.0.1:${port}/latest.json`);
      await new Promise((r) => setTimeout(r, 100));
      expect(out).toContain('GET /latest.json 200');
    } finally {
      child.kill();
    }
  });
});

describe('入れた版 A の UI に差し込む、更新を進めるページのスクリプト', () => {
  const ui = () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'assets'));
    fs.writeFileSync(path.join(d, 'index.html'), '<!doctype html><html><head><title>Hangar</title><script type="module" crossorigin src="/assets/index-abc.js"></script></head><body></body></html>');
    return d;
  };
  it('assets にスクリプトを置き、index.html の head の終わりに 1 度だけ読み込ませる', () => {
    const d = ui();
    injectRehearsal(d);
    injectRehearsal(d);
    const html = fs.readFileSync(path.join(d, 'index.html'), 'utf8');
    // サーバの CSP は script-src 'self' なので、インラインではなく assets のファイルにする。
    expect(html.split(`<script src="/assets/${REHEARSAL_SCRIPT}"></script>`)).toHaveLength(2);
    expect(html.indexOf(REHEARSAL_SCRIPT)).toBeLessThan(html.indexOf('</head>'));
    expect(fs.existsSync(path.join(d, 'assets', REHEARSAL_SCRIPT))).toBe(true);
  });
  it('ページと同じ口（__TAURI_INTERNALS__.invoke）で、確認、取得、インストールの順にRust 側の命令を呼ぶ', () => {
    const d = ui();
    injectRehearsal(d);
    const js = fs.readFileSync(path.join(d, 'assets', REHEARSAL_SCRIPT), 'utf8');
    expect(js).toContain('__TAURI_INTERNALS__');
    const names = [...js.matchAll(/invoke\('([a-z_]+)'\)/g)].map((m) => m[1]);
    expect(names).toEqual(['update_check', 'update_download', 'update_install']);
    // Rust 側の命令の名前と、ページに許した命令（capabilities/remote-update.json）にそろっている。
    const lib = read('apps/desktop/src-tauri/src/lib.rs');
    const allowed = JSON.parse(read('apps/desktop/src-tauri/capabilities/remote-update.json')).permissions as string[];
    for (const n of names) {
      expect(lib).toContain(`async fn ${n}(`);
      expect(allowed).toContain(`allow-${n!.replaceAll('_', '-')}`);
    }
  });
  it('head の無い index.html には差し込まずに止める', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'assets'));
    fs.writeFileSync(path.join(d, 'index.html'), '<html><body></body></html>');
    expect(() => injectRehearsal(d)).toThrow(/head/);
  });
});

// CI の 2 つのジョブで通す。Windows はインストーラ（/P /UPDATE /R /ARGS）、macOS は .app.tar.gz の入れ替えである。
describe('CI の段', () => {
  const ci = read('.github/workflows/ci.yml');
  const job = (name: string) => {
    const at = ci.indexOf(`\n  ${name}:\n`);
    const next = ci.slice(at + 1).search(/\n {2}[a-z0-9-]+:\n/);
    return next < 0 ? ci.slice(at) : ci.slice(at, at + 1 + next);
  };
  const stepOf = (j: string, run: string) => {
    const at = j.indexOf(run);
    expect(at, run).toBeGreaterThan(-1);
    return j.slice(j.lastIndexOf('- name:', at), at + run.length);
  };
  // 版 A と版 B の 2 回の build が長いので、配布物の段（windows ジョブ）と並べて別のジョブで回す（2026-10-29）。
  it('windows-update ジョブは、UI を build してから、版 A から版 B への更新を通す', () => {
    const w = job('windows-update');
    const run = 'run: pwsh -NoProfile -File apps/desktop/scripts/ci-update-windows.ps1';
    expect(w.indexOf('run: npm run build')).toBeGreaterThan(-1);
    expect(w.indexOf(run)).toBeGreaterThan(w.indexOf('run: npm run build'));
    expect(stepOf(w, run)).toMatch(/timeout-minutes: \d+\n/);
    // 配布物の段と同じく、CI の release の build は LTO を切る。
    expect(stepOf(w, run)).toContain("CARGO_PROFILE_RELEASE_LTO: 'false'");
    expect(job('windows')).not.toContain('ci-update-windows.ps1');
  });
  it('Windows の 3 つのジョブは、試験と、配布物（Rust の試験を含む）と、更新の試しを分けて並べ、release の依存のキャッシュは 1 つを分け合う', () => {
    expect(ci).not.toContain('\n  windows-rust:\n');
    const w = job('windows');
    expect(w).toContain('run: cargo clippy --all-targets -- -D warnings');
    expect(w).toContain('run: cargo test');
    expect(w).toContain('components: clippy');
    // 配布物の段が main で保存したキャッシュを、更新の試しが読む。保存は 1 か所にする。
    expect(w).toContain('shared-key: windows-release');
    expect(job('windows-update')).toContain('shared-key: windows-release');
    expect(job('windows-update')).toContain('save-if: false');
    // rust-cache は鍵が当たると保存し直さない。clippy と cargo test の成果物を入れるため頭を上げた。読む側も同じ頭で読む。
    for (const j of ['windows', 'windows-update']) expect(job(j)).toContain('prefix-key: v1-rust');
  });
  // windows-test が律速だったので、server 以外の試験は windows ジョブへ移した。
  it('Windows の試験は、server を windows-test と windows-test-2 が半分ずつ、desktop と cli と shared を windows が回す', () => {
    for (const [j, shard] of [['windows-test', '1/2'], ['windows-test-2', '2/2']] as const) {
      const t = job(j);
      expect(t).toContain(`run: npm test -- --project server --maxWorkers=4 --shard=${shard}`);
      for (const p of ['desktop', 'cli', 'shared']) expect(t).not.toContain(`--project ${p}`);
      // psmux が無いと、psmux を相手にする試験が黙って飛ぶ。
      expect(t).toContain('PSMUX_SHA256');
    }
    expect(job('windows')).toContain('run: npm test -- --project desktop --project cli --project shared --maxWorkers=4');
  });
  // CI の release の build は、Rust 側のクレートだけ最適化を切る（opt-level 0）。依存は最適化したままなので、キャッシュはそのまま当たる。
  // 配布の build（release.yml）は切らない。ローカルの実測で、Rust 側だけの build が 10 秒から 4 秒になった（2026-11-21）。
  it('Rust の release を build する CI のジョブは、rust-cache の後でRust 側のクレートだけ opt-level 0 にし、release.yml は切らない', () => {
    const line = "mkdir -p apps/desktop/src-tauri/.cargo && printf '[profile.release.package.hangar-desktop]\\nopt-level = 0\\n' >> apps/desktop/src-tauri/.cargo/config.toml";
    for (const j of ['windows', 'windows-update', 'desktop', 'desktop-update']) {
      const t = job(j);
      expect(t).toContain(line);
      expect(t.indexOf(line)).toBeGreaterThan(t.indexOf('Swatinem/rust-cache@v2'));
    }
    expect(fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8')).not.toContain('opt-level = 0');
  });
  it('Linux の vitest は、Windows と同じくワーカーを 4 本にする', () => {
    expect(job('check')).toContain('npm test -- --shard=1/2 --maxWorkers=4');
    expect(job('check-2')).toContain('npm test -- --shard=2/2 --maxWorkers=4');
    expect(job('node24')).toContain('npm test -- --project server --maxWorkers=4');
  });
  // vitest の --shard は重さでなくファイルで分けるので、後半（check-2）が 270 秒、前半（check）が 200 秒と偏っていた（2026-11-21）。
  // 型の確かめ（約 70 秒）は軽い側の check に置き、2 つの長さをそろえる。
  it('check の試験は 2 つのジョブに分け、型の確かめは check だけで回す', () => {
    expect(job('check')).toContain('npm test -- --shard=1/2');
    expect(job('check-2')).toContain('npm test -- --shard=2/2');
    expect(job('check')).toContain('npm run typecheck');
    expect(job('check-2')).not.toContain('typecheck');
    // tmux が無いと、tmux に依存する試験が黙って飛ぶ。cluster-run は既定で tmux を用意し、無ければ落とす。
    for (const j of ['check', 'check-2', 'node24']) {
      expect(job(j)).toContain('uses: ./.github/actions/cluster-run');
      expect(job(j)).not.toContain("tmux: 'false'");
    }
    const action = read('.github/actions/cluster-run/action.yml');
    expect(action).toContain('sudo apt-get install -y tmux');
    expect(action).toMatch(/tmux:\n(?:.*\n)*?\s+default: 'true'/);
    expect(read('.github/actions/cluster-run/job.sh')).toContain('tmux -V ||');
  });
  // 並走（2026-12-24）。必須のチェックの中身は hosted と手元（self）の 2 本で同時に走り、同じ名前の判定のジョブが先に結果を出した方で決める。
  // 手元の leg は CI_RUNNER（Linux）・CI_RUNNER_MAC（macOS）が self のときだけ足す。fork の PR と dependabot は hosted の 1 本だけにする。
  const cond = (v: string) => `vars.${v} == 'self' && github.event.pull_request.head.repo.fork != true && github.actor != 'dependabot[bot]'`;
  const legs = (v: string) => `where: \${{ fromJSON((${cond(v)}) && '["hosted","self"]' || '["hosted"]') }}`;
  it('check・check-2・node24 は hosted と手元の受け（クラスタ）で並走する', () => {
    for (const j of ['check', 'check-2', 'node24']) {
      expect(job(j)).toContain(`name: ${j} (\${{ matrix.where }})`);
      expect(job(j)).toContain(legs('CI_RUNNER'));
      expect(job(j)).toContain(`runs-on: \${{ matrix.where == 'self' && fromJSON('["self-hosted","linux","hangar-recv"]') || 'ubuntu-latest' }}`);
      expect(job(j)).toContain('fail-fast: false');
      // 負けた leg の失敗で ci 全体を赤にしない（release の関門は ci の実行の結論を見る）。合否は判定のジョブが出す。
      expect(job(j)).toContain('continue-on-error: true');
    }
  });
  it('desktop と desktop-update は hosted と Mac の使い捨ての VM で並走し、voice-mac は並走せずに VM が取る', () => {
    for (const j of ['desktop', 'desktop-update']) {
      expect(job(j)).toContain(`name: ${j} (\${{ matrix.where }})`);
      expect(job(j)).toContain(legs('CI_RUNNER_MAC'));
      expect(job(j)).toContain(`runs-on: \${{ matrix.where == 'self' && fromJSON('["self-hosted","macOS","hangar-vm"]') || 'macos-latest' }}`);
      expect(job(j)).toContain('continue-on-error: true');
    }
    expect(job('voice-mac')).toContain(`runs-on: \${{ (${cond('CI_RUNNER_MAC')}) && fromJSON('["self-hosted","macOS","hangar-vm"]') || 'macos-latest' }}`);
    // 2 本が同じ名前の成果物を上げると衝突する。
    for (const n of ['boot-probe-macos', 'boot-normal-macos', 'boot-normal-macos-node24', 'update-macos']) {
      expect(ci).toContain(`name: ${n}-\${{ matrix.where }}`);
    }
  });
  it('windows-test と windows-test-2 は hosted と手元の Windows（hangarci のサービス）で並走する', () => {
    for (const j of ['windows-test', 'windows-test-2']) {
      expect(job(j)).toContain(`name: ${j} (\${{ matrix.where }})`);
      expect(job(j)).toContain(legs('CI_RUNNER_WIN'));
      expect(job(j)).toContain(`runs-on: \${{ matrix.where == 'self' && fromJSON('["self-hosted","Windows","hangar-win"]') || 'windows-latest' }}`);
      expect(job(j)).toContain('continue-on-error: true');
    }
  });
  it('windows は CI_RUNNER_WIN_APP で並走し、手元の leg だけ待ち受けの番号を変える', () => {
    // windows-update は手元のサービス（セッション 0）では版 B が起き直さないので、hosted だけで走る。
    expect(job('windows-update')).toContain('runs-on: windows-latest');
    expect(job('windows-update')).not.toContain('matrix.where');
    for (const j of ['windows']) {
      expect(job(j)).toContain(`name: ${j} (\${{ matrix.where }})`);
      expect(job(j)).toContain(legs('CI_RUNNER_WIN_APP'));
      // 2 本の実行機が同時に入れると衝突するので、1 本だけに付けたラベルで取る。
      expect(job(j)).toContain(`runs-on: \${{ matrix.where == 'self' && fromJSON('["self-hosted","Windows","hangar-win-app"]') || 'windows-latest' }}`);
      expect(job(j)).toContain('continue-on-error: true');
      expect(job(j)).toContain("HANGAR_PROBE_PORT: ${{ matrix.where == 'self' && '4277' || '' }}");
    }
    // 番号を読むのは boot-probe の build だけなので、更新の試しで作る版 A・版 B も feature を立てて作る。
    const script = fs.readFileSync(path.resolve(app, 'scripts/ci-update-windows.ps1'), 'utf8');
    expect(script).toContain('--features boot-probe');
    expect(script).toContain('$health = "http://127.0.0.1:$appPort/health"');
    // 更新物を配る番号（$port）を上書きしない。上書きすると配る側がアプリ本体と同じ番号で待ち受けてぶつかる。
    expect(script.match(/^\$port = .*$/gm)).toEqual(['$port = 47180']);
  });
  it('判定のジョブが必須のチェックの名前を名乗り、家の機械が止まっても動くよう GitHub の実行機で走る', () => {
    const g = job('race');
    expect(g).toContain('name: ${{ matrix.target }}');
    expect(g).toMatch(/target: \[check, check-2, node24, desktop, desktop-update, windows-test, windows-test-2, windows\]/);
    expect(g).toContain('runs-on: ubuntu-latest');
    expect(g).toContain('actions: read');
    expect(g).toContain('run: node .github/actions/race-gate/gate.mjs');
    // 家の Windows は普段使いの PC の負荷で遅いときに時間の上限に当たるので、Windows のジョブは片方でも通れば合格にする。
    expect(g).toContain("RACE_MODE: ${{ startsWith(matrix.target, 'windows') && 'any' || 'first' }}");
    expect(g).not.toContain('needs:');
  });
  it('changes と linux-package は並走させず、CI_RUNNER で実行機を切り替える', () => {
    const self = `fromJSON('["self-hosted","linux","hangar-recv"]')`;
    expect(job('changes')).toContain(`runs-on: \${{ (${cond('CI_RUNNER')}) && ${self} || 'ubuntu-latest' }}`);
    expect(job('linux-package')).toContain(`runs-on: \${{ (matrix.arch == 'x64' && ${cond('CI_RUNNER')}) && ${self} || matrix.runner }}`);
    expect(job('linux-package')).toContain('runner: ubuntu-24.04-arm');
    // 別のジョブと同じ計算機に乗ることがあるので、smoke のポートは毎回選ぶ。
    expect(job('linux-package')).toMatch(/smoke-linux\.sh .* install\.sh "\$\(\(40000 \+ RANDOM % 20000\)\)"/);
  });
  it('cluster-run は、GitHub の token も secret もクラスタへ渡さず、取り消しをクラスタのジョブへ伝える', () => {
    const action = read('.github/actions/cluster-run/action.yml');
    const remote = read('.github/actions/cluster-run/remote.sh');
    const jobSh = read('.github/actions/cluster-run/job.sh');
    for (const t of [action, remote, jobSh]) {
      expect(t).not.toMatch(/secrets\.|GITHUB_TOKEN|github\.token/);
    }
    // 自前の実行機のときだけクラスタへ送る。GitHub の実行機ではその場で走る。
    expect(action).toContain("if: runner.environment == 'self-hosted'");
    expect(action).toContain("if: runner.environment == 'github-hosted'");
    expect(remote).toContain("trap '");
    expect(remote).toContain('clu cancel');
    // pipefail の下で `clu st | grep -q` と書くと、grep が先に抜けて clu st が SIGPIPE で終わり、
    // 走っているジョブを「列に無い」と読んで落としていた（2026-12-23、自前の実行機の初回）。一覧は変数に受けてから探す。
    expect(remote).not.toMatch(/clu st[^\n]*\|\s*grep/);
    // clu は .git を送らない。git の作業ツリーを前提にする試験のため、計算機で作り直す。
    expect(jobSh).toContain('git init -q');
    expect(jobSh).toContain('CLU_OUT}/rc');
  });
  // 送られた作業ツリーは置き場（/data、ネットワークのディスク）にある。ほかの転送で置き場が混むと、リポジトリを読む試験が
  // 5 秒の上限に当たった（2026-12-24）。計算機の手元のディスクへ写して、そこで npm ci と試験を走らせ、終われば消す。
  it('cluster-run は、計算機の手元のディスクに写した作業ツリーで走り、終われば消す', () => {
    const jobSh = read('.github/actions/cluster-run/job.sh');
    expect(jobSh).toMatch(/work="\$\(mktemp -d "\$\{TMPDIR:-\/tmp\}\/hangar-ci\.XXXXXX"\)"/);
    expect(jobSh).toMatch(/trap 'rm -rf "\$\{work\}"' EXIT/);
    expect(jobSh.indexOf('cd "${work}"')).toBeGreaterThan(-1);
    expect(jobSh.indexOf('cd "${work}"')).toBeLessThan(jobSh.indexOf('git init -q'));
  });
  // Windows と同じく、版 A と版 B の 2 回の build を .app の段（desktop ジョブ）と並べて別のジョブで回す（2026-10-29）。
  it('desktop-update ジョブは、UI を build してから、版 A から版 B への入れ替えを通す', () => {
    const d = job('desktop-update');
    const run = 'run: bash apps/desktop/scripts/ci-update-macos.sh';
    expect(d.indexOf('run: npm run build')).toBeGreaterThan(-1);
    expect(d.indexOf(run)).toBeGreaterThan(d.indexOf('run: npm run build'));
    expect(stepOf(d, run)).toMatch(/timeout-minutes: \d+\n/);
    expect(stepOf(d, run)).toContain("CARGO_PROFILE_RELEASE_LTO: 'false'");
    expect(job('desktop')).not.toContain('ci-update-macos.sh');
    // desktop ジョブが main で保存したキャッシュを読む。保存は 1 か所にする。
    expect(job('desktop')).toContain('shared-key: desktop');
    expect(d).toContain('shared-key: desktop');
    expect(d).toContain('save-if: false');
  });
  it('Windows のスクリプトは、本当の更新の経路の印を確かめる', () => {
    const ps = read('apps/desktop/scripts/ci-update-windows.ps1');
    // 使い捨ての鍵を CI の中で作る。本物の secret は使わない。
    expect(ps).toContain('signer generate');
    expect(ps).not.toMatch(/secrets\./);
    expect(ps).toContain('update-rehearsal.ts');
    // Rust 側がインストーラに渡す引数（tauri-plugin-updater の nsis の道）。
    for (const a of ['/P', '/UPDATE', '/R', '/ARGS']) expect(ps).toContain(`'${a}'`);
    // on_before_exit でサーバを止め、入れ終えたら起き直して版 B を名乗る。
    expect(ps).toContain('update: handing over to the installer');
    expect(ps).toContain('server stopped');
    expect(ps).toContain('/health');
  });
  // 版 B は set-version で 5 つの在りかをそろえて上げ、build の後で git checkout で元に戻す。戻し漏れが無いよう、名簿は VERSION_FILES と同じにする。
  it('両方のスクリプトは、版 B の build の後で、版の在りかをすべて元に戻す', () => {
    for (const f of ['apps/desktop/scripts/ci-update-windows.ps1', 'apps/desktop/scripts/ci-update-macos.sh']) {
      const text = read(f);
      expect(text, f).toMatch(/git (-C \S+ )?checkout -- /);
      expect(text, f).toContain('release-plan.ts');
      expect(text, f).toContain('set-version');
      for (const v of VERSION_FILES) expect(text, `${f}: ${v}`).toContain(v);
    }
  });
  // 確認で取り消したアンインストールは、PATH もディレクトリも残す（hooks.nsh の NSIS_HOOK_POSTUNINSTALL）。
  it('Windows のスクリプトは、アプリ本体を開いたまま消そうとして取り消すと、PATH が残ることを見る', () => {
    const ps = read('apps/desktop/scripts/ci-update-windows.ps1');
    expect(ps).toContain('uninstall.exe');
    // 確認のページで「アンインストール」を押し、動いているRust 側の問いで「キャンセル」を押す。
    expect(ps).toMatch(/IDCANCEL/);
    expect(ps).toContain('取り消したのに PATH から');
  });
  it('macOS のスクリプトは、.app.tar.gz で入れ替えて起き直したアプリ本体が版 B を名乗ることを見る', () => {
    const sh = read('apps/desktop/scripts/ci-update-macos.sh');
    expect(sh).toContain('signer generate');
    expect(sh).toContain('update-rehearsal.ts');
    expect(sh).toContain('.app.tar.gz');
    expect(sh).toContain('/health');
    expect(sh).toContain('CFBundleShortVersionString');
  });
});

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
    c.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    c.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}
