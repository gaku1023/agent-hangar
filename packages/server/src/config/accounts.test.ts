import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectMode } from '../../test/platform.ts';
import { AccountError, AccountStore, PRIMARY_ACCOUNT_ID } from './accounts.ts';

let home: string;
let homeDir: string;
let primaryDir: string;
const make = () => new AccountStore({ home, primaryDir, homeDir });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-acct-home-'));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-acct-user-'));
  primaryDir = path.join(homeDir, '.claude');
  fs.mkdirSync(primaryDir);
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
});

describe('AccountStore', () => {
  it('ファイルが無ければ、最初のアカウントだけがあり、それがいまのアカウント', () => {
    const s = make();
    expect(s.list().map((a) => [a.id, a.dir])).toEqual([[PRIMARY_ACCOUNT_ID, primaryDir]]);
    expect(s.current().id).toBe(PRIMARY_ACCOUNT_ID);
    expect(fs.existsSync(path.join(home, 'accounts.json'))).toBe(false);
  });

  it('追加すると ~/.claude-2 から空いている連番のディレクトリを割り当て、色は使っていないものを選び、0600 で保存する', () => {
    fs.mkdirSync(path.join(homeDir, '.claude-2'));
    const s = make();
    const a = s.add({ name: '大学' });
    expect(a.dir).toBe(path.join(homeDir, '.claude-3'));
    expect(a.color).not.toBe(s.primary().color);
    expectMode(path.join(home, 'accounts.json'), 0o600);
    expect(make().list().map((x) => x.name)).toEqual([s.primary().name, '大学']);
  });

  it('既にあるディレクトリを名指しで登録できる。相対パス、最初のディレクトリ、登録済みのディレクトリは断る', () => {
    const s = make();
    const dir = path.join(homeDir, '.claude-univ');
    expect(s.add({ name: '大学', dir }).dir).toBe(dir);
    expect(() => s.add({ name: 'x', dir: 'relative' })).toThrow(AccountError);
    expect(() => s.add({ name: 'y', dir: primaryDir })).toThrow(AccountError);
    expect(() => s.add({ name: 'z', dir: dir + '/' })).toThrow(AccountError);
  });

  it('名前は前後の空白を落とし、空・41 字以上・重複を断る', () => {
    const s = make();
    expect(s.add({ name: '  大学  ' }).name).toBe('大学');
    expect(() => s.add({ name: '   ' })).toThrow(AccountError);
    expect(() => s.add({ name: 'あ'.repeat(41) })).toThrow(AccountError);
    expect(() => s.add({ name: '大学' })).toThrow(AccountError);
  });

  it('いまのアカウントを変えて覚える。知らない id は 404', () => {
    const s = make();
    const a = s.add({ name: '大学' });
    s.setCurrent(a.id);
    expect(make().current().id).toBe(a.id);
    expect(() => s.setCurrent('nope')).toThrow(AccountError);
  });

  it('消すと、いまのアカウントだったときは最初のアカウントに戻る。ディレクトリは消さない。最初のアカウントは消せない', () => {
    const s = make();
    const a = s.add({ name: '大学' });
    fs.mkdirSync(a.dir);
    s.setCurrent(a.id);
    s.remove(a.id);
    expect(s.current().id).toBe(PRIMARY_ACCOUNT_ID);
    expect(fs.existsSync(a.dir)).toBe(true);
    expect(() => s.remove(PRIMARY_ACCOUNT_ID)).toThrow(AccountError);
  });

  it('壊れたファイルと、消えた id を指す currentId は、最初のアカウントに落とす', () => {
    fs.writeFileSync(path.join(home, 'accounts.json'), '{ not json');
    expect(make().current().id).toBe(PRIMARY_ACCOUNT_ID);
    fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({ currentId: 'gone', accounts: [{ id: 'a1', name: '大学', dir: path.join(homeDir, '.claude-2'), color: '#7a4a9e' }, { id: 5 }] }));
    const s = make();
    expect(s.current().id).toBe(PRIMARY_ACCOUNT_ID);
    expect(s.list().map((a) => a.id)).toEqual([PRIMARY_ACCOUNT_ID, 'a1']);
  });

  it('ディレクトリからアカウントを引く。末尾の / と . は無視する', () => {
    const s = make();
    const a = s.add({ name: '大学' });
    expect(s.byDir(a.dir + '/')?.id).toBe(a.id);
    expect(s.byDir(path.join(primaryDir, '.'))?.id).toBe(PRIMARY_ACCOUNT_ID);
    expect(s.byDir('/nowhere')).toBeNull();
  });

  it('名前と色を変えられる。最初のアカウントの名前も変えられる', () => {
    const s = make();
    expect(s.update(PRIMARY_ACCOUNT_ID, { name: '会社' }).name).toBe('会社');
    expect(make().primary().name).toBe('会社');
    expect(() => s.update(PRIMARY_ACCOUNT_ID, { color: 'red' })).toThrow(AccountError);
  });

  it('名前から場所の候補を作る。英数字は ~/.claude-<名前>、使えない文字は - に統一し、英数字が無ければ空いている連番', () => {
    const s = make();
    expect(s.suggestDir('univ')).toBe(path.join(homeDir, '.claude-univ'));
    expect(s.suggestDir(' Work Account ')).toBe(path.join(homeDir, '.claude-work-account'));
    expect(s.suggestDir('Ｌａｂ／2')).toBe(path.join(homeDir, '.claude-lab-2'));
    expect(s.suggestDir('大学')).toBe(path.join(homeDir, '.claude-2'));
    expect(s.suggestDir('')).toBe(path.join(homeDir, '.claude-2'));
  });
  it('候補の場所が登録済みなら、後ろに連番を付ける。登録していない既存のフォルダはそのまま候補にする（中身は確かめる画面で見せる）', () => {
    const s = make();
    s.add({ name: 'univ', dir: path.join(homeDir, '.claude-univ') });
    expect(s.suggestDir('univ')).toBe(path.join(homeDir, '.claude-univ-2'));
    fs.mkdirSync(path.join(homeDir, '.claude-lab'));
    expect(s.suggestDir('lab')).toBe(path.join(homeDir, '.claude-lab'));
  });
  it('打った場所を絶対パスに直す。~ と ~/ はホームから読み、相対パスは断る', () => {
    const s = make();
    expect(s.resolveDir('~/.claude-univ')).toBe(path.join(homeDir, '.claude-univ'));
    expect(s.resolveDir(' ~/.claude-univ/ ')).toBe(path.join(homeDir, '.claude-univ'));
    expect(s.resolveDir(path.join(homeDir, '.claude-x'))).toBe(path.join(homeDir, '.claude-x'));
    expect(() => s.resolveDir('.claude-x')).toThrow(AccountError);
    expect(() => s.resolveDir('')).toThrow(AccountError);
  });
});

describe('AccountStore (Codex)', () => {
  const makeCodex = () => new AccountStore({ home, primaryDir: path.join(homeDir, '.codex'), homeDir, file: 'codex-accounts.json', dirPrefix: '.codex-' });

  it('codex-accounts.json に持ち、ディレクトリは ~/.codex-<名前> と ~/.codex-N にする。accounts.json には触らない', () => {
    const s = makeCodex();
    expect(s.suggestDir('Work')).toBe(path.join(homeDir, '.codex-work'));
    expect(s.add({ name: 'work' }).dir).toBe(path.join(homeDir, '.codex-2'));
    expect(fs.existsSync(path.join(home, 'codex-accounts.json'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'accounts.json'))).toBe(false);
    expect(makeCodex().list().map((a) => a.name)).toEqual([s.primary().name, 'work']);
    expect(make().list()).toHaveLength(1);
  });
});
