import { describe, expect, it, vi } from 'vitest';
import type { NoticeEvent } from '../events/publisher.ts';
import { openDb } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { getSessionState, setSessionState } from './states.ts';
import { ReminderWake, REMINDER_WAKE_TICK_MS } from './reminderWake.ts';

const SELF = 'me';
const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();
const T_BEFORE = at(2026, 12, 5, 8, 59);
const T_AFTER = at(2026, 12, 5, 9, 1);

function seed(o: { runDevice?: string | null; home?: string } = {}) {
  const db = openDb(':memory:');
  db.pragma('foreign_keys = OFF');
  upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: '/w', home_device: o.home ?? SELF }, SELF);
  if (o.runDevice) upsertShared(db, 'runs', { id: 'r1', session_id: 's1', device_id: o.runDevice, kind: 'start', tmux_name: 't', launch_params: '{}', started_at: 1000, heartbeat_at: 1000 }, o.runDevice);
  return db;
}
type Db = ReturnType<typeof seed>;
const pause = (db: Db, extra: { onReminder?: 'resume' | 'notify'; returnOn?: string; returnTime?: string | null } = {}) =>
  setSessionState(db, SELF, 's1', { status: 'paused', note: '待つ', returnOn: extra.returnOn ?? '2026-12-05', returnTime: extra.returnTime === null ? undefined : extra.returnTime ?? '09:00', onReminder: extra.onReminder, setBy: 'user', now: 5 });

function make(db: Db, over: { deliver?: (id: string, text: string) => Promise<{ sessionId: string } | 'busy'>; now?: number } = {}) {
  const events: NoticeEvent[] = [];
  const deliver = vi.fn(over.deliver ?? (async (id: string) => ({ sessionId: id })));
  let now = over.now ?? T_AFTER;
  const w = new ReminderWake({ db, deviceId: SELF, language: () => 'ja', now: () => now, deliver, broadcast: (e) => events.push(e) });
  return { w, deliver, events, setNow: (n: number) => { now = n; } };
}

describe('ReminderWake', () => {
  it('時刻の前は何もしない。過ぎたら再開して Active にし、結果を配る', async () => {
    const db = seed();
    pause(db);
    const m = make(db, { now: T_BEFORE });
    await m.w.tick();
    expect(m.deliver).not.toHaveBeenCalled();
    m.setNow(T_AFTER);
    await m.w.tick();
    expect(m.deliver).toHaveBeenCalledTimes(1);
    expect(m.deliver.mock.calls[0]![1]).toContain('[リマインダー]');
    expect(m.deliver.mock.calls[0]![1]).toContain('待つ');
    expect(getSessionState(db, 's1')?.status).toBeNull();
    expect(m.events).toEqual([{ type: 'reminder.resumed', sessionId: 's1', ok: true }]);
  });
  it('notify は時刻が過ぎても動かさない', async () => {
    const db = seed();
    pause(db, { onReminder: 'notify' });
    const m = make(db);
    await m.w.tick();
    expect(m.deliver).not.toHaveBeenCalled();
    expect(getSessionState(db, 's1')?.status).toBe('paused');
  });
  it('時刻の無い Paused は動かさない', async () => {
    const db = seed();
    pause(db, { returnTime: null });
    const m = make(db);
    await m.w.tick();
    expect(m.deliver).not.toHaveBeenCalled();
  });
  it('busy は Paused のまま残し、次の見回りでやり直す', async () => {
    const db = seed();
    pause(db);
    let busy = true;
    const m = make(db, { deliver: async (id) => (busy ? 'busy' : { sessionId: id }) });
    await m.w.tick();
    expect(getSessionState(db, 's1')?.status).toBe('paused');
    expect(m.events).toEqual([]);
    busy = false;
    await m.w.tick();
    expect(m.deliver).toHaveBeenCalledTimes(2);
    expect(getSessionState(db, 's1')?.status).toBeNull();
  });
  it('失敗は Paused のまま残し、同じ時点では繰り返さない。付け直したらまた試す', async () => {
    const db = seed();
    pause(db);
    const m = make(db, { deliver: async () => { throw new Error('起動できません'); } });
    await m.w.tick();
    expect(m.events).toEqual([{ type: 'reminder.resumed', sessionId: 's1', ok: false, error: '起動できません' }]);
    expect(getSessionState(db, 's1')?.status).toBe('paused');
    await m.w.tick();
    await m.w.tick();
    expect(m.deliver).toHaveBeenCalledTimes(1);
    setSessionState(db, SELF, 's1', { status: 'paused', note: '待つ', returnOn: '2026-12-05', returnTime: '09:00', setBy: 'user', now: 9 });
    await m.w.tick();
    expect(m.deliver).toHaveBeenCalledTimes(2);
  });
  it('スリープ明けなど、時刻を大きく過ぎていても再開する（期限なし）', async () => {
    const db = seed();
    pause(db);
    const m = make(db, { now: at(2026, 12, 20, 12, 0) });
    await m.w.tick();
    expect(m.deliver).toHaveBeenCalledTimes(1);
  });
  it('最後に動いた PC が別なら手を出さない。最後に動いたのがこの PC なら動かす', async () => {
    const other = seed({ runDevice: 'other' });
    pause(other);
    const a = make(other);
    await a.w.tick();
    expect(a.deliver).not.toHaveBeenCalled();
    const mine = seed({ runDevice: SELF, home: 'other' });
    pause(mine);
    const b = make(mine);
    await b.w.tick();
    expect(b.deliver).toHaveBeenCalledTimes(1);
  });
  it('run が無ければ会話の持ち主の PC（home_device）だけが動かす', async () => {
    const notMine = seed({ home: 'other' });
    pause(notMine);
    const a = make(notMine);
    await a.w.tick();
    expect(a.deliver).not.toHaveBeenCalled();
    const mine = seed();
    pause(mine);
    const b = make(mine);
    await b.w.tick();
    expect(b.deliver).toHaveBeenCalledTimes(1);
  });
  it('前の見回りが終わっていなければ重ねて動かさない', async () => {
    const db = seed();
    pause(db);
    let release: (v: { sessionId: string }) => void = () => {};
    const m = make(db, { deliver: () => new Promise((r) => { release = r; }) });
    const first = m.w.tick();
    await m.w.tick();
    release({ sessionId: 's1' });
    await first;
    expect(m.deliver).toHaveBeenCalledTimes(1);
  });
  it('見回りの間隔は 30 秒', () => {
    expect(REMINDER_WAKE_TICK_MS).toBe(30_000);
  });
});
