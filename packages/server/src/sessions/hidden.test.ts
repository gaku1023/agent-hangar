import { describe, expect, it } from 'vitest';
import { openDb } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { getSession } from '../db/queries.ts';
import { addUnread, readUnread } from '../live/unread.ts';
import { applyRemoteChange } from '../sync/apply.ts';
import { confirmSessionState, markAutoDone, proposeSessionState, setSessionHidden, setSessionMuted, setSessionPinned, setSessionState } from './states.ts';

function seed() {
  const db = openDb(':memory:');
  upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: '/w', home_device: 'd' }, 'd');
  return db;
}
type Db = ReturnType<typeof seed>;
const col = (db: Db, c: string) => (db.prepare(`select ${c} v from session_states where session_id = 's1'`).get() as { v: number | null } | undefined)?.v;
const hidden = (db: Db) => col(db, 'hidden_at');
const sendTo = (from: Db, to: Db, toDevice: string, fromDevice: string) => {
  const sent = from.prepare("select payload, updated_at from changes where table_name = 'session_states' order by seq desc").get() as { payload: string; updated_at: number };
  return applyRemoteChange(to, { seq: 1, tableName: 'session_states', rowId: 's1', op: 'upsert', deviceId: fromDevice, updatedAt: sent.updated_at, payload: JSON.parse(sent.payload) }, { ownDeviceId: toDevice, skipOwn: true });
};

describe('サイドバーの非表示（setSessionHidden）', () => {
  it('非表示にすると時刻を書き、解除すると null にする。ほかの事実の列には触らない', () => {
    const db = seed();
    setSessionMuted(db, 'd', 's1', true, 70);
    setSessionHidden(db, 'd', 's1', true, 100);
    expect(hidden(db)).toBe(100);
    expect(col(db, 'hidden_changed_at')).toBeGreaterThanOrEqual(100);
    setSessionHidden(db, 'd', 's1', false, 200);
    expect(hidden(db)).toBeNull();
    expect(col(db, 'muted_at')).toBe(70);
  });
  it('同じ向きに押し直しても書かない', () => {
    const db = seed();
    setSessionHidden(db, 'd', 's1', true, 100);
    setSessionHidden(db, 'd', 's1', true, 200);
    expect(hidden(db)).toBe(100);
  });
  it('通知と未読には影響しない', () => {
    const db = seed();
    addUnread(db, 's1', 'まえの知らせ', 10);
    setSessionHidden(db, 'd', 's1', true, 100);
    expect(readUnread(db, 's1')).not.toBeNull();
    expect(addUnread(db, 's1', '終わり', 200)).toBeGreaterThan(0);
  });
  it('DTO の hiddenAt に載る', () => {
    const db = seed();
    expect(getSession(db, [], 's1')?.hiddenAt).toBeNull();
    setSessionHidden(db, 'd', 's1', true, 100);
    expect(getSession(db, [], 's1')?.hiddenAt).toBe(100);
  });
});

describe('ピン留めとの排他（後の操作が勝つ）', () => {
  it('非表示にするとピン留めが外れ、ピン留めすると非表示が外れる', () => {
    const db = seed();
    setSessionPinned(db, 'd', 's1', true, 100);
    setSessionHidden(db, 'd', 's1', true, 200);
    expect(col(db, 'pinned_at')).toBeNull();
    expect(hidden(db)).toBe(200);
    setSessionPinned(db, 'd', 's1', true, 300);
    expect(hidden(db)).toBeNull();
    expect(col(db, 'pinned_at')).toBe(300);
  });
  it('非表示を解除してもピン留めは変わらない', () => {
    const db = seed();
    setSessionHidden(db, 'd', 's1', true, 100);
    setSessionHidden(db, 'd', 's1', false, 200);
    expect(col(db, 'pinned_at')).toBeNull();
  });
});

describe('ステータスを付けると非表示が外れる', () => {
  it.each(['done', 'paused', 'archived'] as const)('人の操作で %s を付けたとき', (status) => {
    const db = seed();
    setSessionHidden(db, 'd', 's1', true, 100);
    setSessionState(db, 'd', 's1', { status, setBy: 'user', now: 300 });
    expect(hidden(db)).toBeNull();
  });
  it('提案の確定でも外れる', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { status: 'done', note: '終わり', returnOn: null, source: 'in_session', now: 150 });
    setSessionHidden(db, 'd', 's1', true, 200);
    expect(hidden(db)).toBe(200);
    confirmSessionState(db, 'd', 's1', { now: 300 });
    expect(hidden(db)).toBeNull();
  });
  it('自動 Done でも外れる', () => {
    const db = seed();
    setSessionHidden(db, 'd', 's1', true, 100);
    expect(markAutoDone(db, 'd', 's1', 300)).toBe(true);
    expect(hidden(db)).toBeNull();
  });
  it('Active に戻す操作では外さない', () => {
    const db = seed();
    setSessionHidden(db, 'd', 's1', true, 100);
    setSessionState(db, 'd', 's1', { status: null, setBy: 'user', now: 300 });
    expect(hidden(db)).toBe(100);
  });
  it('非表示でなければ、非表示の事実の時刻を書かない', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 300 });
    expect(col(db, 'hidden_changed_at')).toBeNull();
  });
});

describe('同期', () => {
  it('他の PC で hiddenAt に載り、解除も伝わる', () => {
    const a = seed();
    const b = seed();
    setSessionHidden(a, 'a', 's1', true, Date.now() + 1000);
    expect(sendTo(a, b, 'b', 'a')).toBe('applied');
    expect(hidden(b)).toBe(hidden(a));
    expect(getSession(b, [], 's1')?.hiddenAt).toBe(hidden(a));
    setSessionHidden(b, 'b', 's1', false, Date.now() + 2000);
    expect(sendTo(b, a, 'a', 'b')).toBe('applied');
    expect(hidden(a)).toBeNull();
  });
  it('非表示とピン留めを別の PC で同時に変えたら、事実ごとに新しい方が残る', () => {
    const a = seed();
    const b = seed();
    setSessionPinned(a, 'a', 's1', true, 1_000);
    const pa = a.prepare("select payload, updated_at from changes where table_name = 'session_states' order by seq desc").get() as { payload: string; updated_at: number };
    setSessionHidden(b, 'b', 's1', true, 900);
    applyRemoteChange(b, { seq: 1, tableName: 'session_states', rowId: 's1', op: 'upsert', deviceId: 'a', updatedAt: pa.updated_at, payload: JSON.parse(pa.payload) }, { ownDeviceId: 'b', skipOwn: true });
    expect(hidden(b)).toBe(900);
    expect(col(b, 'pinned_at')).toBe(1_000);
  });
  it('古い版の PC の行（hidden の列を運ばない）で、手元の非表示が消えない', () => {
    const b = seed();
    setSessionHidden(b, 'b', 's1', true, 1_000);
    const at = Date.now() + 60_000;
    applyRemoteChange(b, { seq: 1, tableName: 'session_states', rowId: 's1', op: 'upsert', deviceId: 'old', updatedAt: at, payload: { session_id: 's1', status: null, pinned_at: null, deleted_at: null, origin_device: 'old' } }, { ownDeviceId: 'b', skipOwn: true });
    expect(hidden(b)).toBe(1_000);
  });
});
