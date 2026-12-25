import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { posixIt } from '../../../../test/platform.ts';
import { ClaudeDirWatch, claudeDirDrifts, isClaudeDirDrift } from './claudeDir.ts';
import type { Drift } from './types.ts';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-cdir-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const entry = (name: string): Drift => ({ contract: 'claude-dir', value: `entry=${name}`, version: null });

describe('claudeDirDrifts', () => {
  // 共有のリンクは symlink で張る。Windows は権限が要るので、リンクを含む試験は飛ばす。
  posixIt('リンクでも、アカウントごとに持つと知っている項目でもないものだけを、名前の順に返す', () => {
    const primary = path.join(tmp, 'primary');
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(primary);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(primary, 'settings.json'), '{}');
    fs.symlinkSync(path.join(primary, 'settings.json'), path.join(dir, 'settings.json'));
    fs.writeFileSync(path.join(dir, '.claude.json'), '{}');
    fs.mkdirSync(path.join(dir, 'cache'));
    fs.writeFileSync(path.join(dir, '.DS_Store'), '');
    // 共有のはずの名前が実体なのは、リンクの問題として別に出す（provider/claude-code/config/accountLinks.ts の linkProblem）。ここでは数えない。
    fs.mkdirSync(path.join(dir, 'skills'));
    fs.mkdirSync(path.join(dir, 'zeta-new'));
    fs.writeFileSync(path.join(dir, 'alpha-new.json'), '{}');
    expect(claudeDirDrifts(dir)).toEqual([entry('alpha-new.json'), entry('zeta-new')]);
  });
  it('remote-settings.json.synced-at（2.1.300 で現れた、組織の設定を取りに行った時刻）はアカウントごとに持つ項目', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'remote-settings.json.synced-at'), '1792041336763');
    expect(claudeDirDrifts(dir)).toEqual([]);
    expect(isClaudeDirDrift('entry=remote-settings.json.synced-at')).toBe(false);
  });
  it('2.1.308 で現れた組織の設定の署名と state（コネクタごとの MCP の判定）はアカウントごとに持つ項目', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    const names = ['policy-limits.json.signature.json', 'policy-limits.json.signature-iat.json', 'remote-settings.json.signature.json', 'remote-settings.json.signature-iat.json'];
    for (const n of names) fs.writeFileSync(path.join(dir, n), '{}');
    expect(claudeDirDrifts(dir)).toEqual([]);
    for (const n of [...names, 'state']) expect(isClaudeDirDrift(`entry=${n}`)).toBe(false);
  });
  it('アカウントごとに持つ項目の錠（2.1.310 で現れた <名前>.lock の空のディレクトリ）もアカウントごとに持つ項目', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(path.join(dir, 'remote-settings.json.signature-iat.json.lock'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'policy-limits.json.signature-iat.json.lock'));
    // 知らない項目の錠は、知らない項目と同じくずれ。
    fs.mkdirSync(path.join(dir, 'brand-new.json.lock'));
    expect(claudeDirDrifts(dir)).toEqual([entry('brand-new.json.lock')]);
    expect(isClaudeDirDrift('entry=remote-settings.json.signature-iat.json.lock')).toBe(false);
    expect(isClaudeDirDrift('entry=.lock')).toBe(true);
  });
  it('teams と mcp-needs-auth-cache.json（2.1.319 で現れた）はアカウントごとに持つ項目として知っている', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dir, 'teams'));
    fs.writeFileSync(path.join(dir, 'mcp-needs-auth-cache.json'), '{}');
    expect(claudeDirDrifts(dir)).toEqual([]);
    expect(isClaudeDirDrift('entry=teams')).toBe(false);
    expect(isClaudeDirDrift('entry=mcp-needs-auth-cache.json')).toBe(false);
  });
  it('remote-settings-consent.json・gh-pr-status-cache.json・feedback・uploads（2.1.337 で現れた）はアカウントごとに持つ項目として知っている', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(dir);
    for (const n of ['feedback', 'uploads']) fs.mkdirSync(path.join(dir, n));
    for (const n of ['remote-settings-consent.json', 'gh-pr-status-cache.json']) fs.writeFileSync(path.join(dir, n), '{}');
    expect(claudeDirDrifts(dir)).toEqual([]);
    for (const n of ['remote-settings-consent.json', 'gh-pr-status-cache.json', 'feedback', 'uploads']) expect(isClaudeDirDrift(`entry=${n}`), n).toBe(false);
    expect(isClaudeDirDrift('entry=rn1.txt')).toBe(true);
  });
  it('認証の退避と錠、rm-guard、debug、cc-plugin-buddy（2.1.358 で現れた）はアカウントごとに持つ項目として知っている', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(dir);
    const names = ['.credentials.json.sealed', '.oauth_refresh.lock', '.oauth_refresh.lock.owner', 'cc-plugin-buddy', 'debug', 'rm-guard'];
    for (const n of names) fs.mkdirSync(path.join(dir, n));
    expect(claudeDirDrifts(dir)).toEqual([]);
    for (const n of names) expect(isClaudeDirDrift(`entry=${n}`), n).toBe(false);
  });
  it('共有の項目やアカウントごとの項目を手で退避したコピー（<名前>.bak…）は見ない', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(dir);
    for (const n of ['history.jsonl.bak-20261024', 'settings.json.bak', '.claude.json.bak.1']) fs.writeFileSync(path.join(dir, n), '');
    // 知らない項目のコピーと、.bak だけの名前はずれのまま。
    fs.writeFileSync(path.join(dir, 'brand-new.json.bak-1'), '');
    fs.writeFileSync(path.join(dir, '.bak'), '');
    expect(claudeDirDrifts(dir)).toEqual([entry('.bak'), entry('brand-new.json.bak-1')]);
    expect(isClaudeDirDrift('entry=history.jsonl.bak-20261024')).toBe(false);
    expect(isClaudeDirDrift('entry=history.jsonl.backup')).toBe(true);
  });
  it('Claude Code が書き換えの途中に作る一時ファイル（<名前>.tmp.<pid>.<hex>）は見ない', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.claude.json.tmp.12345.abcdef0123'), '');
    fs.writeFileSync(path.join(dir, 'brand-new.json.tmp.1.ab'), '');
    expect(claudeDirDrifts(dir)).toEqual([entry('brand-new.json.tmp.1.ab')]);
    expect(isClaudeDirDrift('entry=.claude.json.tmp.12345.abcdef0123')).toBe(false);
    expect(isClaudeDirDrift('entry=.claude.json.tmp.x')).toBe(true);
  });
  it('読めないディレクトリは空', () => {
    expect(claudeDirDrifts(path.join(tmp, 'none'))).toEqual([]);
  });
});

describe('ClaudeDirWatch', () => {
  it('同じ名前はサーバの寿命で 1 度だけ知らせる', () => {
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(path.join(dir, 'brand-new'), { recursive: true });
    const seen: Drift[] = [];
    const w = new ClaudeDirWatch({ dirs: () => [dir], sink: { note: (d) => seen.push(d) } });
    w.check();
    w.check();
    expect(seen).toEqual([entry('brand-new')]);
  });
  it('reset() の後は、見た名前を忘れてもう一度知らせる', () => {
    // ずれの記録がローカルの版の変化で空になったとき、まだある項目を数え直すために使う。
    const dir = path.join(tmp, 'second');
    fs.mkdirSync(path.join(dir, 'brand-new'), { recursive: true });
    const seen: Drift[] = [];
    const w = new ClaudeDirWatch({ dirs: () => [dir], sink: { note: (d) => seen.push(d) } });
    w.check();
    w.reset();
    w.check();
    w.check();
    expect(seen).toEqual([entry('brand-new'), entry('brand-new')]);
  });
});
