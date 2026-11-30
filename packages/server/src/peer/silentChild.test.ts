import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LiveSessionDto } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { ensureSession } from '../indexer/write.ts';
import { setSessionMuted } from '../sessions/states.ts';
import { recordSpawn } from '../sessions/spawns.ts';
import { SilentChildWatch } from './silentChild.ts';

const ME = 'pc-a';
let db: Db;
let live: LiveSessionDto[];
let sent: { parent: string; child: string; text: string }[];
let parent: string;
let child: string;
let w: SilentChildWatch;

const entry = (sessionId: string, status: LiveSessionDto['status'], over: Partial<LiveSessionDto> = {}): LiveSessionDto => ({ sessionId, status, name: null, nameSource: null, cwd: '/w', pid: 1, ...over });
const waiting = (kind: 'permission' | 'question' | 'other', over: Partial<LiveSessionDto> = {}): LiveSessionDto => entry('uc', 'waiting', { waitingFor: kind, ...(kind === 'permission' ? { permission: { tool: 'Bash', input: 'ls', description: null } } : {}), ...over });
const make = (title = '補助'): SilentChildWatch => new SilentChildWatch({ db, deviceId: ME, live: () => live, title: () => title, notify: (p, c, text) => { sent.push({ parent: p, child: c, text }); } });

beforeEach(() => {
  db = openDb(':memory:');
  parent = ensureSession(db, 'up', '/w', ME);
  child = ensureSession(db, 'uc', '/w', ME);
  recordSpawn(db, ME, child, parent, 1);
  setSessionMuted(db, ME, child, true);
  live = [entry('up', 'running'), entry('uc', 'running')];
  sent = [];
  w = make();
  w.check();
});
afterEach(() => { db.close(); });

const setChild = (e: LiveSessionDto): void => { live = [live[0]!, e]; w.check(); };

describe('ミュートの子が止まったときの、親への知らせ', () => {
  it('許可の待ちに入ると、親に 1 回渡す。文に題と ID と種類が入る', () => {
    setChild(waiting('permission'));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ parent, child });
    expect(sent[0]!.text).toContain('補助');
    expect(sent[0]!.text).toContain(child);
    expect(sent[0]!.text).toContain('許可');
  });

  it('質問の待ちでも渡し、種類は質問になる', () => {
    setChild(waiting('question'));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('質問');
  });

  it('同じ確認では繰り返さない。待ちを抜けて次に止まったら、また渡す', () => {
    setChild(waiting('permission'));
    setChild(waiting('permission', { statusAt: 5 }));
    expect(sent).toHaveLength(1);
    setChild(entry('uc', 'running'));
    setChild(waiting('permission'));
    expect(sent).toHaveLength(2);
  });

  it('許可から質問へ替われば、別の確認として渡す', () => {
    setChild(waiting('permission'));
    setChild(waiting('question'));
    expect(sent).toHaveLength(2);
  });

  it('ミュートでない子では渡さない', () => {
    setSessionMuted(db, ME, child, false);
    setChild(waiting('permission'));
    expect(sent).toEqual([]);
  });

  it('親が実行中でなければ渡さない', () => {
    live = [entry('uc', 'running')];
    w.check();
    setChild(waiting('permission'));
    expect(sent).toEqual([]);
  });

  it('結び付きが切れた会話は対象にしない', () => {
    db.prepare('update session_spawns set deleted_at = 9 where session_id = ?').run(child);
    setChild(waiting('permission'));
    expect(sent).toEqual([]);
  });

  it('許可でも質問でもない待ちや idle では渡さない', () => {
    setChild(waiting('other'));
    setChild(entry('uc', 'idle'));
    expect(sent).toEqual([]);
  });

  it('最初の観測で既に待っている確認は、覚えるだけで渡さない（再起動で繰り返さない）', () => {
    live = [entry('up', 'running'), waiting('permission')];
    const w2 = make('x');
    w2.check();
    w2.check();
    expect(sent).toEqual([]);
  });
});
