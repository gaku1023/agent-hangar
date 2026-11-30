import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIMIT_RESET_AUTO_GRACE_MS, LIMIT_RESET_GRACE_MS, type LimitResumeBatchDto, type LiveSessionDto, type OsNoticeDto } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { ensureSession } from '../indexer/write.ts';
import { turnMarkOf } from '../mcp/waitTool.ts';
import { setSessionName } from './notes.ts';
import { recordSpawn } from './spawns.ts';
import { setSessionMuted, setSessionState } from './states.ts';
import { LIMIT_RESUME_STAGGER_MS, LIMIT_RESUME_WATCH_MS, LimitAutoResume } from './limitResume.ts';

/**
 * 使用制限のリセットの後の自動の続き（docs/superpowers/specs/2026-11-30-limit-auto-resume.md の受け入れ試験 1〜8）。
 * 画面の取り込みと送信は手で置き換え、時計は手で進める。
 */

let db: Db;
let live: LiveSessionDto[];
let now: number;
let enabled: boolean;
let pushed: Omit<OsNoticeDto, 'seq'>[];
let sent: { id: string; text: string; at: number }[];
let events: { id: string; text: string }[];
let typed: Set<string>;
let throws: Set<string>;
let batches: LimitResumeBatchDto[][];
let orch: { enabled: boolean; sessionId: string | null };
let s1: string;
let s2: string;

const entry = (sessionId: string, status: LiveSessionDto['status'], over: Partial<LiveSessionDto> = {}): LiveSessionDto => ({ sessionId, status, name: null, nameSource: null, cwd: '/w', pid: 1, ...over });
const limitRow = (sid: string, resetsAt: number, o: { auto?: number; hitAt?: number; kind?: string } = {}) =>
  db.prepare('insert or replace into session_limits (session_id, kind, resets_at, auto, hit_at) values (?,?,?,?,?)').run(sid, o.kind ?? 'five_hour', resetsAt, o.auto ?? 0, o.hitAt ?? resetsAt - 3_600_000);
const marks = (sid: string) => db.prepare('select auto_sent_at, auto_failed_at from session_limits where session_id = ?').get(sid) as { auto_sent_at: number | null; auto_failed_at: number | null } | undefined;
const make = () => new LimitAutoResume({
  db, deviceId: 'd', live: () => live, language: () => 'ja', enabled: () => enabled, now: () => now,
  feed: { push: (n) => { pushed.push(n); } },
  inputEmpty: async (id) => !typed.has(id),
  send: async (id, text) => { if (throws.has(id)) throw new Error('pane not found'); sent.push({ id, text, at: now }); },
  orchestrator: () => orch,
  onBatches: (b) => { batches.push(b); },
  sleep: async (ms) => { now += ms; },
});

beforeEach(() => {
  db = openDb(':memory:');
  s1 = ensureSession(db, 'u1', '/w', 'd');
  s2 = ensureSession(db, 'u2', '/w', 'd');
  setSessionName(db, 'd', s1, '請求書の書き出し');
  setSessionName(db, 'd', s2, '依存の更新');
  live = [entry('u1', 'idle'), entry('u2', 'idle')];
  now = new Date(2026, 10, 30, 15, 0).getTime();
  enabled = true;
  pushed = [];
  sent = [];
  events = [];
  typed = new Set();
  throws = new Set();
  batches = [];
  orch = { enabled: false, sessionId: null };
});
afterEach(() => { db.close(); });

/** リセットの時刻（14:00）から猶予を過ぎた行。 */
const resetAt = () => now - LIMIT_RESET_GRACE_MS - 60_000;

describe('LimitAutoResume：送る', () => {
  it('reset が真の Active の会話に 1 回だけ文を送り、印を残す。2 回目の巡回では送らない（試験 1）', async () => {
    const at = resetAt();
    limitRow(s1, at);
    const a = make();
    await a.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.id).toBe(s1);
    expect(sent[0]!.text).toMatch(/^\[hangar\] 5 時間の使用制限（\d\d:\d\d にリセット）で停止していました。この指示は自動送信です。停止前の作業を続行してください。停止中に終わったバックグラウンドの処理があれば、その結果も確認してください。$/);
    expect(marks(s1)).toEqual({ auto_sent_at: now, auto_failed_at: null });
    // 送る前に、wait_for_session が前のターンの idle を終わりと読まない印を残す。
    expect(turnMarkOf(db, s1)?.at).toBe(now);
    await a.tick();
    await a.tick();
    expect(sent).toHaveLength(1);
  });

  it('送った会話を枠ごとに 1 つの束にまとめ、OS の通知を 1 件出す（試験 10）', async () => {
    limitRow(s1, resetAt());
    limitRow(s2, resetAt());
    const a = make();
    await a.tick();
    expect(sent.map((s) => s.id).sort()).toEqual([s1, s2].sort());
    expect(pushed).toEqual([{ kind: 'limit', sessionId: expect.any(String), title: '5 時間の使用制限', body: '2 件のセッションへ自動で続きを指示しました', bare: false }]);
    expect(a.batches()).toHaveLength(1);
    expect(a.batches()[0]).toMatchObject({ kind: 'five_hour', sessions: expect.arrayContaining([{ id: s1, name: '請求書の書き出し' }, { id: s2, name: '依存の更新' }]) });
    expect(batches.at(-1)).toEqual(a.batches());
    // 閉じたら束が消え、画面へ配り直す。
    expect(a.dismiss(a.batches()[0]!.id)).toBe(true);
    expect(a.batches()).toEqual([]);
    expect(batches.at(-1)).toEqual([]);
    expect(a.dismiss('missing')).toBe(false);
  });

  it('1 件なら名前の入った通知を出す。週の枠は見出しに週と書く', async () => {
    limitRow(s1, resetAt(), { kind: 'weekly' });
    await make().tick();
    expect(pushed).toEqual([{ kind: 'limit', sessionId: s1, title: '週の使用制限', body: '請求書の書き出し へ自動で続きを指示しました', bare: false }]);
    expect(sent[0]!.text).toMatch(/^\[hangar\] 週の使用制限（/);
  });

  it('その他の枠は「使用制限（…にリセット）で」の形にする', async () => {
    limitRow(s1, resetAt(), { kind: 'other' });
    await make().tick();
    expect(sent[0]!.text).toMatch(/^\[hangar\] 使用制限（\d\d:\d\d にリセット）で停止していました。/);
  });

  it('ミュート中の会話にも送る', async () => {
    setSessionMuted(db, 'd', s1, true);
    limitRow(s1, resetAt());
    await make().tick();
    expect(sent.map((s) => s.id)).toEqual([s1]);
  });

  it('リセットから猶予を過ぎていない行と、Claude Code が自動の続きを予約して猶予の内の行には送らない', async () => {
    limitRow(s1, now - LIMIT_RESET_GRACE_MS + 10_000);
    limitRow(s2, now - LIMIT_RESET_GRACE_MS - 10_000, { auto: 1 });
    const a = make();
    await a.tick();
    expect(sent).toEqual([]);
    // auto の行も、その猶予（150 秒）を過ぎたら送る。
    now += LIMIT_RESET_AUTO_GRACE_MS;
    await a.tick();
    expect(sent.map((s) => s.id).sort()).toEqual([s1, s2].sort());
  });

  it('作業中の会話には送らない', async () => {
    limitRow(s1, resetAt());
    live = [entry('u1', 'busy')];
    await make().tick();
    expect(sent).toEqual([]);
    expect(marks(s1)).toEqual({ auto_sent_at: null, auto_failed_at: null });
  });

  it('hangar の起動時に、すでに reset が真の行があれば送る。リセットから 10 分を過ぎていても送る（試験 5）', async () => {
    limitRow(s1, now - 3 * 3_600_000);
    await make().tick();
    expect(sent.map((s) => s.id)).toEqual([s1]);
  });
});

describe('LimitAutoResume：送らない', () => {
  it('設定が偽なら送らず、印も付けない（試験 2）', async () => {
    enabled = false;
    limitRow(s1, resetAt());
    await make().tick();
    expect(sent).toEqual([]);
    expect(pushed).toEqual([]);
    expect(marks(s1)).toEqual({ auto_sent_at: null, auto_failed_at: null });
  });

  it('Done、Paused、Codex、この PC で実行中でない（別の PC の）会話には送らない（試験 3）', async () => {
    setSessionState(db, 'd', s1, { status: 'done', setBy: 'user' });
    setSessionState(db, 'd', s2, { status: 'paused', note: '後で', returnOn: null, setBy: 'user' });
    const cx = ensureSession(db, 'u3', '/w', 'd', 'codex');
    const away = ensureSession(db, 'u4', '/w', 'd');
    for (const id of [s1, s2, cx, away]) limitRow(id, resetAt());
    live = [entry('u1', 'idle'), entry('u2', 'idle'), entry('u3', 'idle', { agent: 'codex' })];
    await make().tick();
    expect(sent).toEqual([]);
  });

  it('入力欄に文字があれば送らず、リセット済みの通知を出して、もう送らない（試験 4）', async () => {
    limitRow(s1, resetAt());
    typed.add(s1);
    const a = make();
    await a.tick();
    expect(sent).toEqual([]);
    expect(pushed).toEqual([{ kind: 'waiting', sessionId: s1, title: '請求書の書き出し', body: '使用制限がリセットされました。続きを指示してください', bare: false }]);
    expect(marks(s1)).toMatchObject({ auto_sent_at: null, auto_failed_at: now });
    typed.delete(s1);
    await a.tick();
    expect(sent).toEqual([]);
  });
});

describe('LimitAutoResume：親子と統括', () => {
  it('親子の両方が対象なら、子を先に、親を数秒後に送り、親の文に子の名前を入れる（試験 6）', async () => {
    const s3 = ensureSession(db, 'u3', '/w', 'd');
    setSessionName(db, 'd', s3, '孫の調査');
    recordSpawn(db, 'd', s2, s1, 1);
    recordSpawn(db, 'd', s3, s2, 1);
    live = [entry('u1', 'idle'), entry('u2', 'idle'), entry('u3', 'idle')];
    for (const id of [s1, s2, s3]) limitRow(id, resetAt());
    await make().tick();
    expect(sent.map((s) => s.id)).toEqual([s3, s2, s1]);
    expect(sent[1]!.at - sent[0]!.at).toBe(LIMIT_RESUME_STAGGER_MS);
    expect(sent[2]!.at - sent[1]!.at).toBe(LIMIT_RESUME_STAGGER_MS);
    expect(sent[0]!.text).not.toContain('子のセッション');
    expect(sent[1]!.text).toContain('子のセッション（孫の調査）にも同じ指示を自動送信しました。再送信せず、wait_for_session で完了を待ってください。');
    expect(sent[2]!.text).toContain('子のセッション（依存の更新）にも同じ指示を自動送信しました。');
    expect(sent[2]!.text).not.toContain('孫の調査');
  });

  it('子が対象でなければ、親の文に子の名前を入れない', async () => {
    recordSpawn(db, 'd', s2, s1, 1);
    limitRow(s1, resetAt());
    await make().tick();
    expect(sent.map((s) => s.id)).toEqual([s1]);
    expect(sent[0]!.text).not.toContain('子のセッション');
  });

  it('統括そのものには出来事の経路（sendEvent）で送り、統括の子には直接送る（試験 7）', async () => {
    orch = { enabled: true, sessionId: s1 };
    recordSpawn(db, 'd', s2, s1, 1);
    limitRow(s1, resetAt());
    limitRow(s2, resetAt());
    const a = make();
    a.bindOrchestrator(async (id, text) => { events.push({ id, text }); return true; });
    await a.tick();
    expect(sent.map((s) => s.id)).toEqual([s2]);
    expect(events.map((e) => e.id)).toEqual([s1]);
    expect(events[0]!.text).toMatch(/^\[hangar\] 5 時間の使用制限/);
    expect(events[0]!.text).toContain('子のセッション（依存の更新）');
  });

  it('統括の経路がまだ無いか、入力欄が空でなく断られたら、送らずにリセット済みの通知へ戻す', async () => {
    orch = { enabled: true, sessionId: s1 };
    limitRow(s1, resetAt());
    const a = make();
    a.bindOrchestrator(async () => false);
    await a.tick();
    expect(sent).toEqual([]);
    expect(marks(s1)).toMatchObject({ auto_failed_at: now });
    expect(pushed.map((p) => p.body)).toEqual(['使用制限がリセットされました。続きを指示してください']);
  });
});

describe('LimitAutoResume：送った後の戻し（試験 8）', () => {
  const resetNotice = { kind: 'waiting', sessionId: '', title: '請求書の書き出し', body: '使用制限がリセットされました。続きを指示してください', bare: false };

  it('送った後 60 秒動き出さなければ、リセット済みの通知へ戻す', async () => {
    limitRow(s1, resetAt());
    const a = make();
    await a.tick();
    pushed = [];
    now += LIMIT_RESUME_WATCH_MS - 1;
    await a.tick();
    expect(pushed).toEqual([]);
    now += 2;
    await a.tick();
    expect(pushed).toEqual([{ ...resetNotice, sessionId: s1 }]);
    expect(marks(s1)?.auto_failed_at).toBe(now);
    await a.tick();
    expect(pushed).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('動き出せば（作業中になる、または行が消える）戻さない', async () => {
    limitRow(s1, resetAt());
    limitRow(s2, resetAt());
    const a = make();
    await a.tick();
    pushed = [];
    live = [entry('u1', 'busy'), entry('u2', 'idle')];
    await a.tick();
    db.prepare('delete from session_limits where session_id = ?').run(s2);
    live = [entry('u1', 'idle'), entry('u2', 'idle')];
    now += LIMIT_RESUME_WATCH_MS + 1;
    await a.tick();
    expect(pushed).toEqual([]);
  });

  it('送った後にまた使用制限に当たったら、リセット済みの通知へ戻し、新しい行にも送らない', async () => {
    limitRow(s1, resetAt());
    const a = make();
    await a.tick();
    pushed = [];
    live = [entry('u1', 'busy')];
    await a.tick();
    now += 5_000;
    // 新しく当たった行（索引は印を空に戻す）。リセットの時刻は過ぎたまま。
    limitRow(s1, resetAt(), { hitAt: now });
    live = [entry('u1', 'idle')];
    await a.tick();
    expect(pushed).toEqual([{ ...resetNotice, sessionId: s1 }]);
    expect(marks(s1)?.auto_failed_at).toBe(now);
    now += LIMIT_RESUME_WATCH_MS;
    await a.tick();
    expect(sent).toHaveLength(1);
  });

  it('送信が投げたら、リセット済みの通知へ戻す', async () => {
    limitRow(s1, resetAt());
    throws.add(s1);
    await make().tick();
    expect(pushed).toEqual([{ ...resetNotice, sessionId: s1 }]);
    expect(marks(s1)?.auto_failed_at).toBe(now);
    expect(batches.flat()).toEqual([]);
  });

  it('送ってから hangar を起動し直し、行が 60 秒を過ぎても残っていれば、リセット済みの通知へ戻す', async () => {
    limitRow(s1, resetAt());
    await make().tick();
    pushed = [];
    now += LIMIT_RESUME_WATCH_MS + 1;
    await make().tick();
    expect(pushed).toEqual([{ ...resetNotice, sessionId: s1 }]);
    expect(sent).toHaveLength(1);
  });
});
