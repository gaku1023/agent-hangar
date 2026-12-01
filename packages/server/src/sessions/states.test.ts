import { describe, expect, it } from 'vitest';
import { openDb } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { clearExpiredRejections, clearOnNewPrompt, confirmSessionState, settleCandidate, getSessionState, NO_STATE, proposeSessionState, rejectSessionState, setSessionState, setSessionTrashed, StateInputError } from './states.ts';

function seed() {
  const db = openDb(':memory:');
  // session_states.session_id は sessions(id) への外部キーなので、紐付ける先を実際に作っておく。
  upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: '/w', home_device: 'd' }, 'd');
  return db;
}
type Db = ReturnType<typeof seed>;
const row = (db: Db) => db.prepare('select status, note, return_on, set_by, set_at, candidate_status, candidate_note, candidate_return_on, candidate_source, candidate_at, rejected_at from session_states where session_id = ?').get('s1');
/**
 * 最後に積んだ変更の連番。書いたかどうかはこれで見る。
 * 件数では見られない。未送信の差分は同じ行ごとに 1 つへまとまる（db/shared.ts の dropUnpushed）ので、書き直しても件数は変わらない。
 */
const lastSeq = (db: Db) => (db.prepare("select max(seq) s from changes where table_name = 'session_states'").get() as { s: number | null }).s;
const paused = { status: 'paused' as const, note: '明日の朝 CPU の数字を見る', returnOn: '2026-10-02', source: 'in_session' as const };

describe('提案する', () => {
  it('提案も却下も無ければ候補を埋め、状態は書かない', () => {
    const db = seed();
    expect(getSessionState(db, 's1')).toBeNull();
    const r = proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    expect(r).toEqual({ outcome: 'proposed', state: { status: null, note: null, returnOn: null, returnTime: null, setBy: null, setAt: null, candidate: { status: 'paused', note: '明日の朝 CPU の数字を見る', returnOn: '2026-10-02', returnTime: null, source: 'in_session', at: 100, onReminder: 'notify' } } });
    expect(row(db)).toEqual({ status: null, note: null, return_on: null, set_by: null, set_at: null, candidate_status: 'paused', candidate_note: '明日の朝 CPU の数字を見る', candidate_return_on: '2026-10-02', candidate_source: 'in_session', candidate_at: 100, rejected_at: null });
    expect(lastSeq(db)).not.toBeNull();
  });
  it('提案があるところへの提案は上書きする。Done の提案は戻る日を持たない', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    const r = proposeSessionState(db, 'd', 's1', { status: 'done', note: '直して main に入れた', returnOn: '2026-10-02', source: 'post_hoc', now: 200 });
    expect(r.outcome).toBe('proposed');
    expect(r.state.candidate).toEqual({ status: 'done', note: '直して main に入れた', returnOn: null, returnTime: null, source: 'post_hoc', at: 200 });
  });
  it('状態が付いていれば、同じでも違っても提案は書かずに already_set', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 50 });
    const before = lastSeq(db);
    expect(proposeSessionState(db, 'd', 's1', { status: 'done', note: 'n', returnOn: null, source: 'in_session' }).outcome).toBe('already_set');
    const r = proposeSessionState(db, 'd', 's1', { ...paused });
    expect(r).toEqual({ outcome: 'already_set', state: expect.objectContaining({ status: 'done', candidate: null }) });
    expect(lastSeq(db)).toBe(before);
  });
  it('却下したセッションは、新しい発言まで rejected_before', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    rejectSessionState(db, 'd', 's1', 200);
    expect(proposeSessionState(db, 'd', 's1', { ...paused, now: 300 }).outcome).toBe('rejected_before');
    expect(clearOnNewPrompt(db, 'd', 's1', 400, () => null)).toBe(true);
    expect(proposeSessionState(db, 'd', 's1', { ...paused, now: 500 }).outcome).toBe('proposed');
  });
});

describe('無人で起動した run の提案', () => {
  const runAt = (db: Db, id: string, startedAt: number, params: Record<string, unknown>) =>
    upsertShared(db, 'runs', { id, session_id: 's1', device_id: 'd', kind: 'start', tmux_name: `hangar-${id}`, pid: null, launch_params: JSON.stringify(params), started_at: startedAt, ended_at: null, end_reason: null, heartbeat_at: startedAt }, 'd');
  const done = { status: 'done' as const, note: '前夜の準備が済んだ', returnOn: null, source: 'in_session' as const };

  it('予定から起動した run の中で出した提案は、あとの人の発言では消さない', () => {
    const db = seed();
    runAt(db, 'r1', 50, { projectId: 'p', launchedBy: 'schedule' });
    proposeSessionState(db, 'd', 's1', { ...done, now: 100 });
    expect(clearOnNewPrompt(db, 'd', 's1', 200, () => null)).toBe(false);
    expect(getSessionState(db, 's1')?.candidate).toMatchObject({ status: 'done', at: 100 });
  });
  it('別の会話から起動した run の提案は、普通の起動と同じく人の発言で消す', () => {
    const db = seed();
    runAt(db, 'r1', 50, { projectId: 'p', launchedBy: 'session' });
    proposeSessionState(db, 'd', 's1', { ...done, now: 100 });
    expect(clearOnNewPrompt(db, 'd', 's1', 200, () => null)).toBe(true);
  });
  it('人が起動した run の提案は、今までどおり人の発言で消す', () => {
    const db = seed();
    runAt(db, 'r1', 50, { projectId: 'p' });
    proposeSessionState(db, 'd', 's1', { ...done, now: 100 });
    expect(clearOnNewPrompt(db, 'd', 's1', 200, () => null)).toBe(true);
    expect(getSessionState(db, 's1')?.candidate ?? null).toBeNull();
  });
  it('無人の run の後に人が再開した run で出した提案は消す。見るのは提案を出した時の run', () => {
    const db = seed();
    runAt(db, 'r1', 50, { projectId: 'p', launchedBy: 'schedule' });
    runAt(db, 'r2', 300, { projectId: 'p' });
    proposeSessionState(db, 'd', 's1', { ...done, now: 400 });
    expect(clearOnNewPrompt(db, 'd', 's1', 500, () => null)).toBe(true);
  });
  it('残した提案も、新しい提案で上書きされる', () => {
    const db = seed();
    runAt(db, 'r1', 50, { projectId: 'p', launchedBy: 'schedule' });
    proposeSessionState(db, 'd', 's1', { ...done, now: 100 });
    clearOnNewPrompt(db, 'd', 's1', 200, () => null);
    expect(proposeSessionState(db, 'd', 's1', { ...paused, now: 300 }).state.candidate).toMatchObject({ status: 'paused', at: 300 });
  });
});

describe('会話で選ぶ・手で選ぶ', () => {
  it('会話で選ぶ：どれでも状態を書き、set_by を conversation にし、提案を消す', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    const s = setSessionState(db, 'd', 's1', { status: 'done', note: '直した', setBy: 'conversation', now: 150 });
    expect(s).toEqual({ status: 'done', note: '直した', returnOn: null, returnTime: null, setBy: 'conversation', setAt: 150, candidate: null });
  });
  it('手で選ぶ：Done と Archived は戻る日を持たず、Paused の戻る日は任意（2026-10-13）', () => {
    const db = seed();
    expect(setSessionState(db, 'd', 's1', { status: 'done', returnOn: '2026-10-02', setBy: 'user', now: 1 })).toMatchObject({ status: 'done', returnOn: null, setBy: 'user' });
    expect(setSessionState(db, 'd', 's1', { status: 'archived', setBy: 'user', now: 2 })).toMatchObject({ status: 'archived', returnOn: null });
    expect(setSessionState(db, 'd', 's1', { status: 'paused', note: '', returnOn: '2026-10-02', setBy: 'user', now: 3 })).toEqual({ status: 'paused', note: null, returnOn: '2026-10-02', returnTime: null, setBy: 'user', setAt: 3, candidate: null, onReminder: 'notify' });
    expect(setSessionState(db, 'd', 's1', { status: 'paused', setBy: 'user', now: 4 })).toEqual({ status: 'paused', note: null, returnOn: null, returnTime: null, setBy: 'user', setAt: 4, candidate: null, onReminder: 'notify' });
    // 時刻だけでは戻る時点にならない。
    expect(() => setSessionState(db, 'd', 's1', { status: 'paused', returnTime: '13:30', setBy: 'user' })).toThrow(new StateInputError('リマインダーの時刻は日付と一緒に指定してください'));
  });
  it('Active に戻す：状態・理由・戻る日・提案を消し、rejected_at は残す', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    rejectSessionState(db, 'd', 's1', 200);
    setSessionState(db, 'd', 's1', { status: 'paused', note: '見る', returnOn: '2026-10-02', setBy: 'user', now: 300 });
    expect(setSessionState(db, 'd', 's1', { status: null, setBy: 'user', now: 400 })).toEqual({ status: null, note: null, returnOn: null, returnTime: null, setBy: 'user', setAt: 400, candidate: null });
    expect(row(db)).toMatchObject({ rejected_at: 200, candidate_at: null });
  });
});

describe('確定と却下', () => {
  it('確定：提案の中身をコピー、日を変えればその日にする', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    const r = confirmSessionState(db, 'd', 's1', { returnOn: '2026-10-05', now: 200 });
    expect(r).toEqual({ result: 'confirmed', state: { status: 'paused', note: '明日の朝 CPU の数字を見る', returnOn: '2026-10-05', returnTime: null, setBy: 'user', setAt: 200, candidate: null, onReminder: 'notify' } });
  });
  it('Done の提案の確定は戻る日を持たない', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { status: 'done', note: '済んだ', returnOn: null, source: 'exit', now: 100 });
    expect(confirmSessionState(db, 'd', 's1', { returnOn: '2026-10-05', now: 200 }).state).toMatchObject({ status: 'done', returnOn: null, note: '済んだ' });
  });
  it('確定のときの日は検査し、誤っていれば何も書かない', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    const before = lastSeq(db);
    expect(() => confirmSessionState(db, 'd', 's1', { returnOn: '2026-02-30' })).toThrow(StateInputError);
    expect(lastSeq(db)).toBe(before);
    expect(getSessionState(db, 's1')!.candidate).not.toBeNull();
  });
  it('却下：提案を消して rejected_at を刻む', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    expect(rejectSessionState(db, 'd', 's1', 200)).toEqual({ result: 'rejected', state: { status: null, note: null, returnOn: null, returnTime: null, setBy: null, setAt: null, candidate: null } });
    expect(row(db)).toMatchObject({ candidate_at: null, candidate_status: null, rejected_at: 200 });
  });
  it('提案が無ければ、確定も却下も not_candidate で何も書かない', () => {
    const db = seed();
    expect(confirmSessionState(db, 'd', 's1')).toEqual({ result: 'not_candidate', state: NO_STATE });
    expect(rejectSessionState(db, 'd', 's1')).toEqual({ result: 'not_candidate', state: NO_STATE });
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 1 });
    const before = lastSeq(db);
    expect(confirmSessionState(db, 'd', 's1').result).toBe('not_candidate');
    expect(rejectSessionState(db, 'd', 's1').result).toBe('not_candidate');
    expect(lastSeq(db)).toBe(before);
  });
});

describe('新しい発言', () => {
  /** プロセスの起動時刻を返す偽物。引いた回数も数える。 */
  const startedAt = (t: number | null) => { const f = () => { f.calls += 1; return t; }; f.calls = 0; return f; };
  const EMPTY = { status: null, note: null, return_on: null, set_by: null, set_at: null, candidate_status: null, candidate_note: null, candidate_return_on: null, candidate_source: null, candidate_at: null, rejected_at: null };

  it('resume した後の発言（プロセスの起動が set_at より後）なら、状態を全部消して true', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'paused', note: '見る', returnOn: '2026-10-02', setBy: 'conversation', now: 100 });
    expect(clearOnNewPrompt(db, 'd', 's1', 300, startedAt(200))).toBe(true);
    expect(row(db)).toEqual(EMPTY);
    expect(getSessionState(db, 's1')).toEqual(NO_STATE);
  });
  // 実物の確かめ（2026-10-02）：会話で Paused を選んだ直後に、同じ会話で打った発言で外れていた。
  it('同じプロセスの続きの発言（プロセスの起動が set_at より前）では、状態を外さず書かない', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'paused', note: '見る', returnOn: '2026-10-02', setBy: 'conversation', now: 100 });
    const before = lastSeq(db);
    expect(clearOnNewPrompt(db, 'd', 's1', 300, startedAt(50))).toBe(false);
    expect(clearOnNewPrompt(db, 'd', 's1', 300, startedAt(100))).toBe(false);
    expect(getSessionState(db, 's1')).toMatchObject({ status: 'paused', note: '見る', setBy: 'conversation', setAt: 100 });
    expect(lastSeq(db)).toBe(before);
  });
  it('プロセスの起動時刻が取れなければ、状態を外さない', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 100 });
    expect(clearOnNewPrompt(db, 'd', 's1', 300, startedAt(null))).toBe(false);
    expect(getSessionState(db, 's1')!.status).toBe('done');
  });
  it('発言の時刻が付けた時刻と同じか前なら、プロセスを問わず外さず、起動時刻も引かない', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 100 });
    const f = startedAt(500);
    expect(clearOnNewPrompt(db, 'd', 's1', 100, f)).toBe(false);
    expect(clearOnNewPrompt(db, 'd', 's1', 99, f)).toBe(false);
    expect(getSessionState(db, 's1')!.status).toBe('done');
    expect(f.calls).toBe(0);
  });
  it('提案と却下は、プロセスを問わず、発言がそれぞれの時刻より後なら外す', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: 100 });
    expect(clearOnNewPrompt(db, 'd', 's1', 50, startedAt(null))).toBe(false);
    expect(clearOnNewPrompt(db, 'd', 's1', 150, startedAt(null))).toBe(true);
    expect(row(db)).toEqual(EMPTY);
    proposeSessionState(db, 'd', 's1', { ...paused, now: 200 });
    rejectSessionState(db, 'd', 's1', 300);
    expect(clearOnNewPrompt(db, 'd', 's1', 250, startedAt(null))).toBe(false);
    expect(clearOnNewPrompt(db, 'd', 's1', 350, startedAt(null))).toBe(true);
    expect(row(db)).toEqual(EMPTY);
  });
  // 導入時の一括 Done も同じ規則に従う。導入時に動いていた会話は、次に resume したときに外れる。
  it('一括 Done の行も、同じプロセスの続きでは外さず、resume した後の発言で外す', () => {
    const db = seed();
    db.prepare("insert into session_states (session_id, status, set_by, set_at, updated_at, origin_device) values ('s1', 'done', 'import', 1000, 0, 'import')").run();
    expect(clearOnNewPrompt(db, 'd', 's1', 2_000, startedAt(500))).toBe(false);
    expect(getSessionState(db, 's1')).toMatchObject({ status: 'done', setBy: 'import' });
    expect(clearOnNewPrompt(db, 'd', 's1', 3_000, startedAt(2_500))).toBe(true);
    expect(getSessionState(db, 's1')).toEqual(NO_STATE);
  });
  // 同期の競り合いで状態と提案を両方持つ行。続きの発言で提案だけが古くなる。
  it('状態と提案を両方持つ行に続きの発言が来たら、提案だけを外して状態は残す', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', note: '済', setBy: 'conversation', now: 100 });
    db.prepare("update session_states set candidate_status = 'paused', candidate_note = 'x', candidate_return_on = '2026-10-02', candidate_source = 'exit', candidate_at = 150, rejected_at = 120 where session_id = 's1'").run();
    expect(clearOnNewPrompt(db, 'd', 's1', 300, startedAt(50))).toBe(true);
    expect(row(db)).toEqual({ ...EMPTY, status: 'done', note: '済', set_by: 'conversation', set_at: 100 });
  });
  // Review Focus 2：発言は数が多い。状態の無いセッションで毎回書くと、D1 の無料枠を食う。
  it('行が無いか、状態も提案も却下も無ければ書かずに false', () => {
    const db = seed();
    expect(clearOnNewPrompt(db, 'd', 's1', 1_000, startedAt(500))).toBe(false);
    expect(lastSeq(db)).toBeNull();
    setSessionState(db, 'd', 's1', { status: null, setBy: 'user', now: 10 });
    const before = lastSeq(db);
    expect(clearOnNewPrompt(db, 'd', 's1', 2_000, startedAt(500))).toBe(false);
    expect(lastSeq(db)).toBe(before);
  });
});

describe('検査と読み方', () => {
  // Review Focus 4：UTF-16 の長さで数えると、絵文字 100 字で上限に当たる。
  it('理由は前後の空白と改行をたたみ、文字単位で 200 字まで', () => {
    const db = seed();
    expect(setSessionState(db, 'd', 's1', { status: 'done', note: '  一行目\n\n  二行目  ', setBy: 'user' }).note).toBe('一行目 二行目');
    expect(setSessionState(db, 'd', 's1', { status: 'done', note: '😀'.repeat(200), setBy: 'user' }).note).toBe('😀'.repeat(200));
    expect(() => setSessionState(db, 'd', 's1', { status: 'done', note: '😀'.repeat(201), setBy: 'user' })).toThrow(new StateInputError('理由は 200 字までです'));
  });
  it('requireNote を立てた確定は、根拠が空なら何も書かずに誤りにする。省けば今までどおり', () => {
    const db = seed();
    for (const note of [undefined, null, '', '   ']) {
      expect(() => setSessionState(db, 'd', 's1', { status: 'done', note, setBy: 'conversation', requireNote: true }), String(note)).toThrow(new StateInputError('理由が空です'));
    }
    expect(lastSeq(db)).toBeNull();
    expect(setSessionState(db, 'd', 's1', { status: 'done', note: '済', setBy: 'conversation', requireNote: true }).note).toBe('済');
    expect(setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', requireNote: false }).note).toBeNull();
  });
  it('Done の戻る日は捨てるが、形は先に検査する', () => {
    const db = seed();
    expect(() => setSessionState(db, 'd', 's1', { status: 'done', note: 'n', returnOn: 'garbage', setBy: 'user' })).toThrow(new StateInputError('リマインダーの日付は YYYY-MM-DD 形式の、実在する日付で指定してください'));
    expect(() => proposeSessionState(db, 'd', 's1', { status: 'done', note: 'n', returnOn: '2026-02-30', source: 'in_session' })).toThrow(StateInputError);
    expect(lastSeq(db)).toBeNull();
    expect(setSessionState(db, 'd', 's1', { status: 'done', note: 'n', returnOn: '2026-10-02', setBy: 'user' }).returnOn).toBeNull();
  });
  it('提案の根拠は 1 字以上が要る。戻る日は暦にある日だけ。どれも何も書かない', () => {
    const db = seed();
    expect(() => proposeSessionState(db, 'd', 's1', { ...paused, note: '   ' })).toThrow(new StateInputError('理由が空です'));
    expect(() => proposeSessionState(db, 'd', 's1', { ...paused, returnOn: '2026-02-30' })).toThrow(new StateInputError('リマインダーの日付は YYYY-MM-DD 形式の、実在する日付で指定してください'));
    expect(lastSeq(db)).toBeNull();
  });
  it('日付なしの Paused も提案でき、確定すると日付なしの Paused になる', () => {
    const db = seed();
    expect(proposeSessionState(db, 'd', 's1', { ...paused, returnOn: null, now: 10 }).state.candidate).toMatchObject({ status: 'paused', returnOn: null, returnTime: null });
    expect(confirmSessionState(db, 'd', 's1', { now: 20 }).state).toMatchObject({ status: 'paused', returnOn: null, returnTime: null });
  });
  it('同期で状態と提案の両方を持つ行は、状態を正として提案を出さない（書き直しはしない）', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 1 });
    db.prepare("update session_states set candidate_status = 'paused', candidate_note = 'x', candidate_return_on = '2026-10-02', candidate_source = 'exit', candidate_at = 5 where session_id = 's1'").run();
    expect(getSessionState(db, 's1')).toMatchObject({ status: 'done', candidate: null });
    expect(row(db)).toMatchObject({ candidate_at: 5 });
  });
  // Ruling D：画面に出る提案と、確定・却下できる提案を同じ判定にする。
  it('状態と提案が両方ある行は、確定も却下も not_candidate（見えない提案は操作できない）', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 1 });
    db.prepare("update session_states set candidate_status = 'paused', candidate_note = 'x', candidate_return_on = '2026-10-02', candidate_source = 'exit', candidate_at = 5 where session_id = 's1'").run();
    const before = lastSeq(db);
    expect(confirmSessionState(db, 'd', 's1').result).toBe('not_candidate');
    expect(rejectSessionState(db, 'd', 's1').result).toBe('not_candidate');
    expect(lastSeq(db)).toBe(before);
  });
  it('論理削除した行は無いものとして読む', () => {
    const db = seed();
    setSessionState(db, 'd', 's1', { status: 'done', setBy: 'user', now: 1 });
    db.prepare("update session_states set deleted_at = 9 where session_id = 's1'").run();
    expect(getSessionState(db, 's1')).toBeNull();
  });
});

describe('戻る時刻', () => {
  const timeRow = (db: Db) => db.prepare('select return_on, return_time, candidate_return_on, candidate_return_time from session_states where session_id = ?').get('s1');
  it('Paused に時刻を添えると、日付とは別の列に残る。省けば null のまま', () => {
    const db = seed();
    expect(setSessionState(db, 'd', 's1', { status: 'paused', returnOn: '2026-10-05', returnTime: '13:30', setBy: 'user', now: 100 })).toMatchObject({ status: 'paused', returnOn: '2026-10-05', returnTime: '13:30' });
    expect(timeRow(db)).toEqual({ return_on: '2026-10-05', return_time: '13:30', candidate_return_on: null, candidate_return_time: null });
    // 時刻を省いて付け直すと、前の時刻は残らない。
    expect(setSessionState(db, 'd', 's1', { status: 'paused', returnOn: '2026-10-06', setBy: 'user', now: 200 })).toMatchObject({ returnOn: '2026-10-06', returnTime: null });
    expect(timeRow(db)).toMatchObject({ return_on: '2026-10-06', return_time: null });
  });
  it('00:00〜23:59 の外や形の違う時刻は、何が悪いかを言って何も書かない', () => {
    const db = seed();
    for (const t of ['25:00', '24:00', '12:60', '9:05', '13時半']) {
      expect(() => setSessionState(db, 'd', 's1', { status: 'paused', returnOn: '2026-10-05', returnTime: t, setBy: 'user' }), t).toThrow(new StateInputError(`リマインダーの時刻は HH:MM 形式の 00:00〜23:59 で指定してください（${t}）`));
    }
    expect(getSessionState(db, 's1')).toBeNull();
  });
  it('Done と Archived は時刻を捨てるが、形は先に検査する', () => {
    const db = seed();
    expect(setSessionState(db, 'd', 's1', { status: 'done', returnOn: '2026-10-05', returnTime: '13:30', setBy: 'user' })).toMatchObject({ status: 'done', returnOn: null, returnTime: null });
    expect(() => setSessionState(db, 'd', 's1', { status: 'archived', returnTime: '25:00', setBy: 'user' })).toThrow(StateInputError);
  });
  it('提案も時刻を持ち、確定で状態へ写る', () => {
    const db = seed();
    expect(proposeSessionState(db, 'd', 's1', { ...paused, returnOn: '2026-10-05', returnTime: '13:30', now: 100 }).state.candidate).toMatchObject({ returnOn: '2026-10-05', returnTime: '13:30' });
    expect(timeRow(db)).toEqual({ return_on: null, return_time: null, candidate_return_on: '2026-10-05', candidate_return_time: '13:30' });
    expect(confirmSessionState(db, 'd', 's1', { now: 200 }).state).toMatchObject({ status: 'paused', returnOn: '2026-10-05', returnTime: '13:30', candidate: null });
    expect(timeRow(db)).toEqual({ return_on: '2026-10-05', return_time: '13:30', candidate_return_on: null, candidate_return_time: null });
  });
  it('確定で日を変えたら、時刻は渡したものにする（渡さなければ時刻なし）', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, returnOn: '2026-10-05', returnTime: '13:30', now: 100 });
    expect(confirmSessionState(db, 'd', 's1', { returnOn: '2026-10-06', now: 200 }).state).toMatchObject({ returnOn: '2026-10-06', returnTime: null });
    const db2 = seed();
    proposeSessionState(db2, 'd', 's1', { ...paused, returnOn: '2026-10-05', returnTime: '13:30', now: 100 });
    expect(confirmSessionState(db2, 'd', 's1', { returnOn: '2026-10-06', returnTime: '21:50', now: 200 }).state).toMatchObject({ returnOn: '2026-10-06', returnTime: '21:50' });
  });
  it('時刻を過ぎた提案も確定できる（過去かどうかはここでは見ない）', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, returnOn: '2020-01-01', returnTime: '00:00', now: 100 });
    expect(confirmSessionState(db, 'd', 's1').result).toBe('confirmed');
  });
});

// 止まったときの精算（2026-11-30 の決定）。提案の期限（7 日）は廃止した。
describe('止まったときの精算', () => {
  const DAY = 86_400_000;
  // この PC の暦で 2026-10-01 の正午。戻る日の比べはこの PC の暦で行う。
  const T0 = new Date(2026, 9, 1, 12, 0).getTime();
  const done = { status: 'done' as const, note: '頼まれた 2 ファイルを直した', returnOn: null, source: 'in_session' as const };
  it('Done の提案は、提案の理由のまま Done にし、自動の印（set_by は import）を付ける', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...done, now: T0 });
    expect(settleCandidate(db, 'd', 's1', T0 + 90_000)).toBe('done');
    expect(getSessionState(db, 's1')).toEqual({ status: 'done', note: '頼まれた 2 ファイルを直した', returnOn: null, returnTime: null, setBy: 'import', setAt: T0 + 90_000, candidate: null });
  });
  it('リマインダーの日付が今日以降の Paused の提案は、日付と時刻のまま Paused にする', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, returnTime: '09:30', now: T0 });
    expect(settleCandidate(db, 'd', 's1', T0 + 90_000)).toBe('paused');
    expect(getSessionState(db, 's1')).toEqual({ status: 'paused', note: paused.note, returnOn: '2026-10-02', returnTime: '09:30', setBy: 'import', setAt: T0 + 90_000, candidate: null, onReminder: 'resume' });
    const db2 = seed();
    proposeSessionState(db2, 'd', 's1', { ...paused, returnOn: '2026-10-01', now: T0 });
    expect(settleCandidate(db2, 'd', 's1', T0 + 90_000)).toBe('paused');
  });
  it('リマインダーの日付が過ぎた、または日付の無い Paused の提案は、提案を消すだけで却下の印は付けない', () => {
    const db = seed();
    proposeSessionState(db, 'd', 's1', { ...paused, now: T0 });
    expect(settleCandidate(db, 'd', 's1', T0 + 2 * DAY)).toBe('dropped');
    expect(row(db)).toMatchObject({ status: null, candidate_at: null, candidate_status: null, rejected_at: null });
    const db2 = seed();
    proposeSessionState(db2, 'd', 's1', { ...paused, returnOn: null, now: T0 });
    expect(settleCandidate(db2, 'd', 's1', T0 + 90_000)).toBe('dropped');
    expect(row(db2)).toMatchObject({ status: null, candidate_at: null, rejected_at: null });
  });
  it('提案が無い、状態が付いているものは書かない', () => {
    const db = seed();
    expect(settleCandidate(db, 'd', 's1', T0)).toBeNull();
    proposeSessionState(db, 'd', 's1', { ...done, now: T0 });
    setSessionState(db, 'd', 's1', { status: 'archived', setBy: 'user', now: T0 + 1 });
    const before = lastSeq(db);
    expect(settleCandidate(db, 'd', 's1', T0 + 90_000)).toBeNull();
    expect(lastSeq(db)).toBe(before);
  });
});

// 廃止した期限で付いた却下の印（2026-11-30）。最後の動きから 7 日以上たって付いた印は、期限で付いたものとみなして外す。
describe('期限で付いた却下の印の解除', () => {
  const DAY = 86_400_000;
  const T0 = 1_000_000_000_000;
  it('最後の動きから 7 日以上たって付いた印だけを外し、1 回だけ行う', () => {
    const db = seed();
    upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: '/w', home_device: 'd', last_activity_at: T0 }, 'd');
    upsertShared(db, 'sessions', { id: 's2', provider: 'claude-code', provider_session_id: 'u2', cwd: '/w', home_device: 'd', last_activity_at: T0 }, 'd');
    upsertShared(db, 'sessions', { id: 's3', provider: 'claude-code', provider_session_id: 'u3', cwd: '/w', home_device: 'other', last_activity_at: T0 }, 'other');
    for (const id of ['s1', 's2', 's3']) proposeSessionState(db, 'd', id, { ...paused, now: T0 });
    // s1 は期限（7 日）で付いた印、s2 は利用者が 1 日後に付けた印、s3 はほかの PC の会話。
    rejectSessionState(db, 'd', 's1', T0 + 7 * DAY + 15_000);
    rejectSessionState(db, 'd', 's2', T0 + DAY);
    rejectSessionState(db, 'd', 's3', T0 + 8 * DAY);
    expect(clearExpiredRejections(db, 'd')).toEqual(['s1']);
    const rej = (id: string) => (db.prepare('select rejected_at r from session_states where session_id = ?').get(id) as { r: number | null }).r;
    expect([rej('s1'), rej('s2'), rej('s3')]).toEqual([null, T0 + DAY, T0 + 8 * DAY]);
    // 済んだ印を残し、2 回目は何もしない（以後の本物の却下を外さない）。
    proposeSessionState(db, 'd', 's1', { ...paused, now: T0 + 20 * DAY });
    expect(rejectSessionState(db, 'd', 's1', T0 + 20 * DAY + 1).result).toBe('rejected');
    expect(clearExpiredRejections(db, 'd')).toEqual([]);
    expect(rej('s1')).toBe(T0 + 20 * DAY + 1);
  });
});

// 削除の印と復元（sessions/trash.ts）。クラウドは行ごとの後勝ち（packages/cloud/src/changes.ts）なので、ローカルの行より必ず新しい時刻で書く。
describe('削除の印と復元の時刻', () => {
  const stateRow = (db: Db) => db.prepare("select trashed_at, restored_at, updated_at from session_states where session_id = 's1'").get() as { trashed_at: number | null; restored_at: number | null; updated_at: number };
  it('印を書いた PC の時計が進んでいても、復元の行はローカルの行より新しい updated_at で書く', () => {
    const db = seed();
    const future = Date.now() + 3_600_000;
    upsertShared(db, 'session_states', { session_id: 's1', trashed_at: future }, 'other', 'session_id', future);
    setSessionTrashed(db, 'd', 's1', null, Date.now());
    const r = stateRow(db);
    expect(r.trashed_at).toBeNull();
    expect(r.restored_at).toBeGreaterThan(future);
    expect(r.updated_at).toBeGreaterThan(future);
  });
  it('印の行も、ローカルの行より新しい updated_at で書き、印は前の復元より後にする', () => {
    const db = seed();
    const future = Date.now() + 3_600_000;
    upsertShared(db, 'session_states', { session_id: 's1', trashed_at: null, restored_at: future }, 'other', 'session_id', future);
    const now = Date.now();
    setSessionTrashed(db, 'd', 's1', now, now);
    const r = stateRow(db);
    expect(r.updated_at).toBeGreaterThan(future);
    expect(r.trashed_at).toBeGreaterThan(future);
  });
});
