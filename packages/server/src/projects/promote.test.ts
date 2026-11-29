import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { render } from '../i18n/message.ts';
import { upsertShared } from '../db/shared.ts';
import { promoteSession, PromoteError, type PromoteDeps } from './promote.ts';
import { ensureScratchProject, legacyScratchRoot, newScratchDir } from './scratch.ts';
import { posixIt } from '../../test/platform.ts';

let home: string;
let ws: string;
let db: Db;
let scratchId: string;
let dir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-pro-home-'));
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-pro-ws-'));
  db = openDb(':memory:');
  scratchId = ensureScratchProject(db, 'd', home);
  dir = newScratchDir(home);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'B');
  upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: dir, home_device: 'd', project_id: scratchId }, 'd');
  upsertShared(db, 'sessions', { id: 's9', provider: 'claude-code', provider_session_id: 'u9', cwd: '/elsewhere', home_device: 'd', project_id: null }, 'd');
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});

const deps = (over: Partial<PromoteDeps> = {}): PromoteDeps => ({ db, deviceId: 'd', home, workspaceRoot: ws, runAlive: () => false, gitInit: vi.fn(), ...over });

describe('promoteSession の作る場所', () => {
  it('作成場所が空なら parent の下に作り、parent も無ければ 400 で断る', () => {
    const parent = path.join(ws, 'picked');
    fs.mkdirSync(parent);
    expect(() => promoteSession(deps({ workspaceRoot: '' }), { sessionId: 's1', name: 'p', gitInit: false, moveFiles: false })).toThrow(PromoteError);
    const r = promoteSession(deps({ workspaceRoot: '' }), { sessionId: 's1', name: 'p', gitInit: false, moveFiles: false, parent });
    expect(db.prepare('select path from project_roots where project_id = ?').get(r.projectId)).toEqual({ path: path.join(parent, 'p') });
  });
});

describe('promoteSession', () => {
  it('ディレクトリとプロジェクトを作り、セッションを移し、ファイルを移動する', () => {
    const gitInit = vi.fn();
    const r = promoteSession(deps({ gitInit }), { sessionId: 's1', name: 'newproj', gitInit: true, moveFiles: true });
    expect(r.moved).toBe(true);
    expect(r.reason).toBeNull();
    expect(gitInit).toHaveBeenCalledWith(path.join(ws, 'newproj'));
    expect(fs.readFileSync(path.join(ws, 'newproj', 'a.txt'), 'utf8')).toBe('A');
    expect(fs.readFileSync(path.join(ws, 'newproj', 'sub', 'b.txt'), 'utf8')).toBe('B');
    expect(fs.existsSync(dir)).toBe(false);
    expect(db.prepare('select name, is_scratch from projects where id = ?').get(r.projectId)).toEqual({ name: 'newproj', is_scratch: 0 });
    expect(db.prepare('select path from project_roots where project_id = ? and device_id = ?').get(r.projectId, 'd')).toEqual({ path: path.join(ws, 'newproj') });
    // cwd は変えない。昇格後に再開するとクイックセッションのままである。
    expect(db.prepare('select project_id, cwd from sessions where id = ?').get('s1')).toEqual({ project_id: r.projectId, cwd: dir });
  });

  it('移した印のあるセッションは、移した先も新しいプロジェクトに書き換える。印の無いセッションには印を作らない', () => {
    upsertShared(db, 'session_states', { session_id: 's1', project_id: scratchId }, 'd', 'session_id');
    const r = promoteSession(deps(), { sessionId: 's1', name: 'pinned', gitInit: false, moveFiles: false });
    expect(db.prepare('select project_id from session_states where session_id = ?').get('s1')).toEqual({ project_id: r.projectId });
    expect(db.prepare('select project_id from sessions where id = ?').get('s1')).toEqual({ project_id: r.projectId });

    upsertShared(db, 'sessions', { id: 's2', provider: 'claude-code', provider_session_id: 'u2', cwd: dir, home_device: 'd', project_id: scratchId }, 'd');
    promoteSession(deps(), { sessionId: 's2', name: 'unpinned', gitInit: false, moveFiles: false });
    expect(db.prepare('select 1 from session_states where session_id = ?').get('s2')).toBeUndefined();
  });

  it('前のディレクトリ（~/.agent-hangar/scratch）の下の会話も、いままでどおり昇格してファイルを移せる', () => {
    const old = path.join(legacyScratchRoot(home), '20260901-100000');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'old.txt'), 'O');
    upsertShared(db, 'sessions', { id: 's-old', provider: 'claude-code', provider_session_id: 'u-old', cwd: old, home_device: 'd', project_id: scratchId }, 'd');
    const r = promoteSession(deps(), { sessionId: 's-old', name: 'fromold', gitInit: false, moveFiles: true });
    expect(r.moved).toBe(true);
    expect(fs.readFileSync(path.join(ws, 'fromold', 'old.txt'), 'utf8')).toBe('O');
  });
  it('理由は、言語を決めていない文でも返すので、経路は英語でも出せる', () => {
    const r = promoteSession(deps({ runAlive: () => true }), { sessionId: 's1', name: 'p-en', gitInit: false, moveFiles: true });
    expect(r.reason).toBe('Claude が実行中のため、ファイルを移動しませんでした。終了してから手動で移動してください');
    expect(render('en', r.reasonMessage!)).toBe('Claude is running, so the files were not moved. End it, then move them by hand');
    expect(promoteSession(deps(), { sessionId: 's1', name: 'p-none', gitInit: false, moveFiles: false })).toMatchObject({ reason: null, reasonMessage: null });
  });

  it('run が生きていれば移動せず、理由を返す。gitInit が偽なら呼ばない', () => {
    const gitInit = vi.fn();
    const r = promoteSession(deps({ runAlive: () => true, gitInit }), { sessionId: 's1', name: 'p2', gitInit: false, moveFiles: true });
    expect(r).toMatchObject({ moved: false, reason: 'Claude が実行中のため、ファイルを移動しませんでした。終了してから手動で移動してください' });
    expect(gitInit).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, 'a.txt'))).toBe(true);
    expect(fs.existsSync(path.join(ws, 'p2'))).toBe(true);
    expect(promoteSession(deps(), { sessionId: 's1', name: 'p3', gitInit: false, moveFiles: false })).toMatchObject({ moved: false, reason: null });
    expect(fs.existsSync(path.join(dir, 'a.txt'))).toBe(true);
  });

  it('検査：無いセッション、悪い名前、クイックセッション外、既存のディレクトリ', () => {
    expect(() => promoteSession(deps(), { sessionId: 'nope', name: 'x', gitInit: false, moveFiles: false })).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => promoteSession(deps(), { sessionId: 's1', name: '', gitInit: false, moveFiles: false })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => promoteSession(deps(), { sessionId: 's1', name: 'a/b', gitInit: false, moveFiles: false })).toThrow(PromoteError);
    expect(() => promoteSession(deps(), { sessionId: 's1', name: 'a\\b', gitInit: false, moveFiles: false })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => promoteSession(deps(), { sessionId: 's1', name: '..', gitInit: false, moveFiles: false })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => promoteSession(deps(), { sessionId: 's9', name: 'x', gitInit: false, moveFiles: false })).toThrow(expect.objectContaining({ status: 400 }));
    fs.mkdirSync(path.join(ws, 'taken'));
    fs.writeFileSync(path.join(ws, 'taken', 'keep.txt'), 'KEEP');
    expect(() => promoteSession(deps(), { sessionId: 's1', name: 'taken', gitInit: false, moveFiles: false })).toThrow(expect.objectContaining({ status: 409 }));
    expect(fs.readFileSync(path.join(ws, 'taken', 'keep.txt'), 'utf8')).toBe('KEEP');
    expect(db.prepare("select count(*) c from projects where name = 'taken'").get()).toEqual({ c: 0 });
  });

  it('git init が失敗したら作ったディレクトリを消して 400', () => {
    const d = deps({ gitInit: (dest) => { fs.mkdirSync(path.join(dest, '.git')); throw new Error('git が無い'); } });
    expect(() => promoteSession(d, { sessionId: 's1', name: 'fail', gitInit: true, moveFiles: false })).toThrow(/git が無い/);
    expect(fs.existsSync(path.join(ws, 'fail'))).toBe(false);
    expect(db.prepare("select count(*) c from projects where name = 'fail'").get()).toEqual({ c: 0 });
  });

  it('git init が失敗しても、.git 以外のものが残っていればディレクトリを消さない', () => {
    const d = deps({ gitInit: (dest) => { fs.writeFileSync(path.join(dest, 'important.txt'), 'X'); throw new Error('途中で落ちた'); } });
    expect(() => promoteSession(d, { sessionId: 's1', name: 'keep', gitInit: true, moveFiles: false })).toThrow(expect.objectContaining({ status: 400 }));
    expect(fs.readFileSync(path.join(ws, 'keep', 'important.txt'), 'utf8')).toBe('X');
    expect(db.prepare("select count(*) c from projects where name = 'keep'").get()).toEqual({ c: 0 });
  });

  it('移動先に同じ名前のものがあれば、何も移動せず理由を返す', () => {
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'scratch');
    const d = deps({ gitInit: (dest) => { fs.mkdirSync(path.join(dest, '.git')); fs.writeFileSync(path.join(dest, '.git', 'HEAD'), 'fresh'); } });
    const r = promoteSession(d, { sessionId: 's1', name: 'clash', gitInit: true, moveFiles: true });
    expect(r).toMatchObject({ moved: false, reason: expect.stringContaining('.git') });
    // 移動先は上書きされず、クイックセッション側も残る。
    expect(fs.readFileSync(path.join(ws, 'clash', '.git', 'HEAD'), 'utf8')).toBe('fresh');
    expect(fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8')).toBe('scratch');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('A');
    expect(fs.existsSync(path.join(ws, 'clash', 'a.txt'))).toBe(false);
  });

  // 書けない・読めない状態を chmod で作る。Windows の chmod ではできない。
  posixIt('移動の途中で失敗したら、移したものをクイックセッションに戻して理由を返す', () => {
    // zz は書き込み権限が無いディレクトリなので、親をまたぐ rename が EACCES で落ちる。
    // 名前順に a.txt、sub、zz と移すので、失敗するのは 2 つ移した後である。
    const zz = path.join(dir, 'zz');
    fs.mkdirSync(zz);
    fs.writeFileSync(path.join(zz, 'c.txt'), 'C');
    fs.chmodSync(zz, 0o555);
    try {
      const r = promoteSession(deps(), { sessionId: 's1', name: 'partial', gitInit: false, moveFiles: true });
      expect(r).toMatchObject({ moved: false, reason: expect.stringContaining('戻しました') });
      expect(r.reason).not.toMatch(/EACCES.*\n/);
      // 元に戻っている。移動先は空である。
      expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('A');
      expect(fs.readFileSync(path.join(dir, 'sub', 'b.txt'), 'utf8')).toBe('B');
      expect(fs.readFileSync(path.join(zz, 'c.txt'), 'utf8')).toBe('C');
      expect(fs.readdirSync(path.join(ws, 'partial'))).toEqual([]);
    } finally {
      fs.chmodSync(zz, 0o755);
    }
  });

  // 書けない・読めない状態を chmod で作る。Windows の chmod ではできない。
  posixIt('移動を始められなければ、何も動かさずに理由を返す', () => {
    fs.chmodSync(dir, 0o555);
    try {
      const r = promoteSession(deps(), { sessionId: 's1', name: 'stuck', gitInit: false, moveFiles: true });
      expect(r).toMatchObject({ moved: false, reason: expect.stringContaining('残っています') });
      expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('A');
      expect(fs.readdirSync(path.join(ws, 'stuck'))).toEqual([]);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it('cwd がクイックセッションの外を指すシンボリックリンクなら、その先のファイルを移さない', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-pro-out-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'S');
    const link = path.join(path.dirname(dir), 'linked');
    fs.symlinkSync(outside, link);
    upsertShared(db, 'sessions', { id: 's2', provider: 'claude-code', provider_session_id: 'u2', cwd: link, home_device: 'd', project_id: scratchId }, 'd');
    const r = promoteSession(deps(), { sessionId: 's2', name: 'linkproj', gitInit: false, moveFiles: true });
    expect(r).toMatchObject({ moved: false, reason: expect.stringContaining('クイックセッションの保存先の外部') });
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('S');
    expect(fs.existsSync(path.join(ws, 'linkproj', 'secret.txt'))).toBe(false);
    expect(fs.existsSync(link)).toBe(true);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('クイックセッションのディレクトリが既に無ければ、移動せず理由を返す', () => {
    fs.rmSync(dir, { recursive: true, force: true });
    const r = promoteSession(deps(), { sessionId: 's1', name: 'gone', gitInit: false, moveFiles: true });
    expect(r).toMatchObject({ moved: false, reason: expect.stringContaining('見つかりません') });
    expect(db.prepare('select project_id from sessions where id = ?').get('s1')).toEqual({ project_id: r.projectId });
  });
});
