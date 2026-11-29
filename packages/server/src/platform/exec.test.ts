import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFakeTool } from '../../test/fake-bin.ts';
import { findInDirs, isCommandName, knownDirs, MUX_NAMES, needsShell, pathExts, resolveCodexNpmShim, resolveNpmExeShim, splitPathEnv } from './exec.ts';

const dirs: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-exec-')); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('splitPathEnv', () => {
  it('macOS と Linux は : で分ける', () => {
    expect(splitPathEnv('/a:/b::/c', 'darwin')).toEqual(['/a', '/b', '/c']);
    expect(splitPathEnv(undefined, 'linux')).toEqual([]);
  });
  it('Windows は ; で分け、空の項目を飛ばし、引用符を外す', () => {
    expect(splitPathEnv('C:\\a;;"C:\\Program Files\\x";D:\\b;', 'win32')).toEqual(['C:\\a', 'C:\\Program Files\\x', 'D:\\b']);
  });
});

describe('pathExts', () => {
  it('Windows は PATHEXT を小文字で返し、無ければ既定を使う', () => {
    expect(pathExts({ PATHEXT: '.EXE;.CMD' }, 'win32')).toEqual(['.exe', '.cmd']);
    expect(pathExts({}, 'win32')).toEqual(['.com', '.exe', '.bat', '.cmd']);
    expect(pathExts({ PATHEXT: '  ' }, 'win32')).toEqual(['.com', '.exe', '.bat', '.cmd']);
  });
  it('ほかの OS は拡張子を補わない', () => {
    expect(pathExts({ PATHEXT: '.EXE' }, 'darwin')).toEqual(['']);
  });
});

describe('isCommandName', () => {
  it('区切りを含まず ~ で始まらないものが名前', () => {
    expect(isCommandName('tmux', 'darwin')).toBe(true);
    expect(isCommandName('/usr/bin/tmux', 'darwin')).toBe(false);
    expect(isCommandName('~/bin/tmux', 'darwin')).toBe(false);
    expect(isCommandName('psmux', 'win32')).toBe(true);
    expect(isCommandName('psmux.exe', 'win32')).toBe(true);
    expect(isCommandName('C:\\tools\\psmux.exe', 'win32')).toBe(false);
    expect(isCommandName('tools\\psmux.exe', 'win32')).toBe(false);
    expect(isCommandName('C:psmux.exe', 'win32')).toBe(false);
  });
});

describe('needsShell と MUX_NAMES', () => {
  it('.cmd と .bat だけがシェルを要る', () => {
    expect(needsShell('C:\\x\\code.cmd', 'win32')).toBe(true);
    expect(needsShell('C:\\x\\a.BAT', 'win32')).toBe(true);
    expect(needsShell('C:\\x\\claude.exe', 'win32')).toBe(false);
    expect(needsShell('/x/code.cmd', 'darwin')).toBe(false);
  });
  it('Windows は psmux を先に探す', () => {
    expect(MUX_NAMES('win32')).toEqual(['psmux', 'tmux']);
    expect(MUX_NAMES('darwin')).toEqual(['tmux']);
  });
});

describe('knownDirs', () => {
  it('macOS は Homebrew とローカルのディレクトリ', () => {
    expect(knownDirs({ HOME: '/Users/me' }, 'darwin', '/x')).toEqual(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', path.join('/Users/me', '.local', 'bin'), path.join('/Users/me', '.claude', 'local')]);
  });
  it('Windows は claude のディレクトリと winget のディレクトリ。LOCALAPPDATA が無ければ足さない', () => {
    expect(knownDirs({ USERPROFILE: 'C:\\Users\\me', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32', 'C:\\x')).toEqual([
      path.join('C:\\Users\\me', '.local', 'bin'),
      path.join('C:\\Users\\me\\AppData\\Local', 'Microsoft', 'WinGet', 'Links'),
    ]);
    expect(knownDirs({}, 'win32', 'C:\\x')).toEqual([path.join('C:\\x', '.local', 'bin')]);
  });
});

describe('findInDirs（実物のファイル）', () => {
  it('並べた順に探し、実行できるものを返す。無ければ null', () => {
    const a = tmp();
    const b = tmp();
    const tool = writeFakeTool(b, 'mytool', { sh: 'echo ok', cmd: '@echo ok' });
    expect(findInDirs('mytool', [a, b])).toBe(tool);
    expect(findInDirs('nope', [a, b])).toBeNull();
    expect(findInDirs('mytool', [])).toBeNull();
  });
  // 空白と日本語を含むディレクトリ（C:\Program Files、C:\Users\山田）でも見つける。
  it('空白と日本語を含むディレクトリでも見つける', () => {
    const d = path.join(tmp(), 'Program Files 山田');
    fs.mkdirSync(d);
    const tool = writeFakeTool(d, 'mytool', { sh: 'echo ok', cmd: '@echo ok' });
    expect(findInDirs('mytool', [d])).toBe(tool);
  });
  it.runIf(process.platform === 'win32')('Windows では拡張子を付けた名前でも、付けない名前でも見つける', () => {
    const d = tmp();
    const tool = writeFakeTool(d, 'mytool', { sh: 'echo ok', cmd: '@echo ok' });
    expect(findInDirs('mytool.cmd', [d])).toBe(tool);
    expect(findInDirs('MYTOOL', [d])?.toLowerCase()).toBe(tool.toLowerCase());
    fs.writeFileSync(path.join(d, 'readme.txt'), 'x');
    expect(findInDirs('readme.txt', [d])).toBeNull();
  });
});

describe('resolveNpmExeShim', () => {
  // npm の cmd-shim が、実行ファイル（#! の無い .exe）を指すときに書く形。@opencode/cli 2.x の bin は bin/opencode.exe である。
  const shim = (target: string) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\${target}"   %*\r\n`;
  const exeOf = (dir: string) => {
    const exe = path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    return exe;
  };

  it('npm の .cmd が .exe を指していれば、その .exe を返す', () => {
    const dir = tmp();
    const exe = exeOf(dir);
    const cmd = path.join(dir, 'opencode.cmd');
    fs.writeFileSync(cmd, shim('node_modules\\@opencode\\cli\\bin\\opencode.exe'));
    expect(resolveNpmExeShim(cmd, 'win32')).toBe(exe);
  });

  it('古い cmd-shim の %~dp0 の形も読む', () => {
    const dir = tmp();
    const exe = exeOf(dir);
    const cmd = path.join(dir, 'opencode.cmd');
    fs.writeFileSync(cmd, `@"%~dp0\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n`);
    expect(resolveNpmExeShim(cmd, 'win32')).toBe(exe);
  });

  it('.exe でない先（node のスクリプト）、指す先が無い、npm の形でない、.cmd でない、Windows でない、はそのまま返す', () => {
    const dir = tmp();
    exeOf(dir);
    const cases: [string, string][] = [
      ['node.cmd', `"%_prog%"  "%dp0%\\node_modules\\x\\bin\\x.js" %*\r\n`],
      ['missing.cmd', shim('node_modules\\nothing\\opencode.exe')],
      ['plain.cmd', '@echo off\r\n"C:\\node.exe" "C:\\x.mjs" %*\r\n'],
    ];
    for (const [name, body] of cases) {
      const cmd = path.join(dir, name);
      fs.writeFileSync(cmd, body);
      expect(resolveNpmExeShim(cmd, 'win32')).toBe(cmd);
    }
    const good = path.join(dir, 'opencode.cmd');
    fs.writeFileSync(good, shim('node_modules\\@opencode\\cli\\bin\\opencode.exe'));
    expect(resolveNpmExeShim(good, 'darwin')).toBe(good);
    expect(resolveNpmExeShim(path.join(dir, 'opencode.exe'), 'win32')).toBe(path.join(dir, 'opencode.exe'));
    expect(resolveNpmExeShim(path.join(dir, 'nothing.cmd'), 'win32')).toBe(path.join(dir, 'nothing.cmd'));
  });
});

describe('resolveCodexNpmShim', () => {
  // @openai/codex の cmd-shim は node のスクリプト（bin/codex.js）を指し、スクリプトが対の包み（@openai/codex-win32-x64）の vendor の codex.exe を起動する。
  const shim = `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
  const put = (file: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); return file; };
  const setup = () => {
    const dir = tmp();
    const cmd = path.join(dir, 'codex.cmd');
    fs.writeFileSync(cmd, shim);
    return { dir, cmd, pkg: path.join(dir, 'node_modules', '@openai', 'codex') };
  };
  const vendor = (root: string, plat: string, triple: string) => path.join(root, 'node_modules', '@openai', plat, 'vendor', triple, 'bin', 'codex.exe');

  it('包みの中に入れ子で入った対の包み（npm の既定）の codex.exe を返す', () => {
    const { cmd, pkg } = setup();
    const exe = put(vendor(pkg, 'codex-win32-x64', 'x86_64-pc-windows-msvc'));
    expect(resolveCodexNpmShim(cmd, 'win32', 'x64')).toBe(exe);
  });

  it('node_modules の直下に引き上げられた対の包み、arm64、古い版の包みの中の vendor も読む', () => {
    const a = setup();
    const hoisted = put(vendor(a.dir, 'codex-win32-arm64', 'aarch64-pc-windows-msvc'));
    expect(resolveCodexNpmShim(a.cmd, 'win32', 'arm64')).toBe(hoisted);
    const b = setup();
    const old = put(path.join(b.pkg, 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'));
    expect(resolveCodexNpmShim(b.cmd, 'win32', 'x64')).toBe(old);
  });

  it('codex.exe が無い、codex の包みでない、Windows でない、.cmd でない、はそのまま返す', () => {
    const { dir, cmd, pkg } = setup();
    expect(resolveCodexNpmShim(cmd, 'win32', 'x64')).toBe(cmd);
    put(vendor(pkg, 'codex-win32-x64', 'x86_64-pc-windows-msvc'));
    expect(resolveCodexNpmShim(cmd, 'darwin', 'x64')).toBe(cmd);
    expect(resolveCodexNpmShim(cmd, 'win32', 'ia32')).toBe(cmd);
    const other = path.join(dir, 'other.cmd');
    fs.writeFileSync(other, shim.replace('@openai\\codex\\bin\\codex.js', '@foo\\bar\\bin\\bar.js'));
    expect(resolveCodexNpmShim(other, 'win32', 'x64')).toBe(other);
    expect(resolveCodexNpmShim(path.join(dir, 'codex.exe'), 'win32', 'x64')).toBe(path.join(dir, 'codex.exe'));
    expect(resolveCodexNpmShim(path.join(dir, 'nothing.cmd'), 'win32', 'x64')).toBe(path.join(dir, 'nothing.cmd'));
  });
});
