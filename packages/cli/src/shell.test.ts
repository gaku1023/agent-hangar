import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SHELL_MARKER, shellScriptPath } from '@agent-hangar/server';
import { runShellInstall, runShellUninstall, shellStatusLine } from './shell.ts';
import { posixDescribe } from '../../server/test/platform.ts';

let dir: string;
let home: string;
let zshrc: string;
let ok: string;
let off: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-cli-shell-'));
  home = path.join(dir, '.agent-hangar');
  zshrc = path.join(dir, '.zshrc');
  fs.writeFileSync(zshrc, 'export A=1\n');
  // 実行できる tmux と、実行できないファイル。包み方は hangar の tmux の中で claude を起動するので、tmux が要る。
  ok = path.join(dir, 'tmux-ok');
  fs.writeFileSync(ok, '#!/bin/sh\n', { mode: 0o755 });
  off = path.join(dir, 'tmux-off');
  fs.writeFileSync(off, '', { mode: 0o644 });
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const base = () => ({ home, zshrc, loginShell: '/bin/zsh', log: (s: string) => logs.push(s) });
let logs: string[] = [];
beforeEach(() => { logs = []; });

// zsh の包み。Windows の包みは次の区切りで作る。
posixDescribe('hangar shell install', () => {
  it('行を見せて承認を得てから足し、本体を置き、控えを取る', async () => {
    const asked: string[] = [];
    const r = await runShellInstall({ ...base(), tmuxPath: ok, ask: async (q) => { asked.push(q); return true; } });
    expect(r.installed).toBe(true);
    expect(asked).toHaveLength(1);
    const rc = fs.readFileSync(zshrc, 'utf8');
    expect(rc.startsWith('export A=1\n')).toBe(true);
    expect(rc).toContain(SHELL_MARKER);
    expect(fs.existsSync(shellScriptPath(home))).toBe(true);
    // 本体には hangar の接続先、トークンのファイル、tmux のパスを埋め込む。トークンそのものは書かない。
    const body = fs.readFileSync(shellScriptPath(home), 'utf8');
    expect(body).toContain("__agent_hangar_url='http://127.0.0.1:4177'");
    expect(body).toContain(`__agent_hangar_token_file='${path.join(home, 'token')}'`);
    expect(body).toContain(`__agent_hangar_tmux='${ok}'`);
    expect(logs.some((l) => l.startsWith('バックアップ: '))).toBe(true);
    // 二度目は聞かずに済ませる。
    const again = await runShellInstall({ ...base(), tmuxPath: ok, ask: async () => { throw new Error('聞かない'); } });
    expect(again.installed).toBe(true);
    expect(fs.readFileSync(zshrc, 'utf8')).toBe(rc);
  });
  it('断られたら書き換えない', async () => {
    const r = await runShellInstall({ ...base(), tmuxPath: ok, ask: async () => false });
    expect(r.installed).toBe(false);
    expect(fs.readFileSync(zshrc, 'utf8')).toBe('export A=1\n');
  });
  it('tmux が無い PC と、zsh でないログインシェルでは入れない', async () => {
    expect((await runShellInstall({ ...base(), tmuxPath: off, yes: true })).installed).toBe(false);
    expect((await runShellInstall({ ...base(), tmuxPath: null, yes: true })).installed).toBe(false);
    expect((await runShellInstall({ ...base(), loginShell: '/bin/bash', tmuxPath: ok, yes: true })).installed).toBe(false);
    expect(fs.readFileSync(zshrc, 'utf8')).toBe('export A=1\n');
  });
});

// zsh の包み。Windows の包みは次の区切りで作る。
posixDescribe('hangar shell uninstall と status', () => {
  it('足した行だけを外し、状態を 1 行で出す', async () => {
    expect(shellStatusLine({ zshrc, tmuxPath: ok })).toMatch(/未インストール/);
    expect(shellStatusLine({ zshrc, tmuxPath: off })).toMatch(/使えません/);
    await runShellInstall({ ...base(), tmuxPath: ok, yes: true });
    expect(shellStatusLine({ zshrc, tmuxPath: ok })).toMatch(/インストール済み/);
    expect(runShellUninstall({ zshrc, log: () => {} }).removed).toBe(true);
    expect(fs.readFileSync(zshrc, 'utf8')).toBe('export A=1\n');
    expect(runShellUninstall({ zshrc, log: () => {} }).removed).toBe(false);
  });
});

// PowerShell の包み。どの OS の上でも、Windows として確かめる。
describe('hangar shell（Windows の PowerShell）', () => {
  let profile: string;
  let profile7: string;
  beforeEach(() => {
    profile = path.join(dir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1');
    profile7 = path.join(dir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
  });
  const ps = (policy5 = 'RemoteSigned', policy7 = 'RemoteSigned') => [
    { shell: 'powershell' as const, file: profile, policy: policy5 },
    { shell: 'pwsh' as const, file: profile7, policy: policy7 },
  ];
  const win = () => ({ home, loginShell: '', log: (s: string) => logs.push(s), tmuxPath: ok, platform: 'win32' as const, yes: true });

  it('install は hangar.ps1 を置き、5.1 と 7 の両方の profile に ASCII の 1 行を足す', async () => {
    const r = await runShellInstall({ ...win(), profiles: ps() });
    expect(r.installed).toBe(true);
    expect(fs.existsSync(shellScriptPath(home, 'powershell'))).toBe(true);
    for (const f of [profile, profile7]) {
      const t = fs.readFileSync(f, 'utf8');
      expect(t).toContain(SHELL_MARKER);
      expect(/^[\x20-\x7e\r\n]+$/.test(t)).toBe(true);
    }
    expect(fs.existsSync(shellScriptPath(home))).toBe(false);
    expect(shellStatusLine({ profiles: ps(), tmuxPath: ok, platform: 'win32' })).toMatch(/インストール済み/);
    expect(runShellUninstall({ profiles: ps(), platform: 'win32', log: () => {} }).removed).toBe(true);
    expect(fs.readFileSync(profile, 'utf8')).not.toContain(SHELL_MARKER);
  });

  it('実行ポリシーが Restricted か AllSigned だけなら、何も書かずに Set-ExecutionPolicy を案内する', async () => {
    const r = await runShellInstall({ ...win(), profiles: ps('Restricted', 'AllSigned') });
    expect(r.installed).toBe(false);
    expect(logs.join('\n')).toContain('Set-ExecutionPolicy -Scope CurrentUser RemoteSigned');
    expect(fs.existsSync(profile)).toBe(false);
    expect(fs.existsSync(shellScriptPath(home, 'powershell'))).toBe(false);
  });

  it('片方だけ読めないときは、読める方にだけ足す', async () => {
    await runShellInstall({ ...win(), profiles: ps('Restricted', 'RemoteSigned') });
    expect(fs.existsSync(profile)).toBe(false);
    expect(fs.readFileSync(profile7, 'utf8')).toContain(SHELL_MARKER);
  });

  it('PowerShell が無い、psmux が無いときは入れない', async () => {
    expect((await runShellInstall({ ...win(), profiles: [] })).installed).toBe(false);
    expect((await runShellInstall({ ...win(), profiles: ps(), tmuxPath: null })).installed).toBe(false);
    expect(fs.existsSync(profile)).toBe(false);
  });
});
