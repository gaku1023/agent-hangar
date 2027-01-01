import { describe, expect, it } from 'vitest';
import { openDb } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { PEER_STALE_MS, recordPeers } from '../sync/peers.ts';
import { AutoDoneWatch, autoDoneCandidates, AUTO_DONE_SETTLE_MS, settleCandidates, summaryCandidates } from './autoDone.ts';
import { getSessionState, markAutoDone, settleCandidate, proposeSessionState, rejectSessionState, setSessionState } from './states.ts';

const NOW = Date.parse('2026-10-11T12:00:00.000Z');
const MIN = 60_000;

type Db = ReturnType<typeof openDb>;
function seed() {
  return openDb(':memory:');
}
/** セッションを 1 つ足す。既定はこの端末（d）のもので、10 分前に最後に動いた。 */
function session(db: Db, id: string, o: { device?: string; lastActivityAt?: number | null; turns?: number | null } = {}) {
  upsertShared(db, 'sessions', { id, provider: 'claude-code', provider_session_id: `u-${id}`, cwd: '/w', home_device: o.device ?? 'd', last_activity_at: o.lastActivityAt === undefined ? NOW - 10 * MIN : o.lastActivityAt }, 'd');
  if (o.turns !== null) db.prepare('insert into session_stats (session_id, turns) values (?, ?)').run(id, o.turns ?? 1);
}
function run(db: Db, sessionId: string, o: { endedAt?: number | null; endReason?: 'exited' | 'killed' | 'lost' | 'parked' | 'taken_over'; startedAt?: number } = {}): string {
  const endedAt = o.endedAt === undefined ? NOW - 5 * MIN : o.endedAt;
  const id = `r-${sessionId}-${Math.random()}`;
  upsertShared(db, 'runs', { id, session_id: sessionId, device_id: 'd', kind: 'start', tmux_name: 't', pid: null, launch_params: '{}', started_at: o.startedAt ?? NOW - 60 * MIN, ended_at: endedAt, end_reason: endedAt === null ? null : o.endReason ?? 'exited', heartbeat_at: NOW }, 'd');
  return id;
}
/** 主線の利用者の発言を 1 件、索引に積む。 */
function userEvent(db: Db, sessionId: string, ts: number, seq = 0) {
  db.prepare("insert into event_index (session_id, seq, kind, ts, byte_offset, byte_length, file_path_ref, parent_agent) values (?, ?, 'user', ?, 0, 0, '', null)").run(sessionId, seq, ts);
}
function summary(db: Db, sessionId: string, state: 'in_progress' | 'done' | 'blocked' | 'abandoned', source: 'baseline' | 'in_session' | 'post_hoc' = 'in_session') {
  upsertShared(db, 'session_summaries', { session_id: sessionId, title: 't', one_liner: 'o', body: 'b', state, next_steps: '[]', source, based_on_turns: 1 }, 'd', 'session_id');
}
const cands = (db: Db, o: { live?: string[]; pending?: string[]; idleDays?: number; held?: string[] } = {}) =>
  autoDoneCandidates(db, 'd', { liveProviderIds: new Set(o.live ?? []), pending: new Set(o.pending ?? []), now: NOW, idleDays: o.idleDays ?? 0, held: new Set(o.held ?? []) });
const DAY = 24 * 60 * MIN;

describe('autoDoneCandidates：長く動いていない', () => {
  it('止まって選んだ日数たったものは、ターン数や要約や run に関係なく対象', () => {
    const db = seed();
    session(db, 'old', { turns: 40, lastActivityAt: NOW - 7 * DAY });
    run(db, 'old', { endReason: 'lost' });
    summary(db, 'old', 'in_progress');
    session(db, 'fresh', { turns: 40, lastActivityAt: NOW - 7 * DAY + MIN });
    expect(cands(db, { idleDays: 7 })).toEqual([{ id: 'old', reason: 'idle' }]);
  });
  it('使い捨てと要約が完了の理由が先に立つ', () => {
    const db = seed();
    session(db, 'short', { turns: 2, lastActivityAt: NOW - 30 * DAY });
    expect(cands(db, { idleDays: 7 })).toEqual([{ id: 'short', reason: 'disposable' }]);
  });
  it('0 日（しない）なら対象にしない', () => {
    const db = seed();
    session(db, 'old', { turns: 40, lastActivityAt: NOW - 300 * DAY });
    expect(cands(db, { idleDays: 0 })).toEqual([]);
  });
  it('最後の動きの時刻が無いものは対象にしない', () => {
    const db = seed();
    session(db, 'unknown', { turns: 40, lastActivityAt: null });
    expect(cands(db, { idleDays: 3 })).toEqual([]);
  });
  it('動いているもの、Paused の提案があるもの、「Active に戻す」の後に動きが無いもの、他の端末のものは除く', () => {
    const db = seed();
    for (const id of ['reg', 'alive', 'prop', 'back']) session(db, id, { turns: 40, lastActivityAt: NOW - 10 * DAY });
    run(db, 'alive', { endedAt: null });
    proposeSessionState(db, 'd', 'prop', { status: 'paused', note: '見る', returnOn: '2026-10-12', source: 'post_hoc', now: NOW - 30 * MIN });
    setSessionState(db, 'd', 'back', { status: null, setBy: 'user', now: NOW - 5 * DAY });
    session(db, 'other', { device: 'd2', turns: 40, lastActivityAt: NOW - 10 * DAY });
    expect(cands(db, { live: ['u-reg'], idleDays: 7 })).toEqual([]);
  });
});

describe('autoDoneCandidates：使い捨て', () => {
  it('hangar の run が一度も無く、3 ターン以下で、止まっているものは使い捨て', () => {
    const db = seed();
    session(db, 's1', { turns: 1 });
    session(db, 's3', { turns: 3 });
    session(db, 's0', { turns: null });
    expect(cands(db)).toEqual(expect.arrayContaining([{ id: 's1', reason: 'disposable' }, { id: 's3', reason: 'disposable' }, { id: 's0', reason: 'disposable' }]));
    expect(cands(db)).toHaveLength(3);
  });
  it('4 ターン以上や、run が 1 本でもあるものは使い捨てにしない', () => {
    const db = seed();
    session(db, 'long', { turns: 4 });
    session(db, 'hangar', { turns: 1 });
    run(db, 'hangar');
    // run が exited で止まったので、使い捨てではなく止めた会話として対象になる。
    expect(cands(db)).toEqual([{ id: 'hangar', reason: 'stopped' }]);
  });
});

describe('autoDoneCandidates：要約が完了', () => {
  it('会話の中か事後の要約が「完了」か「中止」なら対象。土台の要約や、進行中・ブロック中は対象にしない', () => {
    const db = seed();
    // run の無い（外で起動した）会話で見る。run が killed・exited で止まったものは、要約に関係なく止めた会話として対象になる。
    for (const id of ['in', 'post', 'ab', 'base', 'prog', 'blk']) session(db, id, { turns: 20 });
    summary(db, 'in', 'done', 'in_session');
    summary(db, 'post', 'done', 'post_hoc');
    summary(db, 'ab', 'abandoned');
    summary(db, 'base', 'done', 'baseline');
    summary(db, 'prog', 'in_progress');
    summary(db, 'blk', 'blocked');
    expect(cands(db).sort((a, b) => a.id.localeCompare(b.id))).toEqual([{ id: 'ab', reason: 'summary' }, { id: 'in', reason: 'summary' }, { id: 'post', reason: 'summary' }]);
  });
  it('外で起動した長いものも、要約が完了なら対象', () => {
    const db = seed();
    session(db, 'ext', { turns: 12 });
    summary(db, 'ext', 'done', 'post_hoc');
    expect(cands(db)).toEqual([{ id: 'ext', reason: 'summary' }]);
  });
});

describe('autoDoneCandidates：除くもの', () => {
  it('動いているもの（登録にある、生きた run がある）と、要約を待っているものは除く', () => {
    const db = seed();
    session(db, 'reg');
    session(db, 'alive', { turns: 9 });
    run(db, 'alive', { endedAt: null });
    summary(db, 'alive', 'done');
    session(db, 'pend');
    expect(cands(db, { live: ['u-reg'], pending: ['pend'] })).toEqual([]);
  });
  it('他の端末のセッションは、その端末に任せる', () => {
    const db = seed();
    session(db, 'other', { device: 'd2' });
    expect(cands(db)).toEqual([]);
  });
  it('他の端末の終わっていない run は、その端末が古ければ生きているとみなさない（#553）', () => {
    const db = seed();
    session(db, 'peer', { turns: 2 });
    upsertShared(db, 'runs', { id: 'r-peer', session_id: 'peer', device_id: 'd2', kind: 'resume', tmux_name: 't', pid: null, launch_params: '{}', started_at: NOW - 60 * MIN, ended_at: null, end_reason: null, heartbeat_at: NOW - 60 * MIN }, 'd2');
    // 他の端末は新しい：生きているので除く。
    recordPeers(db, { selfDeviceId: 'd', peers: [{ id: 'd2', lastSeenAt: 1_000 }], workerNow: 1_000, localNow: NOW });
    expect(cands(db)).toEqual([]);
    // 他の端末が古い：生きているとはみなさないが、止まったとも分からない。長く動いていないときだけ Done にする。
    recordPeers(db, { selfDeviceId: 'd', peers: [{ id: 'd2', lastSeenAt: 1_000 }], workerNow: 1_000 + PEER_STALE_MS + 1, localNow: NOW });
    expect(cands(db, { idleDays: 3 })).toEqual([]);
    db.prepare("update sessions set last_activity_at = ? where id = 'peer'").run(NOW - 3 * DAY);
    expect(cands(db, { idleDays: 3 })).toEqual([{ id: 'peer', reason: 'idle' }]);
  });
  it('他の端末で再開した run が終わっていないまま、その端末がスリープで古くなっても、前に書いた要約の完了では Done にしない（2027-01-01）', () => {
    const db = seed();
    session(db, 'peer', { turns: 40 });
    const peer = (id: string, startedAt: number, endedAt: number | null, endReason: string | null) =>
      upsertShared(db, 'runs', { id, session_id: 'peer', device_id: 'd2', kind: 'resume', tmux_name: 't', pid: null, launch_params: '{}', started_at: startedAt, ended_at: endedAt, end_reason: endReason, heartbeat_at: startedAt }, 'd2');
    peer('r1', NOW - 120 * MIN, NOW - 60 * MIN, 'parked');
    summary(db, 'peer', 'done');
    peer('r2', NOW - 5 * MIN, null, null);
    recordPeers(db, { selfDeviceId: 'd', peers: [{ id: 'd2', lastSeenAt: 1_000 }], workerNow: 1_000 + PEER_STALE_MS + 1, localNow: NOW });
    expect(cands(db)).toEqual([]);
    // その run が終わったと届けば、今までどおり要約で決める。
    peer('r2', NOW - 5 * MIN, NOW - MIN, 'parked');
    expect(cands(db)).toEqual([{ id: 'peer', reason: 'summary' }]);
  });
  it('状態が付いているもの、Paused の提案があるもの、却下したものは除く', () => {
    const db = seed();
    for (const id of ['set', 'prop', 'rej']) session(db, id);
    setSessionState(db, 'd', 'set', { status: 'paused', note: '見る', returnOn: '2026-10-12', setBy: 'user', now: NOW - 30 * MIN });
    proposeSessionState(db, 'd', 'prop', { status: 'paused', note: '見る', returnOn: '2026-10-12', source: 'post_hoc', now: NOW - 30 * MIN });
    proposeSessionState(db, 'd', 'rej', { status: 'done', note: '済んだ', returnOn: null, source: 'post_hoc', now: NOW - 30 * MIN });
    rejectSessionState(db, 'd', 'rej', NOW - 20 * MIN);
    expect(cands(db)).toEqual([]);
  });
  it('Done の提案があるものは対象にする（同じ向きなので確かめるまでもない）', () => {
    const db = seed();
    session(db, 'prop');
    proposeSessionState(db, 'd', 'prop', { status: 'done', note: '済んだ', returnOn: null, source: 'post_hoc', now: NOW - 30 * MIN });
    expect(cands(db)).toEqual([{ id: 'prop', reason: 'disposable' }]);
  });
  it('「Active に戻す」の後に動きが無いものは除く。戻した後に動いていれば対象に戻る', () => {
    const db = seed();
    session(db, 'back', { lastActivityAt: NOW - 30 * MIN });
    setSessionState(db, 'd', 'back', { status: null, setBy: 'user', now: NOW - 20 * MIN });
    expect(cands(db)).toEqual([]);
    session(db, 'back', { lastActivityAt: NOW - 10 * MIN, turns: null });
    expect(cands(db)).toEqual([{ id: 'back', reason: 'disposable' }]);
  });
  it('消したセッションは除く', () => {
    const db = seed();
    session(db, 'gone');
    db.prepare('update sessions set deleted_at = ? where id = ?').run(NOW, 'gone');
    expect(cands(db)).toEqual([]);
  });
});

describe('markAutoDone', () => {
  it('Done にし、利用者が決めたものではないので set_by は import、提案は消す', () => {
    const db = seed();
    session(db, 's1');
    proposeSessionState(db, 'd', 's1', { status: 'done', note: '済んだ', returnOn: null, source: 'post_hoc', now: NOW - 30 * MIN });
    expect(markAutoDone(db, 'd', 's1', NOW)).toBe(true);
    expect(getSessionState(db, 's1')).toEqual({ status: 'done', note: null, returnOn: null, returnTime: null, setBy: 'import', setAt: NOW, candidate: null });
  });
  it('書く直前に状態が付いていたら書かない', () => {
    const db = seed();
    session(db, 's1');
    setSessionState(db, 'd', 's1', { status: 'paused', note: '見る', returnOn: '2026-10-12', setBy: 'user', now: NOW - MIN });
    expect(markAutoDone(db, 'd', 's1', NOW)).toBe(false);
    expect(getSessionState(db, 's1')?.status).toBe('paused');
  });
});

describe('summaryCandidates', () => {
  it('外で起動した 4 ターン以上で、要約が土台のまま、since より後に止まったものを返す', () => {
    const db = seed();
    session(db, 'ext', { turns: 8 });
    summary(db, 'ext', 'done', 'baseline');
    session(db, 'nosum', { turns: 8 });
    session(db, 'short', { turns: 2 });
    session(db, 'old', { turns: 8, lastActivityAt: NOW - 120 * MIN });
    session(db, 'real', { turns: 8 });
    summary(db, 'real', 'in_progress', 'in_session');
    session(db, 'hangar', { turns: 8 });
    run(db, 'hangar');
    session(db, 'live', { turns: 8 });
    const got = summaryCandidates(db, 'd', { liveProviderIds: new Set(['u-live']), since: NOW - 60 * MIN }).sort();
    expect(got).toEqual(['ext', 'nosum']);
  });
});

describe('AutoDoneWatch', () => {
  function watch(o: { cands: () => { id: string; reason: 'disposable' | 'summary' }[]; toSummarize?: () => string[]; enabled?: () => boolean }) {
    let now = NOW;
    const marked: string[] = [];
    const enqueued: string[] = [];
    const w = new AutoDoneWatch({ candidates: o.cands, mark: (id) => { marked.push(id); return true; }, toSummarize: o.toSummarize ?? (() => []), enqueue: (id) => { enqueued.push(id); }, now: () => now, ...(o.enabled ? { enabled: o.enabled } : {}) });
    return { w, marked, enqueued, advance: (ms: number) => { now += ms; } };
  }
  it('続けて対象だったものを、60 秒たってから 1 回だけ Done にする', () => {
    const t = watch({ cands: () => [{ id: 's1', reason: 'disposable' }] });
    expect(t.w.tick()).toEqual([]);
    t.advance(AUTO_DONE_SETTLE_MS - 1);
    expect(t.w.tick()).toEqual([]);
    t.advance(1);
    expect(t.w.tick()).toEqual(['s1']);
    expect(t.marked).toEqual(['s1']);
  });
  it('途中で対象から外れたら数え直す（再起動や hangar への移動の隙）', () => {
    let list = [{ id: 's1', reason: 'disposable' as const }];
    const t = watch({ cands: () => list });
    t.w.tick();
    t.advance(30_000);
    list = [];
    t.w.tick();
    list = [{ id: 's1', reason: 'disposable' }];
    t.advance(30_000);
    expect(t.w.tick()).toEqual([]);
    t.advance(AUTO_DONE_SETTLE_MS);
    expect(t.w.tick()).toEqual(['s1']);
  });
  it('事後要約の候補は、同じセッションを 1 回だけ待ち行列へ入れる', () => {
    const t = watch({ cands: () => [], toSummarize: () => ['e1'] });
    t.w.tick();
    t.w.tick();
    expect(t.enqueued).toEqual(['e1']);
  });
  it('設定で切っている間は、Done にせず、事後要約も入れない。入れ直したら数え始めからやり直す', () => {
    let on = false;
    let cands = 0;
    const t = watch({ cands: () => { cands++; return [{ id: 's1', reason: 'disposable' }]; }, toSummarize: () => ['e1'], enabled: () => on });
    t.w.tick();
    t.advance(AUTO_DONE_SETTLE_MS * 3);
    expect(t.w.tick()).toEqual([]);
    expect(t.marked).toEqual([]);
    expect(t.enqueued).toEqual([]);
    // 切っている間は、候補を引きにも行かない。
    expect(cands).toBe(0);
    on = true;
    expect(t.w.tick()).toEqual([]);
    t.advance(AUTO_DONE_SETTLE_MS);
    expect(t.w.tick()).toEqual(['s1']);
    expect(t.enqueued).toEqual(['e1']);
  });
  it('入りから切りへ替えたら、それまでの数えを捨てる', () => {
    let on = true;
    const t = watch({ cands: () => [{ id: 's1', reason: 'disposable' }], enabled: () => on });
    t.w.tick();
    t.advance(AUTO_DONE_SETTLE_MS - 1);
    on = false;
    t.w.tick();
    on = true;
    t.advance(1);
    expect(t.w.tick()).toEqual([]);
  });
});

// 中断した会話（2026-11-30 の決定）。PC の再起動や異常で切れた会話は、要約が完了でも自動で Done にしない。
describe('autoDoneCandidates：中断した会話', () => {
  it('最後の run が lost か taken_over なら、要約が完了でも対象にしない', () => {
    const db = seed();
    for (const [id, endReason] of [['lost', 'lost'], ['took', 'taken_over'], ['ok', 'exited'], ['kill', 'killed']] as const) {
      session(db, id, { turns: 20 });
      run(db, id, { endReason });
      summary(db, id, 'done');
    }
    expect(cands(db).map((c) => c.id).sort()).toEqual(['kill', 'ok']);
  });
  it('見るのは最後の run。前の run が lost でも、その後の run が exited なら対象', () => {
    const db = seed();
    session(db, 'again', { turns: 20 });
    run(db, 'again', { endReason: 'lost', startedAt: NOW - 120 * MIN, endedAt: NOW - 100 * MIN });
    run(db, 'again', { endReason: 'exited' });
    summary(db, 'again', 'done');
    expect(cands(db)).toEqual([{ id: 'again', reason: 'summary' }]);
  });
  it('長く動いていない会話は、lost でも日数で Done にする', () => {
    const db = seed();
    session(db, 'lost', { turns: 20, lastActivityAt: NOW - 8 * DAY });
    run(db, 'lost', { endReason: 'lost', startedAt: NOW - 9 * DAY, endedAt: NOW - 8 * DAY });
    summary(db, 'lost', 'done');
    expect(cands(db, { idleDays: 7 })).toEqual([{ id: 'lost', reason: 'idle' }]);
  });
});

// 止めた会話（2026-11-30 の決定）。戻るつもりなら Paused を付けるので、付けずに止めた会話は Done にする。
describe('autoDoneCandidates：止めた会話', () => {
  it('最後の run が killed か exited なら、ターン数や要約に関係なく対象', () => {
    const db = seed();
    for (const [id, endReason] of [['kill', 'killed'], ['exit', 'exited']] as const) {
      session(db, id, { turns: 20 });
      run(db, id, { endReason });
      summary(db, id, 'in_progress');
    }
    session(db, 'one', { turns: 1 });
    run(db, 'one', { endReason: 'killed' });
    expect(cands(db).sort((a, b) => a.id.localeCompare(b.id))).toEqual([{ id: 'exit', reason: 'stopped' }, { id: 'kill', reason: 'stopped' }, { id: 'one', reason: 'stopped' }]);
  });
  it('parked、lost、taken_over で止まったものは止めた会話にしない', () => {
    const db = seed();
    for (const [id, endReason] of [['park', 'parked'], ['lost', 'lost'], ['took', 'taken_over']] as const) {
      session(db, id, { turns: 20 });
      run(db, id, { endReason });
    }
    expect(cands(db)).toEqual([]);
  });
  it('要約が完了の理由が先に立つ', () => {
    const db = seed();
    session(db, 'sum', { turns: 20 });
    run(db, 'sum', { endReason: 'killed' });
    summary(db, 'sum', 'done');
    expect(cands(db)).toEqual([{ id: 'sum', reason: 'summary' }]);
  });
  it('Paused の提案があるもの、状態が付いているもの、動いているものは除く', () => {
    const db = seed();
    for (const id of ['prop', 'set', 'alive']) { session(db, id, { turns: 20 }); run(db, id, { endReason: 'killed' }); }
    proposeSessionState(db, 'd', 'prop', { status: 'paused', note: '見る', returnOn: '2026-10-12', source: 'in_session', now: NOW - 30 * MIN });
    setSessionState(db, 'd', 'set', { status: 'paused', note: '見る', returnOn: '2026-10-12', setBy: 'user', now: NOW - 30 * MIN });
    run(db, 'alive', { startedAt: NOW - MIN, endedAt: null });
    expect(cands(db)).toEqual([]);
  });
  it('アカウントの切り替えで止めた run（held）が最後なら除く。その後に別の run が止まれば対象に戻る', () => {
    const db = seed();
    session(db, 'sw', { turns: 20, lastActivityAt: NOW - 30 * DAY });
    const switched = run(db, 'sw', { endReason: 'killed', startedAt: NOW - 120 * MIN, endedAt: NOW - 100 * MIN });
    expect(cands(db, { held: [switched], idleDays: 7 })).toEqual([]);
    expect(cands(db)).toEqual([{ id: 'sw', reason: 'stopped' }]);
    run(db, 'sw', { endReason: 'exited' });
    expect(cands(db, { held: [switched] })).toEqual([{ id: 'sw', reason: 'stopped' }]);
  });
});

// 止まったときの精算（2026-11-30 の決定）。
describe('settleCandidates', () => {
  const settle = (db: Db, o: { live?: string[] } = {}) => settleCandidates(db, 'd', { liveProviderIds: new Set(o.live ?? []), now: NOW }).map((c) => c.id).sort();
  const propose = (db: Db, id: string, status: 'done' | 'paused' = 'done', at = NOW - 10 * MIN) =>
    proposeSessionState(db, 'd', id, { status, note: '済んだ', returnOn: status === 'paused' ? '2026-10-12' : null, source: 'in_session', now: at });
  it('最後の run が exited か killed で止まり、提案のあとに発言が無ければ対象', () => {
    const db = seed();
    for (const [id, endReason] of [['ex', 'exited'], ['ki', 'killed'], ['lo', 'lost'], ['to', 'taken_over'], ['pa', 'parked']] as const) {
      session(db, id, { turns: 20 });
      run(db, id, { endReason });
      propose(db, id, id === 'ki' ? 'paused' : 'done');
    }
    expect(settle(db)).toEqual(['ex', 'ki']);
  });
  it('提案のあとに利用者の発言があれば対象にしない。前の発言は数えない', () => {
    const db = seed();
    for (const id of ['after', 'before']) { session(db, id, { turns: 20 }); run(db, id); propose(db, id); }
    userEvent(db, 'after', NOW - 8 * MIN);
    userEvent(db, 'before', NOW - 12 * MIN);
    expect(settle(db)).toEqual(['before']);
  });
  it('動いているもの、提案の無いもの、run の無いもの、他の PC のものは対象にしない', () => {
    const db = seed();
    session(db, 'alive', { turns: 20 }); run(db, 'alive', { endedAt: null }); propose(db, 'alive');
    session(db, 'reg', { turns: 20 }); run(db, 'reg'); propose(db, 'reg');
    session(db, 'none', { turns: 20 }); run(db, 'none');
    session(db, 'ext', { turns: 20 }); propose(db, 'ext');
    session(db, 'other', { device: 'd2', turns: 20 }); run(db, 'other'); propose(db, 'other');
    expect(settle(db, { live: ['u-reg'] })).toEqual([]);
  });
  it('他の PC の run が生きていれば対象にしない', () => {
    const db = seed();
    session(db, 'peer', { turns: 20 }); run(db, 'peer'); propose(db, 'peer');
    upsertShared(db, 'runs', { id: 'r-peer2', session_id: 'peer', device_id: 'd2', kind: 'resume', tmux_name: 't', pid: null, launch_params: '{}', started_at: NOW - 60 * MIN, ended_at: null, end_reason: null, heartbeat_at: NOW }, 'd2');
    recordPeers(db, { selfDeviceId: 'd', peers: [{ id: 'd2', lastSeenAt: 1_000 }], workerNow: 1_000, localNow: NOW });
    expect(settle(db)).toEqual([]);
  });
});

describe('精算の見回り', () => {
  it('killed の直後に再開したら精算しない。止まったまま 60 秒たったら 1 回だけ精算する', () => {
    const db = seed();
    session(db, 's', { turns: 20 });
    run(db, 's', { endReason: 'killed' });
    proposeSessionState(db, 'd', 's', { status: 'done', note: '済んだ', returnOn: null, source: 'in_session', now: NOW - 10 * MIN });
    let now = NOW;
    const w = new AutoDoneWatch({ candidates: () => settleCandidates(db, 'd', { liveProviderIds: new Set(), now }), mark: (id) => settleCandidate(db, 'd', id, now) !== null, now: () => now });
    expect(w.tick()).toEqual([]);
    // 30 秒後に再開した。
    now += 30_000;
    run(db, 's', { startedAt: now, endedAt: null });
    expect(w.tick()).toEqual([]);
    now += AUTO_DONE_SETTLE_MS;
    expect(w.tick()).toEqual([]);
    expect(getSessionState(db, 's')!.candidate).not.toBeNull();
  });
  it('止まったまま 60 秒たったら Done にする', () => {
    const db = seed();
    session(db, 's', { turns: 20 });
    run(db, 's', { endReason: 'exited' });
    proposeSessionState(db, 'd', 's', { status: 'done', note: '済んだ', returnOn: null, source: 'in_session', now: NOW - 10 * MIN });
    let now = NOW;
    const w = new AutoDoneWatch({ candidates: () => settleCandidates(db, 'd', { liveProviderIds: new Set(), now }), mark: (id) => settleCandidate(db, 'd', id, now) !== null, now: () => now });
    expect(w.tick()).toEqual([]);
    now += AUTO_DONE_SETTLE_MS;
    expect(w.tick()).toEqual(['s']);
    expect(getSessionState(db, 's')).toMatchObject({ status: 'done', note: '済んだ', setBy: 'import' });
    now += AUTO_DONE_SETTLE_MS;
    expect(w.tick()).toEqual([]);
  });
});
