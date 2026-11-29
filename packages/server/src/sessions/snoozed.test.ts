import { describe, expect, it } from 'vitest';
import { openDb } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { getSession } from '../db/queries.ts';
import { addUnread, readUnread } from '../live/unread.ts';
import { applyRemoteChange } from '../sync/apply.ts';
import { isSessionSilenced, isSessionSnoozed, setSessionMuted, setSessionPinned, setSessionSnoozed, setSessionState } from './states.ts';

function seed() {
  const db = openDb(':memory:');
  upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: '/w', home_device: 'd' }, 'd');
  return db;
}
type Db = ReturnType<typeof seed>;
const snoozed = (db: Db) => (db.prepare('select snoozed_at from session_states where session_id = ?').get('s1') as { snoozed_at: number | null } | undefined)?.snoozed_at;
const lastSeq = (db: Db) => (db.prepare("select max(seq) s from changes where table_name = 'session_states'").get() as { s: number | null }).s;
const sendTo = (from: Db, to: Db, toDevice: string, fromDevice: string) => {
  const sent = from.prepare("select payload, updated_at from changes where table_name = 'session_states' order by seq desc").get() as { payload: string; updated_at: number };
  return applyRemoteChange(to, { seq: 1, tableName: 'session_states', rowId: 's1', op: 'upsert', deviceId: fromDevice, updatedAt: sent.updated_at, payload: JSON.parse(sent.payload) }, { ownDeviceId: toDevice, skipOwn: true });
};

describe('完了までスヌーズ（setSessionSnoozed）', () => {
  it('スヌーズすると時刻を書き、解除すると null にする。ほかの事実の列には触らない', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 50 });
    setSessionPinned(db, 'd', 's1', true, 60);
    setSessionMuted(db, 'd', 's1', true, 70);
    setSessionSnoozed(db, 'd', 's1', true, 100);
    expect(snoozed(db)).toBe(100);
    expect(isSessionSnoozed(db, 's1')).toBe(true);
    setSessionSnoozed(db, 'd', 's1', false, 200);
    expect(snoozed(db)).toBeNull();
    expect(isSessionSnoozed(db, 's1')).toBe(false);
    expect(db.prepare('select status, pinned_at, muted_at from session_states where session_id = ?').get('s1')).toEqual({ status: 'done', pinned_at: 60, muted_at: 70 });
  });
  it('同じ向きに押し直しても書かない', () => {
    const db = seed();
    setSessionSnoozed(db, 'd', 's1', true, 100);
    const seq = lastSeq(db);
    setSessionSnoozed(db, 'd', 's1', true, 200);
    expect(snoozed(db)).toBe(100);
    expect(lastSeq(db)).toBe(seq);
  });
  it('スヌーズしたら、残っていた未読を消す。スヌーズ中は積めない', () => {
    const db = seed();
    addUnread(db, 's1', 'まえの知らせ', 10);
    setSessionSnoozed(db, 'd', 's1', true, 100);
    expect(readUnread(db, 's1')).toBeNull();
    expect(addUnread(db, 's1', '終わり', 200)).toBe(0);
    expect(isSessionSilenced(db, 's1')).toBe(true);
    setSessionSnoozed(db, 'd', 's1', false, 300);
    expect(isSessionSilenced(db, 's1')).toBe(false);
    expect(addUnread(db, 's1', '終わり', 400)).toBe(1);
  });
  it('DTO の snoozedAt に載る', () => {
    const db = seed();
    expect(getSession(db, [], 's1')?.snoozedAt).toBeNull();
    setSessionSnoozed(db, 'd', 's1', true, 100);
    expect(getSession(db, [], 's1')?.snoozedAt).toBe(100);
  });
  it('同期の変更に載り、他の PC で snoozedAt に載る。消した印も伝わる（受け入れ 5）', () => {
    const a = seed();
    const b = seed();
    setSessionSnoozed(a, 'a', 's1', true, Date.now() + 1000);
    expect(sendTo(a, b, 'b', 'a')).toBe('applied');
    expect(snoozed(b)).toBe(snoozed(a));
    expect(getSession(b, [], 's1')?.snoozedAt).toBe(snoozed(a));
    // 動かしている PC（b）が戻る判定で消す。消した印が a に届く。
    setSessionSnoozed(b, 'b', 's1', false, Date.now() + 2000);
    expect(sendTo(b, a, 'a', 'b')).toBe('applied');
    expect(snoozed(a)).toBeNull();
  });
  it('スヌーズとピンを別の PC で同時に変えても、両方残る（事実ごとに合わせる）', () => {
    const a = seed();
    const b = seed();
    setSessionPinned(a, 'a', 's1', true, 1_000);
    const pa = a.prepare("select payload, updated_at from changes where table_name = 'session_states' order by seq desc").get() as { payload: string; updated_at: number };
    setSessionSnoozed(b, 'b', 's1', true, 900);
    applyRemoteChange(b, { seq: 1, tableName: 'session_states', rowId: 's1', op: 'upsert', deviceId: 'a', updatedAt: pa.updated_at, payload: JSON.parse(pa.payload) }, { ownDeviceId: 'b', skipOwn: true });
    expect(snoozed(b)).toBe(900);
    expect((b.prepare('select pinned_at from session_states where session_id = ?').get('s1') as { pinned_at: number }).pinned_at).toBe(1_000);
  });
});
