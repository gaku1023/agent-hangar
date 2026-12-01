import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { shellHookLine, shellScriptPath } from './shellHook.ts';
import { bundledHangarIn, createShellWrap } from './shellWrap.ts';

describe('包みの本体と、この PC の状態', () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-home-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const wrap = (o: { host?: string; tmuxPath?: string | null; subcommands?: readonly string[]; zshrc?: string; platform?: NodeJS.Platform } = {}) => {
    let tmuxPath = o.tmuxPath === undefined ? '/opt/tmux' : o.tmuxPath;
    let subcommands = o.subcommands ?? ['agents'];
    let opencode = false;
    const w = createShellWrap({
      home, host: o.host ?? '127.0.0.1', port: 4321,
      tmuxPath: () => tmuxPath, subcommands: () => subcommands, opencode: () => (opencode ? {} : null),
      bundledHangar: null, zshrc: () => o.zshrc ?? path.join(home, '.zshrc'),
      errorLog: () => {},
      // 包みは macOS の zsh のものなので、試験は動いている OS によらず macOS として走らせる。
      platform: o.platform ?? 'darwin',
    });
    return { w, setTmux: (p: string | null) => { tmuxPath = p; }, setSubcommands: (l: readonly string[]) => { subcommands = l; }, setOpencode: (on: boolean) => { opencode = on; } };
  };
  const script = () => fs.readFileSync(shellScriptPath(home), 'utf8');

  it('opencode の包みは、設定で opencode と横取りを入れたときだけ書き、切れば書き直して外す', () => {
    const t = wrap();
    t.w.write();
    expect(script()).not.toContain('function opencode');
    t.setOpencode(true);
    t.w.write();
    expect(script()).toContain('function opencode {');
    t.setOpencode(false);
    t.w.write();
    expect(script()).not.toContain('function opencode');
  });

  it('本体には、実際に待ち受けているポートと tmux のパスとサブコマンドを埋め込む', () => {
    const { w } = wrap({ subcommands: ['agents', 'newcmd'] });
    w.write();
    const text = script();
    expect(text).toContain('http://127.0.0.1:4321');
    expect(text).toContain('/opt/tmux');
    expect(text).toContain('    agents|newcmd) command claude');
  });

  it('どこからでも受ける待ち受け（0.0.0.0、::）でも、本体が叩く先はローカルにする', () => {
    for (const host of ['0.0.0.0', '::']) {
      wrap({ host }).w.write();
      expect(script()).toContain('http://127.0.0.1:4321');
    }
  });

  it('書き直すたびに、そのときの tmux のパスとサブコマンドを読む', () => {
    const t = wrap();
    t.w.write();
    t.setTmux('/usr/local/bin/tmux');
    t.setSubcommands(['other']);
    t.w.write();
    const text = script();
    expect(text).toContain('/usr/local/bin/tmux');
    expect(text).toContain('    other) command claude');
  });

  it('本体を書けなくても投げない', () => {
    // 保存先が普通のファイルの下を指している。
    fs.writeFileSync(path.join(home, 'shell'), 'x');
    expect(() => wrap().w.write()).not.toThrow();
  });

  it('この PC の状態は、~/.zshrc に 1 行があるかと、tmux を実行できるかで決まる', () => {
    const zshrc = path.join(home, '.zshrc');
    const tmux = path.join(home, 'tmux');
    fs.writeFileSync(tmux, '#!/bin/sh\n', { mode: 0o755 });
    const t = wrap({ tmuxPath: tmux, zshrc });
    expect(t.w.hook()).toMatchObject({ state: 'off', zshrc, line: shellHookLine(home) });
    expect(t.w.hook().command).toBe(t.w.installCommand());
    fs.writeFileSync(zshrc, `${shellHookLine(home)}\n`);
    expect(t.w.hook().state).toBe('on');
    // tmux が無ければ、1 行があっても包めない。
    t.setTmux(null);
    expect(t.w.hook().state).toBe('unsupported');
  });

  it('Windows では hangar.ps1 を BOM 付きで置き、profile の行で on と off を返す', () => {
    const exe = path.join(home, 'psmux.exe');
    fs.writeFileSync(exe, '', { mode: 0o755 });
    const profile = path.join(home, 'Documents', 'profile.ps1');
    let profiles = [{ shell: 'powershell' as const, file: profile, policy: 'RemoteSigned' }];
    const w = createShellWrap({ home, host: '127.0.0.1', port: 4321, tmuxPath: () => exe, subcommands: () => [], bundledHangar: null, profiles: () => profiles, errorLog: () => {}, platform: 'win32' });
    w.write();
    const ps = shellScriptPath(home, 'powershell');
    expect([...fs.readFileSync(ps).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(fs.existsSync(shellScriptPath(home))).toBe(false);
    expect(w.hook()).toMatchObject({ state: 'off', osSupported: true, zshrc: profile });
    fs.mkdirSync(path.dirname(profile), { recursive: true });
    fs.writeFileSync(profile, `${shellHookLine(home, undefined, 'powershell')}\r\n`);
    expect(w.hook().state).toBe('on');
    profiles = [];
    expect(w.hook().state).toBe('unsupported');
  });

  it('macOS では、この OS で使えると返す', () => {
    expect(wrap().w.hook().osSupported).toBe(true);
  });

  it('同梱の hangar は、サーバの入口の隣の bin/hangar にあるときだけ見つかる', () => {
    expect(bundledHangarIn(home, 'darwin')).toBeNull();
    fs.mkdirSync(path.join(home, 'bin'));
    fs.writeFileSync(path.join(home, 'bin', 'hangar'), '');
    expect(bundledHangarIn(home, 'darwin')).toBe(path.join(home, 'bin', 'hangar'));
  });

  it('Windows では、同梱の hangar は bin\\hangar.cmd である', () => {
    expect(bundledHangarIn(home, 'win32')).toBeNull();
    fs.mkdirSync(path.join(home, 'bin'));
    fs.writeFileSync(path.join(home, 'bin', 'hangar'), '');
    expect(bundledHangarIn(home, 'win32')).toBeNull();
    fs.writeFileSync(path.join(home, 'bin', 'hangar.cmd'), '');
    expect(bundledHangarIn(home, 'win32')).toBe(path.join(home, 'bin', 'hangar.cmd'));
    // macOS の束には hangar.cmd は無く、bin/hangar を見る。
    expect(bundledHangarIn(home, 'darwin')).toBe(path.join(home, 'bin', 'hangar'));
  });
});
