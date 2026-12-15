import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LiveSessionDto, SettingsDto } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { ensureSession } from '../indexer/write.ts';
import { isSessionSilenced, isSessionSnoozed, setSessionSnoozed } from '../sessions/states.ts';
import { NotifyFallback } from './notifyFallback.ts';
import { SnoozeWake } from './snoozeWake.ts';
import { addUnread, guardMutedUnread, noteUnread, onUnread, onUnreadReady, readUnread } from './unread.ts';
import { UnreadHold } from './unreadHold.ts';
import { noteNotifyKind } from './notifyKind.ts';
import { resetViewing } from './viewing.ts';

/**
 * boot/runs.ts と同じ順に組む。入口の守り、戻る判定、保留、返答の終わりの数えの順で、登録の変わり目ごとに呼ぶ。
 * 受け入れ試験 1〜4（docs/plans/2026-11-30-snooze-until-done.md）。
 */
let db: Db;
let live: LiveSessionDto[];
let s1: string;
let clock: number;
let replies: Map<string, { text: string; ts: number | null }>;
let offs: (() => void)[];
let fired: string[];
let wake: SnoozeWake;
let fallback: NotifyFallback;
let hold: UnreadHold;
let settings: Partial<SettingsDto>;

const entry = (status: LiveSessionDto['status'], over: Partial<LiveSessionDto> = {}): LiveSessionDto => ({ sessionId: 'u1', status, name: null, nameSource: null, cwd: '/w', pid: 1, ...over });
const unreadCount = () => readUnread(db, s1)?.count ?? 0;
const tick = (next: LiveSessionDto[]) => {
  live = next;
  wake.check();
  hold.check();
  fallback.check();
};
const snooze = () => setSessionSnoozed(db, 'd', s1, true, clock);

beforeEach(() => {
  db = openDb(':memory:');
  s1 = ensureSession(db, 'u1', '/w', 'd');
  live = [];
  clock = 1_000_000;
  settings = {};
  replies = new Map();
  fired = [];
  resetViewing();
  fallback = new NotifyFallback({ db, live: () => live, settings: () => settings, lastReply: (id) => replies.get(id) ?? null, silenced: (id) => isSessionSilenced(db, id), now: () => clock, setTimer: () => {}, pollMs: 1000, maxWaitMs: 10_000 });
  hold = new UnreadHold({ db, live: () => live, now: () => clock });
  wake = new SnoozeWake({
    db, deviceId: 'd', live: () => live,
    unsnooze: (id) => setSessionSnoozed(db, 'd', id, false, clock),
    isSnoozed: (id) => isSessionSnoozed(db, id),
    give: (id, question) => fallback.giveNow(id, question),
  });
  offs = [
    guardMutedUnread((id) => isSessionSilenced(db, id)),
    fallback.start(), hold.start(),
    onUnread((id) => fired.push(`unread:${id}`)),
    onUnreadReady((id, text, count, sent, meta) => fired.push(`ready:${text}:${count}:${sent.join(',')}:${meta.kind}`)),
  ];
});
afterEach(() => { for (const o of offs) o(); db.close(); });

describe('スヌーズ中は知らせを出さない（受け入れ 1）', () => {
  it('addUnread、noteUnread、notify_user の保留、返答の終わりの数えのどれでも、未読も通知も出ない', () => {
    snooze();
    expect(addUnread(db, s1, '終わり', clock)).toBe(0);
    noteUnread(s1, 'x', 0, ['os', 'phone'], { kind: 'ask', immediate: true });
    noteUnread(s1, 'x', 1, ['os', 'phone'], { kind: 'done', unreadHeld: true });
    tick([entry('busy')]);
    noteNotifyKind(s1, 'done', false);
    replies.set(s1, { text: '終わりました。', ts: clock + 10 });
    // 印を消す戻る判定を通さず、数えと保留だけを回しても止まる。
    live = [entry('idle')];
    hold.check();
    fallback.check();
    expect(unreadCount()).toBe(0);
    expect(fired).toEqual([]);
  });
});

describe('戻る判定（受け入れ 2〜4）', () => {
  it('作業中から休み（idle）へ移ったら、印が消え、未読がちょうど 1 つ積まれ、OS とスマホへ流れる', () => {
    snooze();
    tick([entry('busy')]);
    clock += 30_000;
    replies.set(s1, { text: '調べ終えました。続きは明日です。', ts: clock + 1 });
    tick([entry('idle')]);
    expect(isSessionSnoozed(db, s1)).toBe(false);
    expect(readUnread(db, s1)).toMatchObject({ count: 1, latest: '調べ終えました。続きは明日です。' });
    expect(fired).toEqual([`ready:調べ終えました。続きは明日です。:1:os,phone:done`]);
    // 同じ終わりを重ねて見ても、増えない。
    tick([entry('idle')]);
    expect(unreadCount()).toBe(1);
  });

  it('スヌーズ中に notify_user を done で呼んだターンでも、戻るときに積むのは 1 つ（呼んだ分は保留へ渡らないので、返答の終わりの数えが積む）', () => {
    snooze();
    tick([entry('busy')]);
    // 呼んだ時点ではスヌーズ中なので、入口の守りで保留へも渡らない。呼ばれた印にも数えない（silenced）。
    noteUnread(s1, '調べ終えた', 0, ['os', 'phone'], { kind: 'done', unreadHeld: true });
    noteNotifyKind(s1, 'done', false);
    clock += 30_000;
    replies.set(s1, { text: 'できました。', ts: clock + 1 });
    tick([entry('idle')]);
    expect(isSessionSnoozed(db, s1)).toBe(false);
    expect(unreadCount()).toBe(1);
    expect(fired).toEqual([`ready:できました。:1:os,phone:done`]);
  });

  it('作業中から裏だけ（aside）へ移ってもスヌーズのまま。裏だけから休みへ移ると印が消え、ちょうど 1 つ積まれる', () => {
    snooze();
    tick([entry('busy')]);
    clock += 30_000;
    replies.set(s1, { text: '本体は終えました。裏で測っています。', ts: clock + 1 });
    tick([entry('busy', { aside: { shell: true, agents: 0 } })]);
    expect(isSessionSnoozed(db, s1)).toBe(true);
    expect(unreadCount()).toBe(0);
    expect(fired).toEqual([]);
    clock += 60_000;
    replies.set(s1, { text: '測り終えました。', ts: clock - 1000 });
    tick([entry('idle')]);
    expect(isSessionSnoozed(db, s1)).toBe(false);
    expect(readUnread(db, s1)).toMatchObject({ count: 1, kind: 'done' });
    expect(fired).toEqual([`ready:測り終えました。:1:os,phone:done`]);
    tick([entry('idle')]);
    expect(unreadCount()).toBe(1);
  });

  it('作業中から質問の入力待ちへ移ると印が消え、未読が 1 つ（ask）積まれる', () => {
    snooze();
    tick([entry('busy')]);
    clock += 30_000;
    replies.set(s1, { text: 'どちらにしますか。', ts: clock + 1 });
    tick([entry('waiting', { waitingFor: 'question' })]);
    expect(isSessionSnoozed(db, s1)).toBe(false);
    expect(readUnread(db, s1)).toMatchObject({ count: 1, kind: 'ask' });
  });

  it('許可待ちへ移っても印が消える。未読は普段どおり積まない（入力待ちの OS の通知は stopNotices が出す）', () => {
    snooze();
    tick([entry('busy')]);
    tick([entry('waiting', { waitingFor: 'permission' })]);
    expect(isSessionSnoozed(db, s1)).toBe(false);
    expect(unreadCount()).toBe(0);
  });

  it('休み（idle）のときにスヌーズして、休みのままなら戻らない。動いて休みへ戻ったら戻る', () => {
    tick([entry('idle')]);
    snooze();
    tick([entry('idle')]);
    tick([entry('idle')]);
    expect(isSessionSnoozed(db, s1)).toBe(true);
    tick([entry('busy')]);
    expect(isSessionSnoozed(db, s1)).toBe(true);
    clock += 30_000;
    replies.set(s1, { text: '動きました。', ts: clock + 1 });
    tick([entry('idle')]);
    expect(isSessionSnoozed(db, s1)).toBe(false);
    expect(unreadCount()).toBe(1);
  });

  it('スヌーズしていない会話には何もしない（普段の +1 が 1 つ）', () => {
    tick([entry('busy')]);
    clock += 30_000;
    replies.set(s1, { text: '終えました。', ts: clock + 1 });
    tick([entry('idle')]);
    expect(unreadCount()).toBe(1);
  });

  it('スヌーズ中に run が居なくなったら、印を消す。未読は付けず、通知も出さない', () => {
    snooze();
    tick([entry('busy')]);
    tick([]);
    expect(isSessionSnoozed(db, s1)).toBe(false);
    expect(unreadCount()).toBe(0);
    expect(fired).toEqual([]);
  });

  it('スヌーズしていない会話が居なくなっても何も起きない。この PC の登録に居なかった会話の印は、居なくなる判定では消さない', () => {
    tick([entry('busy')]);
    tick([]);
    expect(unreadCount()).toBe(0);
    snooze();
    tick([]);
    tick([]);
    expect(isSessionSnoozed(db, s1)).toBe(true);
  });
});

describe('起動直後の掃除（最初の live の後に 1 回だけ）', () => {
  const addRun = (sessionId: string, device: string, startedAt: number, endedAt: number | null = null) => db.prepare("insert into runs (id, session_id, device_id, kind, tmux_name, launch_params, pid, started_at, ended_at, end_reason, heartbeat_at, updated_at, origin_device) values (?, ?, ?, 'start', 'h', '{}', null, ?, ?, null, 1, 1, ?)").run(`r${sessionId}${startedAt}${device}`, sessionId, device, startedAt, endedAt, device);

  it('この PC が最後に動かし、live に居ない、スヌーズ中の会話の印を消す。未読は付けない', () => {
    addRun(s1, 'd', 1, 2);
    snooze();
    tick([]);
    expect(isSessionSnoozed(db, s1)).toBe(false);
    expect(unreadCount()).toBe(0);
    expect(fired).toEqual([]);
  });

  it('live に居る会話と、最後に動いたのがほかの PC の会話と、run が一度も無い会話は消さない', () => {
    const s2 = ensureSession(db, 'u2', '/w', 'd');
    const s3 = ensureSession(db, 'u3', '/w', 'd');
    addRun(s1, 'd', 1);
    addRun(s2, 'd', 1, 2);
    addRun(s2, 'other', 5);
    for (const id of [s1, s2, s3]) setSessionSnoozed(db, 'd', id, true, clock);
    tick([entry('idle')]);
    expect(isSessionSnoozed(db, s1)).toBe(true);
    expect(isSessionSnoozed(db, s2)).toBe(true);
    expect(isSessionSnoozed(db, s3)).toBe(true);
  });

  it('1 回だけ行う。その後にスヌーズした会話は、掃除では消さない', () => {
    addRun(s1, 'd', 1, 2);
    tick([entry('busy', { sessionId: 'other-uuid' })]);
    snooze();
    tick([entry('busy', { sessionId: 'other-uuid' })]);
    expect(isSessionSnoozed(db, s1)).toBe(true);
  });
});
