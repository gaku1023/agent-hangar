import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureShellScript, installShellHook, planShellHook, SHELL_MARKER, shellHookInstalled, shellHookLine, shellHookState, shellHookUpToDate, shellScript, shellScriptPath, shellWrapOsSupported, shellWrapSupported, uninstallShellHook } from './shellHook.ts';
import { CLAUDE_PASSTHROUGH_FLAGS } from './shellPassthrough.ts';
import { parseProfileProbe, profileBlocked, resolveShellProfiles } from './powershellProfile.ts';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ps-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const opts = { url: 'http://127.0.0.1:4177', tokenFile: 'C:\\Users\\me\\.agent-hangar\\token', tmuxPath: 'C:\\bin\\psmux.exe', kind: 'powershell' as const };
const BOM = '\uFEFF';

describe('PowerShell の包み：行と本体の置き場', () => {
  it('Windows でも包める。psmux が実行できれば supported', () => {
    expect(shellWrapOsSupported('win32')).toBe(true);
    const exe = path.join(dir, 'psmux.exe'); fs.writeFileSync(exe, '', { mode: 0o755 });
    expect(shellWrapSupported(exe, 'win32')).toBe(true);
    expect(shellWrapSupported(null, 'win32')).toBe(false);
  });
  it('本体は <home>/shell/hangar.ps1 に置く', () => {
    expect(shellScriptPath(dir, 'powershell')).toBe(path.join(dir, 'shell', 'hangar.ps1'));
    expect(shellScriptPath(dir)).toBe(path.join(dir, 'shell', 'claude.zsh'));
  });
  it('profile に足す 1 行は ASCII だけで、ホームの下なら $HOME からの相対にする', () => {
    const line = shellHookLine('C:\\Users\\me\\.agent-hangar', 'C:\\Users\\me', 'powershell');
    expect(line).toBe(`if (Test-Path -LiteralPath (Join-Path $HOME '.agent-hangar\\shell\\hangar.ps1')) { . (Join-Path $HOME '.agent-hangar\\shell\\hangar.ps1') }  ${SHELL_MARKER}`);
    expect(/^[\x20-\x7e]+$/.test(line)).toBe(true);
    const abs = shellHookLine("D:\\o'brien\\hangar", 'C:\\Users\\me', 'powershell');
    expect(abs).toBe(`if (Test-Path -LiteralPath 'D:\\o''brien\\hangar\\shell\\hangar.ps1') { . 'D:\\o''brien\\hangar\\shell\\hangar.ps1' }  ${SHELL_MARKER}`);
  });
  it('本体は BOM 付きの UTF-8 で書き、同じ中身なら書き直さない', () => {
    const f = ensureShellScript(dir, opts);
    expect(f).toBe(path.join(dir, 'shell', 'hangar.ps1'));
    const buf = fs.readFileSync(f);
    expect([...buf.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    fs.utimesSync(f, new Date(1000), new Date(1000));
    ensureShellScript(dir, opts);
    expect(fs.statSync(f).mtimeMs).toBe(1000);
  });
});

describe('PowerShell の包み：本体の中身', () => {
  const body = (o: Partial<Parameters<typeof shellScript>[0]> = {}) => shellScript({ ...opts, ...o });
  it('claude だけを書き、codex と opencode は渡したときだけ書く', () => {
    expect(body()).toMatch(/function claude \{/);
    expect(body()).not.toMatch(/function codex \{/);
    expect(body()).not.toMatch(/function opencode \{/);
    expect(body({ codex: {}, opencode: {} })).toMatch(/function codex \{/);
    expect(body({ codex: {}, opencode: {} })).toMatch(/function opencode \{/);
  });
  it('包まない条件を写す：リダイレクト、HANGAR_NO_WRAP、psmux、TMUX', () => {
    const s = body();
    expect(s).toContain('[Console]::IsInputRedirected');
    expect(s).toContain('[Console]::IsOutputRedirected');
    expect(s).toContain('$env:HANGAR_NO_WRAP');
    expect(s).toContain('$env:TMUX');
    expect(s).toContain("'C:\\bin\\psmux.exe'");
    expect(s).toContain('switch-client');
    expect(s).toContain('/api/runs/terminal');
    expect(s).toContain('Get-Command');
    expect(s).toContain('-CommandType');
  });
  it('素通しのフラグは zsh と同じ一覧（shellPassthrough）から作る', () => {
    const s = body();
    for (const f of CLAUDE_PASSTHROUGH_FLAGS) expect(s).toContain(`'${f}'`);
    const z = shellScript({ url: opts.url, tokenFile: '/t', tmuxPath: '/tmux' });
    for (const f of CLAUDE_PASSTHROUGH_FLAGS) expect(z).toContain(f);
  });
  it('サブコマンドの一覧を埋め込み、名前の形に合わないものは書かない', () => {
    const s = body({ subcommands: ['agents', 'x; rm -rf', 'doctor'] });
    expect(s).toContain("'agents'");
    expect(s).toContain("'doctor'");
    expect(s).not.toContain('rm -rf');
  });
  it('単引用符を含む値は 2 つ重ねて埋め込む', () => {
    expect(body({ tokenFile: "C:\\o'b\\token" })).toContain("'C:\\o''b\\token'");
  });
});

describe('PowerShell の profile の 1 行の足し外し', () => {
  const line = shellHookLine('C:\\Users\\me\\.agent-hangar', 'C:\\Users\\me', 'powershell');
  it('CRLF の profile でも二重に足さず、改行の形を保つ', () => {
    const cur = 'Set-Alias ll ls\r\n';
    const next = planShellHook(cur, line, '\r\n')!;
    expect(next).toBe(`Set-Alias ll ls\r\n${line}\r\n`);
    expect(planShellHook(next, line, '\r\n')).toBeNull();
    const rc = path.join(dir, 'p.ps1');
    fs.writeFileSync(rc, next);
    expect(shellHookUpToDate(rc, line)).toBe(true);
  });
  it('profile が無ければ、フォルダごと作って CRLF で書く。控えは取らない', () => {
    const rc = path.join(dir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1');
    const r = installShellHook(rc, line, new Date(2026, 0, 1), '\r\n');
    expect(r).toEqual({ changed: true, backup: null });
    expect(fs.readFileSync(rc, 'utf8')).toBe(`${line}\r\n`);
  });
  it('BOM なしと BOM 付きの UTF-8 は中身の文字コードを変えずに足し、外すと目印の行だけが消える', () => {
    const plain = path.join(dir, 'a.ps1'); fs.writeFileSync(plain, 'echo ほげ\r\n');
    installShellHook(plain, line, new Date(2026, 0, 1, 0, 0, 0));
    const a = fs.readFileSync(plain);
    expect([...a.subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf]);
    expect(a.toString('utf8')).toBe(`echo ほげ\r\n${line}\r\n`);
    const bom = path.join(dir, 'b.ps1'); fs.writeFileSync(bom, `${BOM}echo x\r\n`);
    installShellHook(bom, line, new Date(2026, 0, 1, 0, 0, 1));
    expect([...fs.readFileSync(bom).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(shellHookInstalled(bom)).toBe(true);
    const u = uninstallShellHook(bom, new Date(2026, 0, 1, 0, 0, 2));
    expect(u.changed).toBe(true);
    expect(fs.readFileSync(bom, 'utf8')).toBe(`${BOM}echo x\r\n`);
  });
  it('UTF-16LE の profile は触らない', () => {
    const rc = path.join(dir, 'u16.ps1');
    fs.writeFileSync(rc, Buffer.from(`\uFEFFecho x\r\n`, 'utf16le'));
    const before = fs.readFileSync(rc);
    expect(installShellHook(rc, line)).toEqual({ changed: false, backup: null });
    expect(fs.readFileSync(rc).equals(before)).toBe(true);
  });
  it('状態は、すべての profile に行があるときだけ on', () => {
    const a = path.join(dir, 'a'); const b = path.join(dir, 'b');
    fs.writeFileSync(a, `x  ${SHELL_MARKER}\n`);
    expect(shellHookState([a, b], true)).toBe('off');
    fs.writeFileSync(b, `x  ${SHELL_MARKER}\n`);
    expect(shellHookState([a, b], true)).toBe('on');
    expect(shellHookState([], true)).toBe('off');
    expect(shellHookState([a, b], false)).toBe('unsupported');
  });
});

describe('PowerShell の profile と実行ポリシーを聞く', () => {
  it('出力から profile と実行ポリシーを読む（BOM と改行の形に依らない）', () => {
    expect(parseProfileProbe('powershell', `${BOM}C:\\Users\\me\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1\r\nRemoteSigned\r\n`)).toEqual({ shell: 'powershell', file: 'C:\\Users\\me\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1', policy: 'RemoteSigned' });
    expect(parseProfileProbe('pwsh', '')).toBeNull();
    expect(parseProfileProbe('pwsh', 'only-one-line\n')).toBeNull();
  });
  it('Restricted と AllSigned は読めない。それ以外は読める', () => {
    const p = (policy: string) => ({ shell: 'powershell' as const, file: 'x', policy });
    expect(profileBlocked(p('Restricted'))).toBe(true);
    expect(profileBlocked(p('AllSigned'))).toBe(true);
    for (const ok of ['RemoteSigned', 'Unrestricted', 'Bypass', 'Undefined']) expect(profileBlocked(p(ok))).toBe(false);
  });
  it('powershell.exe と pwsh の両方に聞く。無い方は飛ばし、同じ profile は 1 つにする', () => {
    const calls: string[] = [];
    const run = (exe: string) => { calls.push(exe); return exe === 'pwsh' ? null : 'C:\\p.ps1\nRemoteSigned\n'; };
    expect(resolveShellProfiles(run)).toEqual([{ shell: 'powershell', file: 'C:\\p.ps1', policy: 'RemoteSigned' }]);
    expect(calls).toEqual(['powershell.exe', 'pwsh']);
    expect(resolveShellProfiles(() => 'C:\\p.ps1\nRemoteSigned\n')).toHaveLength(1);
  });
});
