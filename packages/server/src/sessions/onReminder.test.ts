import { describe, expect, it } from 'vitest';
import { openDb } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { applyRemoteChange } from '../sync/apply.ts';
import { confirmSessionState, getSessionState, proposeSessionState, setSessionState, settleCandidate } from './states.ts';

function seed() {
  const db = openDb(':memory:');
  upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: '/w', home_device: 'd' }, 'd');
  return db;
}
type Db = ReturnType<typeof seed>;
const col = (db: Db) => (db.prepare('select on_reminder o, candidate_on_reminder c from session_states where session_id = ?').get('s1') as { o: string | null; c: string | null });
const paused = { status: 'paused', note: '待つ', returnOn: '2026-12-05', returnTime: '09:00', setBy: 'user' } as const;

describe('on_reminder（Paused のリマインダーの動き）', () => {
  it('Paused で省けば resume。notify を渡せばそのまま。日付か時刻が揃わなければ notify', () => {
    const db = seed();
    expect(setSessionState(db, 'd', 's1', { ...paused, now: 1 }).onReminder).toBe('resume');
    expect(setSessionState(db, 'd', 's1', { ...paused, onReminder: 'notify', now: 2 }).onReminder).toBe('notify');
    expect(setSessionState(db, 'd', 's1', { ...paused, returnTime: null, now: 3 }).onReminder).toBe('notify');
    expect(setSessionState(db, 'd', 's1', { status: 'paused', setBy: 'user', now: 4 }).onReminder).toBe('notify');
  });
  it('Paused でなければ列を空にし、DTO にも項目を載せない', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { ...paused, now: 1 });
    const done = setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 2 });
    expect(col(db).o).toBeNull();
    expect(Object.keys(done)).not.toContain('onReminder');
    expect(Object.keys(setSessionState(db, 'd', 's1', { status: null, setBy: 'user', now: 3 }))).not.toContain('onReminder');
  });
  it('列が空（版 82 より前の行、古い PC の行）の Paused は notify として読む', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { ...paused, now: 1 });
    db.prepare('update session_states set on_reminder = null where session_id = ?').run('s1');
    expect(getSessionState(db, 's1')?.onReminder).toBe('notify');
  });
  it('提案は resume を既定にして列に持ち、確定と精算で状態へ写る。確定で上書きもできる', () => {
    const db = seed();
    const r = proposeSessionState(db, 'd', 's1', { status: 'paused', note: '待つ', returnOn: '2026-12-05', returnTime: '09:00', source: 'in_session', now: 10 });
    expect(r.state.candidate?.onReminder).toBe('resume');
    expect(col(db).c).toBe('resume');
    expect(confirmSessionState(db, 'd', 's1', { now: 20 }).state.onReminder).toBe('resume');
    const db2 = seed();
    proposeSessionState(db2, 'd', 's1', { status: 'paused', note: '待つ', returnOn: '2999-01-01', returnTime: '09:00', source: 'in_session', now: 10 });
    expect(confirmSessionState(db2, 'd', 's1', { onReminder: 'notify', now: 20 }).state.onReminder).toBe('notify');
    const db3 = seed();
    proposeSessionState(db3, 'd', 's1', { status: 'paused', note: '待つ', returnOn: '2999-01-01', returnTime: '09:00', source: 'in_session', now: 10 });
    expect(settleCandidate(db3, 'd', 's1', 30)).toBe('paused');
    expect(getSessionState(db3, 's1')?.onReminder).toBe('resume');
  });
});

describe('on_reminder の同期', () => {
  const send = (from: Db, to: Db) => {
    const sent = from.prepare("select payload, updated_at from changes where table_name = 'session_states' order by seq desc").get() as { payload: string; updated_at: number };
    const payload = JSON.parse(sent.payload) as Record<string, unknown>;
    return { payload, apply: (p: Record<string, unknown> = payload) => applyRemoteChange(to, { seq: 1, tableName: 'session_states', rowId: 's1', op: 'upsert', deviceId: 'a', updatedAt: sent.updated_at, payload: p }, { ownDeviceId: 'b', skipOwn: true }) };
  };
  it('荷に載って、受け取った側の列と DTO に入る', () => {
    const a = seed();
    const b = seed();
    setSessionState(a, 'a', 's1', { ...paused, now: Date.now() });
    const s = send(a, b);
    expect(s.payload.on_reminder).toBe('resume');
    expect(s.apply()).toBe('applied');
    expect(getSessionState(b, 's1')?.onReminder).toBe('resume');
  });
  it('列の無い古い PC の荷でも壊れず、前の自動再開を残さない（notify として読む）', () => {
    const b = seed();
    setSessionState(b, 'b', 's1', { ...paused, now: 1 });
    expect(getSessionState(b, 's1')?.onReminder).toBe('resume');
    const a = seed();
    setSessionState(a, 'a', 's1', { ...paused, returnOn: '2026-12-09', now: Date.now() });
    const s = send(a, b);
    const old = { ...s.payload };
    delete old.on_reminder;
    delete old.candidate_on_reminder;
    expect(s.apply(old)).toBe('applied');
    const got = getSessionState(b, 's1');
    expect(got).toMatchObject({ status: 'paused', returnOn: '2026-12-09' });
    expect(got?.onReminder).toBe('notify');
  });
});
