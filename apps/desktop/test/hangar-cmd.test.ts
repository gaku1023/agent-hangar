import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * Windows の同梱 CLI の入口 bin\hangar.cmd の振る舞い。
 * cmd の作りは、Ctrl+C のあとに「バッチ ジョブを終了しますか (Y/N)?」を出さないことと、node の終了コードと引数をそのまま通すことを縛る。
 */
const source = fileURLToPath(new URL('../scripts/hangar.cmd', import.meta.url));
const onWindows = process.platform === 'win32';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** 実行する行（空行、rem、label、@echo off を除いた行）。 */
const commandLines = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !/^rem\b/i.test(l) && !l.startsWith(':') && !/^@echo off$/i.test(l));

describe('hangar.cmd の作り', () => {
  const text = fs.readFileSync(source, 'utf8');

  it('ASCII だけで書く（cmd は OEM のコードページで読む）', () => {
    expect([...text].every((c) => c.charCodeAt(0) < 128)).toBe(true);
  });

  it('node を起動する前にバッチを終える。node の行が最後に実行する行で、その前に endlocal と、無い label への goto を置く', () => {
    const lines = commandLines(text);
    const last = lines.at(-1)!;
    expect(last).toMatch(/^endlocal & goto #\S+# 2>nul \|\| /i);
    expect(last).toMatch(/& "%HANGAR_NODE%" "%dp0%\.\.\\launch-cli\.mjs" %\*$/);
    // 跳び先の label は無いこと（あれば goto が成り立ち、バッチが終わらない）。
    const label = /goto (#\S+#)/i.exec(last)![1]!;
    expect(text.toLowerCase()).not.toContain(`:${label.toLowerCase()}`);
    // node の行は 1 つだけ。
    expect(lines.filter((l) => l.includes('launch-cli.mjs'))).toHaveLength(1);
  });

  // cmd がどこにも Node を見つけられないときは、Node が何も無いので、Rust 側のカードと同じく winget の LTS を先に、nvm-windows を添えて案内する。
  it('Node がどこにも無いときは、要る版と、winget の LTS の命令を先に、nvm-windows を添えて案内する', () => {
    const line = commandLines(text).find((l) => /^echo .*not found/i.test(l));
    expect(line).toBeDefined();
    expect(line).toContain('Node.js 22.14 or later');
    expect(line).toContain('winget install -e --id OpenJS.NodeJS.LTS');
    expect(line).toContain('nvm-windows');
    expect(line).toContain('HANGAR_NODE');
    expect(line!.indexOf('winget')).toBeLessThan(line!.indexOf('nvm-windows'));
  });
});

/** 一時の束の形（bin\hangar.cmd と、束の根の launch-cli.mjs）を作る。launch-cli.mjs は試験ごとの中身に替える。 */
function fakeBundle(launcher: string): { root: string; cmd: string } {
  // 空白の無い場所に作る。Start-Process に渡す引数の引用符の揺れを避けるためである。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hangarcmd-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, 'bin'));
  const cmd = path.join(root, 'bin', 'hangar.cmd');
  // 束に入れるときと同じく CRLF にそろえる（bundle-server.ts）。
  fs.writeFileSync(cmd, fs.readFileSync(source, 'utf8').replace(/\r?\n/g, '\r\n'));
  fs.writeFileSync(path.join(root, 'launch-cli.mjs'), launcher);
  return { root, cmd };
}

describe.runIf(onWindows)('hangar.cmd を Windows で動かす', () => {
  const echo = [
    'console.log(JSON.stringify({ args: process.argv.slice(2), hangarNode: process.env.HANGAR_NODE ?? null }));',
    'process.exitCode = Number(process.env.FAKE_EXIT ?? 0);',
    '',
  ].join('\n');

  it('引数をそのまま渡し、node の終了コードを cmd の終了コードとして返す', () => {
    const { cmd } = fakeBundle(echo);
    const r = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', cmd, 'status', '--port', '4231'], {
      encoding: 'utf8',
      env: { ...process.env, HANGAR_NODE: process.execPath, FAKE_EXIT: '7' },
      windowsHide: true,
    });
    expect(r.status, r.stderr).toBe(7);
    expect(JSON.parse(r.stdout.trim()).args).toEqual(['status', '--port', '4231']);
  });

  it('PowerShell から打っても、$LASTEXITCODE に node の終了コードが入る', () => {
    const { cmd } = fakeBundle(echo);
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `& '${cmd}' url; exit $LASTEXITCODE`], {
      encoding: 'utf8',
      env: { ...process.env, HANGAR_NODE: process.execPath, FAKE_EXIT: '3' },
      windowsHide: true,
    });
    expect(r.status, r.stderr).toBe(3);
    expect(JSON.parse(r.stdout.trim()).args).toEqual(['url']);
  });

  it('PATH で見つけた node を使うとき、cmd の中で決めた HANGAR_NODE を node へ持ち込まない', () => {
    const { cmd } = fakeBundle(echo);
    const env: NodeJS.ProcessEnv = { ...process.env, FAKE_EXIT: '0' };
    for (const k of Object.keys(env)) if (k.toUpperCase() === 'HANGAR_NODE') delete env[k];
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path';
    env[pathKey] = `${path.dirname(process.execPath)};${env[pathKey] ?? ''}`;
    const r = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', cmd], { encoding: 'utf8', env, windowsHide: true });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim()).hangarNode).toBeNull();
  });

  /** PATH 以外の Node の手掛かりを外した環境。PATH の先頭に dirs を置く。 */
  const envWithPath = (dirs: string[], extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, FAKE_EXIT: '0' };
    for (const k of Object.keys(env)) if (k.toUpperCase() === 'HANGAR_NODE') delete env[k];
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path';
    env[pathKey] = [...dirs, env[pathKey] ?? ''].join(';');
    return { ...env, ...extra };
  };
  const whoRan = 'console.log(JSON.stringify({ node: process.execPath, hangarNode: process.env.HANGAR_NODE ?? null }));\n';

  // 利用者の HANGAR_NODE が古い場所を指したままでも、止まらずに次の候補へ進む。
  it('HANGAR_NODE が無いファイルを指していれば、それを捨てて PATH の Node へ進む', () => {
    const { cmd } = fakeBundle(whoRan);
    const missing = path.join(os.tmpdir(), 'hangar-no-such-dir', 'node.exe');
    const r = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', cmd], {
      encoding: 'utf8',
      env: envWithPath([path.dirname(process.execPath)], { HANGAR_NODE: missing }),
      windowsHide: true,
    });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim()) as { node: string; hangarNode: string | null };
    expect(out.node.toLowerCase()).toBe(process.execPath.toLowerCase());
    // 利用者の値は書き換えない。launch-cli.mjs が候補の 1 つとして見て、「ファイルが無い」と書く。
    expect(out.hangarNode).toBe(missing);
  });

  // PATH の先頭の node.exe が launch-cli.mjs を読めない（古い Node、Node でない物）なら、PATH の後ろの Node を使う。
  // 古い Node の代わりに、-p に Node として答えない実行ファイルを node.exe の名前で置く。
  it('PATH の先頭の node.exe が Node として答えなければ、PATH の後ろの Node を使う', () => {
    const { cmd } = fakeBundle(whoRan);
    const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'hangarbad-'));
    dirs.push(bad);
    fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), path.join(bad, 'node.exe'));
    const r = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', cmd], {
      encoding: 'utf8',
      env: envWithPath([bad, path.dirname(process.execPath)]),
      windowsHide: true,
    });
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout.trim()) as { node: string }).node.toLowerCase()).toBe(process.execPath.toLowerCase());
  });

  /**
   * Ctrl+C の確かめ。
   * 隠した新しいコンソールで cmd /c <バッチ> を起動し、バッチが起動した node が、同じコンソールの全員へ Ctrl+C を送る。
   * 「バッチ ジョブを終了しますか (Y/N)?」が出ると、cmd は答えを待って止まったままになる（隠したコンソールなので誰も答えない）。
   * 出なければ、node が Ctrl+C で終わったところで cmd も終わる。
   * 試しの仕掛けが本当に Ctrl+C を送っていることは、古い作りのバッチ（node の後に行が続く）が止まったままになることで確かめる。
   */
  const ctrlC =
    "Add-Type -Name K -Namespace W -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g);'; " +
    '[void][W.K]::GenerateConsoleCtrlEvent(0, 0); Start-Sleep -Seconds 5';
  const sendCtrlC = [
    "import { spawnSync } from 'node:child_process';",
    // 引用符の揺れを避けるため、PowerShell には UTF-16LE の base64 で渡す。
    `spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', ${JSON.stringify(Buffer.from(ctrlC, 'utf16le').toString('base64'))}], { stdio: 'ignore' });`,
    // Ctrl+C が到達しなかったときだけ、ここまで来る。少し待ってから普通に終える。
    'setTimeout(() => {}, 10000);',
    '',
  ].join('\n');

  const harness = [
    'param([string]$Bat, [int]$TimeoutMs)',
    "$p = Start-Process -FilePath $env:ComSpec -ArgumentList @('/d', '/c', $Bat) -WindowStyle Hidden -PassThru",
    '$null = $p.Handle',
    'if ($p.WaitForExit($TimeoutMs)) { "exited $($p.ExitCode)" } else { & taskkill.exe /T /F /PID $p.Id 2>$null | Out-Null; "hung" }',
    '',
  ].join('\r\n');

  const underCtrlC = (bat: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangarps-'));
    dirs.push(dir);
    const ps1 = path.join(dir, 'harness.ps1');
    fs.writeFileSync(ps1, harness);
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Bat', bat, '-TimeoutMs', '20000'], {
      encoding: 'utf8',
      env: { ...process.env, HANGAR_NODE: process.execPath },
      windowsHide: true,
      timeout: 60_000,
    });
    // 答えは標準出力の 1 行だけ。taskkill が「もう終わっていた子」を止めようとして出す ERROR は答えではない
    // （2026-11-17 に、その 1 行が混ざって 'hung' と一致せず落ちた）。標準出力が空のときだけ、原因のために stderr を返す。
    const out = `${r.stdout}`.trim();
    return out === '' && r.stderr ? `${r.stderr}`.trim() : out;
  };

  it('Ctrl+C で node が終わると、cmd も問わずに終わる', { timeout: 120_000 }, () => {
    const { root, cmd } = fakeBundle(sendCtrlC);
    // 対照：node の後に行が続く古い作り。Ctrl+C が到達していれば、ここで問いが出て止まる。
    const naive = path.join(root, 'bin', 'naive.cmd');
    fs.writeFileSync(naive, ['@echo off', 'setlocal', '"%HANGAR_NODE%" "%~dp0..\\launch-cli.mjs" %*', 'exit /b %ERRORLEVEL%', ''].join('\r\n'));
    expect(underCtrlC(naive), '対照のバッチが止まらない。試しの仕掛けが Ctrl+C を送っていない').toBe('hung');
    // Ctrl+C で終わった node の終了コード（STATUS_CONTROL_C_EXIT、0xC000013A）が、そのまま cmd の終了コードになる。
    expect(underCtrlC(cmd)).toBe('exited -1073741510');
  });
});
