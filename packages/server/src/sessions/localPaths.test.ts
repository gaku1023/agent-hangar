import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expandLocalPath, openPathCommand, resolveLocalPath } from './localPaths.ts';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-'));
  fs.mkdirSync(path.join(root, '素材', '本番_v1'), { recursive: true });
  fs.writeFileSync(path.join(root, '素材', 'index.html'), '');
  fs.writeFileSync(path.join(root, '素材', 'note.md'), '');
  fs.writeFileSync(path.join(root, '素材', 'export.sh'), '');
  fs.mkdirSync(path.join(root, 'Tool.app'));
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const opts = () => ({ home: root, platform: 'darwin' as const });

describe('resolveLocalPath', () => {
  it('フォルダ・ページ・ファイル・実行を見分ける', () => {
    const dir = path.join(root, '素材', '本番_v1') + '/';
    expect(resolveLocalPath(dir, opts())).toEqual({ length: dir.length, kind: 'dir' });
    expect(resolveLocalPath(path.join(root, '素材', 'index.html'), opts())?.kind).toBe('page');
    expect(resolveLocalPath(path.join(root, '素材', 'note.md'), opts())?.kind).toBe('file');
    expect(resolveLocalPath(path.join(root, '素材', 'export.sh'), opts())?.kind).toBe('exec');
    expect(resolveLocalPath(path.join(root, 'Tool.app'), opts())?.kind).toBe('exec');
  });

  it('後ろに続く日本語を削って、存在する中でいちばん長い先頭を採る', () => {
    const base = path.join(root, '素材', '本番_v1');
    expect(resolveLocalPath(`${base}にあります`, opts())).toEqual({ length: base.length, kind: 'dir' });
    expect(resolveLocalPath(`${base}/にあります`, opts())).toEqual({ length: base.length + 1, kind: 'dir' });
  });

  it('~/ を家として読む', () => {
    expect(resolveLocalPath('~/素材/note.md', opts())).toEqual({ length: '~/素材/note.md'.length, kind: 'file' });
  });

  it('無いパスと相対パスは null', () => {
    expect(resolveLocalPath(path.join(root, 'nope', 'x.txt'), opts())).toBeNull();
    expect(resolveLocalPath('/api/sessions', { ...opts(), stat: () => undefined })).toBeNull();
    expect(resolveLocalPath('素材/note.md', opts())).toBeNull();
  });
});

describe('expandLocalPath', () => {
  it('Windows はドライブの付いたパスだけ', () => {
    expect(expandLocalPath('C:\\Users\\a\\x.txt', 'C:\\Users\\a', 'win32')).toBe('C:\\Users\\a\\x.txt');
    expect(expandLocalPath('/Users/a', 'C:\\Users\\a', 'win32')).toBeNull();
  });
});

describe('openPathCommand', () => {
  it('OS ごとの開き方と表示', () => {
    expect(openPathCommand('/a/b', 'open', 'darwin')).toEqual({ file: 'open', args: ['/a/b'] });
    expect(openPathCommand('/a/b', 'reveal', 'darwin')).toEqual({ file: 'open', args: ['-R', '/a/b'] });
    expect(openPathCommand('C:\\a\\b.txt', 'reveal', 'win32')).toEqual({ file: 'explorer.exe', args: ['/select,C:\\a\\b.txt'] });
    expect(openPathCommand('/a/b.txt', 'reveal', 'linux')).toEqual({ file: 'xdg-open', args: ['/a'] });
  });
});
