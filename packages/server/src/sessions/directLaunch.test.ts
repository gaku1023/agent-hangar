import { beforeEach, describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import type { IndexBatch } from '../agent/types.ts';
import { ensureIndexedSession, ensureSession, writeBatch } from '../indexer/write.ts';
import { claudeTempWorkDirOwner, isUnderTemp, silenceDirectLaunch } from './directLaunch.ts';
import { getSpawn } from './spawns.ts';
import { isSessionMuted, setSessionMuted } from './states.ts';

const PARENT = '11111111-2222-3333-4444-555555555555';
const CHILD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const MAC = ['/private/tmp', '/tmp', '/private/var/folders/ab/cd/t', '/var/folders/ab/cd/t'];
const WIN = ['c:/users/me/appdata/local/temp'];

describe('パスの判定（純粋な関数）', () => {
  it('macOS の Claude Code の一時の作業フォルダから、親の会話 ID を取る', () => {
    const cwd = `/private/tmp/claude-501/-Users-me-workspace-app/${PARENT}/scratchpad/hook-test-3`;
    expect(claudeTempWorkDirOwner(cwd, MAC)).toBe(PARENT);
    expect(claudeTempWorkDirOwner(cwd.replace('/private/tmp', '/tmp'), MAC)).toBe(PARENT);
    expect(isUnderTemp(cwd, MAC)).toBe(true);
  });
  it('Linux の形と、macOS の /var/folders の下の形', () => {
    expect(claudeTempWorkDirOwner(`/tmp/claude-1000/-home-me-app/${PARENT}/scratchpad`, ['/tmp'])).toBe(PARENT);
    expect(claudeTempWorkDirOwner(`/private/var/folders/ab/cd/t/claude-501/-Users-me-app/${PARENT}`, MAC)).toBe(PARENT);
  });
  it('Windows の形（区切りは \\、大文字小文字は同じ）', () => {
    const cwd = `C:\\Users\\Me\\AppData\\Local\\Temp\\claude\\C--Users-me-app\\${PARENT}\\scratchpad`;
    expect(claudeTempWorkDirOwner(cwd, WIN)).toBe(PARENT);
    expect(isUnderTemp('C:\\Users\\Me\\AppData\\Local\\Temp\\foo', WIN)).toBe(true);
  });
  it('一時フォルダの下でも、Claude Code の形でなければ親は無い（一時フォルダの下ではある）', () => {
    expect(claudeTempWorkDirOwner('/tmp/foo/bar', MAC)).toBeNull();
    expect(isUnderTemp('/tmp/foo/bar', MAC)).toBe(true);
    expect(claudeTempWorkDirOwner('/tmp/claude-501/-Users-me-app/not-a-uuid/x', MAC)).toBeNull();
  });
  it('一時フォルダの外は当たらない。クイックセッション、普通のプロジェクト、一時フォルダそのもの、名前が前方一致するだけの別の場所', () => {
    expect(isUnderTemp('/Users/me/.agent-hangar/quick-sessions/q1', MAC)).toBe(false);
    expect(isUnderTemp('C:\\Users\\me\\.agent-hangar\\quick-sessions\\q1', WIN)).toBe(false);
    expect(isUnderTemp('/Users/me/workspace/app', MAC)).toBe(false);
    expect(isUnderTemp('/tmp', MAC)).toBe(false);
    expect(isUnderTemp('/tmpfoo/x', MAC)).toBe(false);
    expect(isUnderTemp('', MAC)).toBe(false);
  });
});

describe('silenceDirectLaunch', () => {
  let db: Db;
  const D = 'dev-1';
  beforeEach(() => {
    db = openDb(':memory:');
    upsertShared(db, 'projects', { id: 'p1', name: 'app', status: 'active', is_scratch: 0 }, D);
    upsertShared(db, 'sessions', { id: 'parent', provider: 'claude-code', provider_session_id: PARENT, cwd: '/Users/me/workspace/app', home_device: D, project_id: 'p1' }, D);
  });
  const childCwd = `/private/tmp/claude-501/-Users-me-workspace-app/${PARENT}/scratchpad/t1`;
  const sess = (id: string) => db.prepare('select project_id from sessions where id = ?').get(id) as { project_id: string | null };

  it('親が分かれば、ミュートにして親の結び付きを書き、プロジェクトを親にそろえる', () => {
    const id = ensureSession(db, CHILD, childCwd, D);
    expect(silenceDirectLaunch(db, D, id, childCwd, { tempRoots: MAC })).toBe(true);
    expect(isSessionMuted(db, id)).toBe(true);
    expect(getSpawn(db, D, id)?.parentId).toBe('parent');
    expect(sess(id).project_id).toBe('p1');
    expect(db.prepare('select project_id from session_states where session_id = ?').get(id)).toEqual({ project_id: 'p1' });
  });
  it('親が hangar の知らない会話なら、ミュートだけ', () => {
    const cwd = `/tmp/claude-501/-Users-me-x/99999999-2222-3333-4444-555555555555/scratchpad`;
    const id = ensureSession(db, CHILD, cwd, D);
    expect(silenceDirectLaunch(db, D, id, cwd, { tempRoots: MAC })).toBe(true);
    expect(isSessionMuted(db, id)).toBe(true);
    expect(getSpawn(db, D, id)).toBeNull();
    expect(sess(id).project_id).toBeNull();
  });
  it('一時フォルダの外の会話には当てない', () => {
    const id = ensureSession(db, CHILD, '/Users/me/.agent-hangar/quick-sessions/q', D);
    expect(silenceDirectLaunch(db, D, id, '/Users/me/.agent-hangar/quick-sessions/q', { tempRoots: MAC })).toBe(false);
    expect(isSessionMuted(db, id)).toBe(false);
  });
});

describe('索引が初めて会話を見つけたとき（ensureIndexedSession、writeBatch）', () => {
  let db: Db;
  const D = 'dev-1';
  // 本物の一時フォルダの下に置く（Windows では /tmp が一時フォルダの根にならない）。
  const tmpCwd = path.join(tmpdir(), 'claude-501', '-Users-me-app', PARENT, 'scratchpad', 't');
  beforeEach(() => { db = openDb(':memory:'); });
  const b = (cwd: string): IndexBatch => ({
    agent: 'claude-code', providerSessionId: CHILD, agentId: null, reset: true,
    records: [{ events: [{ kind: 'user', seq: 0, ts: 1000, text: 'hi' }], facts: { isUserTurn: true, ts: 1000, cwd }, locator: { kind: 'stored' } }],
  });

  it('一時フォルダの会話は、最初の索引でミュートになる', () => {
    const r = writeBatch(db, b(tmpCwd), { deviceId: D });
    expect(isSessionMuted(db, r.sessionId)).toBe(true);
  });
  it('利用者がミュートを解いたら、次の索引で戻さない', () => {
    const r = writeBatch(db, b(tmpCwd), { deviceId: D });
    setSessionMuted(db, D, r.sessionId, false);
    writeBatch(db, { ...b(tmpCwd), reset: false }, { deviceId: D });
    expect(isSessionMuted(db, r.sessionId)).toBe(false);
  });
  it('hangar が起動した会話（行が先にある）には当てない', () => {
    const id = ensureSession(db, CHILD, tmpCwd, D);
    expect(ensureIndexedSession(db, CHILD, tmpCwd, D)).toBe(id);
    writeBatch(db, b(tmpCwd), { deviceId: D });
    expect(isSessionMuted(db, id)).toBe(false);
  });
  it('普通の作業フォルダの会話はミュートにならない', () => {
    const r = writeBatch(db, b('/Users/me/workspace/app'), { deviceId: D });
    expect(isSessionMuted(db, r.sessionId)).toBe(false);
  });
});
