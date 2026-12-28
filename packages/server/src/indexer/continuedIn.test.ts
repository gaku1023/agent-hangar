import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { listSessions } from '../db/queries.ts';
import { setSessionName } from '../sessions/notes.ts';
import type { TranscriptFile } from '../agent/types.ts';
import { indexFile } from '../../test/claudeIndex.ts';
import { openFsBody, readFilePage } from '../transcript/filePage.ts';
import { normalizeRecord } from '../provider/claude-code/transcript/normalize.ts';
import { dropMovedGhosts, reindexMovedOnce } from './continuedIn.ts';
import { forgetTranscriptFile } from './indexFile.ts';
import { ensureSession, findSession } from './write.ts';

// 会話が裏のプロセスへ移ったとき（Claude Code 2.1.333 の ←）の索引。
// Claude Code は元の本文（A）を新しい ID（B）の本文に写し、A の末尾に continued-in の行を書く。以後の会話は B で続く。
// hangar は元の行を B につなぎ替え、別の行を作らない。

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const C = 'cccccccc-0000-4000-8000-00000000000c';
const CWD = '/Users/me/workspace/cont';
const DEV = 'dev-1';
const PROMPT = '裏へ移す前の依頼の文';

let dir: string;
let db: Db;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-continued-'));
  fs.mkdirSync(path.join(dir, 'projects', '-Users-me-workspace-cont'), { recursive: true });
  db = openDb(':memory:');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const fileOf = (id: string, deviceId: string | null = null): TranscriptFile =>
  ({ path: path.join(dir, deviceId ? `remote-${deviceId}` : 'projects/-Users-me-workspace-cont', `${id}.jsonl`), sessionId: id, agentId: null, deviceId });
const user = (sid: string, uuid: string, text: string, ts: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts, cwd: CWD, sessionId: sid, ...extra });
const reply = (sid: string, uuid: string, text: string, ts: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'assistant', message: { role: 'assistant', model: 'claude-fable-5-1', content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 10 } }, uuid, timestamp: ts, cwd: CWD, sessionId: sid, ...extra });
const title = (sid: string) => ({ type: 'custom-title', customTitle: 'continued-work', sessionId: sid });
const write = (f: TranscriptFile, recs: unknown[]) => { fs.mkdirSync(path.dirname(f.path), { recursive: true }); fs.writeFileSync(f.path, recs.map((r) => JSON.stringify(r) + '\n').join('')); };
const append = (f: TranscriptFile, ...recs: unknown[]) => { for (const r of recs) fs.appendFileSync(f.path, JSON.stringify(r) + '\n'); };

/** 元の本文。依頼と返答と題名。 */
const original = (sid = A) => [user(sid, 'u1', PROMPT, '2026-12-01T10:00:00.000Z'), reply(sid, 'a1', '返答の一', '2026-12-01T10:00:05.000Z'), title(sid)];
/** 裏へ移した本文。元の全文の写し（各行の sessionId が新しい ID、sessionKind が bg）と、その後の続き。 */
const copied = () => [
  ...original(B).map((r) => ({ ...r, sessionKind: 'bg' })),
  user(B, 'u2', '裏で続けた依頼', '2026-12-01T10:05:00.000Z', { sessionKind: 'bg' }),
  reply(B, 'a2', '返答の二', '2026-12-01T10:05:05.000Z', { sessionKind: 'bg' }),
];
const continuedIn = () => ({ type: 'continued-in', timestamp: '2026-12-01T10:04:00.000Z', sessionId: A, continuedInSessionId: B });

const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { c: number }).c;
const liveRows = () => db.prepare('select id, provider_session_id from sessions where deleted_at is null').all() as { id: string; provider_session_id: string }[];
const promptHits = (sessionId: string) => count('select count(*) c from event_fts where session_id = ? and text match ?', sessionId, `"${PROMPT}"`);
const mainRows = (sessionId: string) => count("select count(*) c from event_index where session_id = ? and ifnull(parent_agent, '') = ''", sessionId);
const usageFiles = (sessionId: string) => (db.prepare('select file_path, sum(input_tokens) i from usage_daily where session_id = ? group by file_path').all(sessionId) as { file_path: string; i: number }[]);
const tfOf = (p: string) => db.prepare('select session_id, indexer_version from transcript_files where path = ?').get(p) as { session_id: string; indexer_version: number } | undefined;
/** 本文の書き足しとして、更新時刻を進める。同じミリ秒の書き直しは変化に数えられないため。 */
const bump = (f: TranscriptFile) => { const t = new Date(Date.now() + 5000); fs.utimesSync(f.path, t, t); };

describe('continued-in（会話が裏のプロセスへ移った）', () => {
  it('元の本文が先なら、元の行を新しい ID につなぎ替え、新しい本文をその行に積む。本文・検索・使用量は二重にしない', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, original());
    const first = indexFile(db, a, { deviceId: DEV });
    const sid = first.sessionId;

    write(b, copied());
    append(a, continuedIn());
    bump(a);
    const r = indexFile(db, a, { deviceId: DEV });
    expect(r.sessionId).toBe(sid);
    expect(r.rekeyed).toBe(true);
    expect(liveRows()).toEqual([{ id: sid, provider_session_id: B }]);
    // 元の本文の分は、全文の写しを持つ新しい本文で読み直すので、ここで外す。
    expect(mainRows(sid)).toBe(0);
    expect(usageFiles(sid)).toEqual([]);

    const rb = indexFile(db, b, { deviceId: DEV });
    expect(rb.sessionId).toBe(sid);
    expect(liveRows()).toEqual([{ id: sid, provider_session_id: B }]);
    expect(promptHits(sid)).toBe(1);
    expect(usageFiles(sid)).toEqual([{ file_path: b.path, i: 200 }]);
    expect((db.prepare('select turns from session_stats where session_id = ?').get(sid) as { turns: number }).turns).toBe(2);

    // 元の本文がもう一度動いても、行を作らず、本文も積まない。
    append(a, { type: 'last-prompt', lastPrompt: 'x', sessionId: A });
    bump(a);
    const again = indexFile(db, a, { deviceId: DEV });
    expect(again.sessionId).toBe(sid);
    expect(promptHits(sid)).toBe(1);
    expect(liveRows()).toHaveLength(1);

    // 元の ID は別名として覚える。history.jsonl だけの登録（ensureSession）や、元の ID での再開（findSession）も同じ行に当たる。
    expect(ensureSession(db, A, CWD, DEV)).toBe(sid);
    expect(findSession(db, A)).toBe(sid);
    expect(findSession(db, B)).toBe(sid);

    const listed = listSessions(db, []).filter((s) => s.providerSessionId === B || s.providerSessionId === A);
    expect(listed.map((s) => s.id)).toEqual([sid]);
  });

  it('新しい本文が先に索引されていたら、写しでできた行を論理削除して元の行へ寄せる', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, original());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, copied());
    const copyRow = indexFile(db, b, { deviceId: DEV }).sessionId;
    expect(copyRow).not.toBe(sid);
    expect(liveRows()).toHaveLength(2);

    append(a, continuedIn());
    bump(a);
    const r = indexFile(db, a, { deviceId: DEV });
    expect(r.rekeyed).toBe(true);
    expect(liveRows()).toEqual([{ id: sid, provider_session_id: B }]);
    const gone = db.prepare('select deleted_at, provider_session_id from sessions where id = ?').get(copyRow) as { deleted_at: number | null; provider_session_id: string };
    expect(gone.deleted_at).not.toBeNull();
    expect(gone.provider_session_id).not.toBe(B);
    // 寄せた行の索引と使用量は消し、新しい本文は元の行で先頭から読み直させる。
    expect(mainRows(copyRow)).toBe(0);
    expect(usageFiles(copyRow)).toEqual([]);
    expect(tfOf(b.path)).toEqual({ session_id: sid, indexer_version: 0 });

    indexFile(db, b, { deviceId: DEV });
    expect(promptHits(sid)).toBe(1);
    expect(usageFiles(sid)).toEqual([{ file_path: b.path, i: 200 }]);
    // 同期で送る変更は、写しの行の削除が先、つなぎ替えが後。逆だと、受けた PC で一意の制約に当たり、別の会話へ読み替えてしまう。
    const order = db.prepare("select row_id from changes where table_name = 'sessions' order by seq").all() as { row_id: string }[];
    expect(order.map((o) => o.row_id).slice(-2)).toEqual([copyRow, sid]);
  });

  it('写しでできた行に利用者が名前を付けていたら、寄せずに両方を残す', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, original());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, copied());
    const copyRow = indexFile(db, b, { deviceId: DEV }).sessionId;
    setSessionName(db, DEV, copyRow, '裏の会話');

    append(a, continuedIn());
    bump(a);
    const r = indexFile(db, a, { deviceId: DEV });
    expect(r.rekeyed).toBeFalsy();
    expect(liveRows().sort((x, y) => x.provider_session_id.localeCompare(y.provider_session_id))).toEqual([
      { id: sid, provider_session_id: A }, { id: copyRow, provider_session_id: B },
    ]);
    expect(promptHits(sid)).toBe(1);
  });

  it('ほかの PC のコピーでは行を書き換えず、同期で行が新しい ID になったら元の本文のコピーを外す', () => {
    const a = fileOf(A, 'dev-2'); const b = fileOf(B, 'dev-2');
    upsertShared(db, 'sessions', { id: 'S1', provider: 'claude-code', provider_session_id: A, cwd: CWD, home_device: 'dev-2' }, 'dev-2');
    write(a, [...original(), continuedIn()]);
    indexFile(db, a, { deviceId: DEV, remote: true });
    // コピーからはつなぎ替えない（行を書くのは本文の持ち主の PC）。
    expect(liveRows()).toEqual([{ id: 'S1', provider_session_id: A }]);
    expect(promptHits('S1')).toBe(1);

    // 持ち主の PC のつなぎ替えが同期で到着した。
    upsertShared(db, 'sessions', { id: 'S1', provider: 'claude-code', provider_session_id: B, cwd: CWD, home_device: 'dev-2' }, 'dev-2');
    write(b, copied());
    bump(a);
    indexFile(db, a, { deviceId: DEV, remote: true });
    expect(mainRows('S1')).toBe(0);
    indexFile(db, b, { deviceId: DEV, remote: true });
    expect(promptHits('S1')).toBe(1);
    expect(liveRows()).toEqual([{ id: 'S1', provider_session_id: B }]);
  });

  it('ほかの PC で、写しのコピーが寄せられて消えた行を指していたら、つなぎ替えた行で読み直す', () => {
    const b = fileOf(B, 'dev-2');
    upsertShared(db, 'sessions', { id: 'S1', provider: 'claude-code', provider_session_id: A, cwd: CWD, home_device: 'dev-2' }, 'dev-2');
    upsertShared(db, 'sessions', { id: 'R1', provider: 'claude-code', provider_session_id: B, cwd: CWD, home_device: 'dev-2' }, 'dev-2');
    write(b, copied());
    indexFile(db, b, { deviceId: DEV, remote: true });
    expect(promptHits('R1')).toBe(1);

    // 持ち主の PC が写しの行を寄せた（削除が先、つなぎ替えが後）。
    db.prepare("update sessions set provider_session_id = 'continued:R1', deleted_at = 1 where id = 'R1'").run();
    upsertShared(db, 'sessions', { id: 'S1', provider: 'claude-code', provider_session_id: B, cwd: CWD, home_device: 'dev-2' }, 'dev-2');
    const r = indexFile(db, b, { deviceId: DEV, remote: true });
    expect(r.sessionId).toBe('S1');
    expect(promptHits('S1')).toBe(1);
    expect(promptHits('R1')).toBe(0);
  });
});

// 別のアカウントで再開して「Copy to … and continue」を選ぶと、Claude Code は会話を新しい ID の本文へ写す。元の本文には何も書かない。
describe('別のアカウントへの写し', () => {
  const owner = (sid: string, accountUuid: string) => ({ type: 'session-owner', accountUuid, organizationUuid: 'org', via: 'login', sessionId: sid });
  const source = () => [owner(A, 'acct-1'), ...original()];
  /** 圧縮より後だけの写しと、自動で付く名前。 */
  const copy = (accountUuid: string) => [
    owner(B, accountUuid),
    user(B, 'u9', '圧縮の後の依頼', '2026-12-01T11:00:00.000Z', { forkedFrom: { sessionId: A, messageUuid: 'u9' } }),
    reply(B, 'a9', '返答の九', '2026-12-01T11:00:05.000Z', { forkedFrom: { sessionId: A, messageUuid: 'a9' } }),
    { type: 'custom-title', customTitle: '圧縮の後の依頼 (Branch)', sessionId: B },
  ];

  it('新しい行を作らずに元の行へつなぎ、名前と始まりの事実を残す', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, source());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, copy('acct-2'));
    const r = indexFile(db, b, { deviceId: DEV });
    expect(r).toMatchObject({ sessionId: sid, rekeyed: true });
    expect(liveRows()).toEqual([{ id: sid, provider_session_id: B }]);
    // 別の行を一度も作らない（作ると、ほかの PC へ配られて分かれたまま残る）。
    expect(count('select count(*) c from sessions')).toBe(1);
    expect(count("select count(distinct row_id) c from changes where table_name = 'sessions'")).toBe(1);
    expect(db.prepare('select custom_title, first_prompt, started_at from sessions where id = ?').get(sid)).toEqual({ custom_title: 'continued-work', first_prompt: PROMPT, started_at: Date.parse('2026-12-01T10:00:00.000Z') });
    expect(usageFiles(sid)).toEqual([{ file_path: b.path, i: 100 }]);
    // 元の本文を後で読んでも、行も主線も増えない。
    append(a, { type: 'last-prompt', lastPrompt: 'x', sessionId: A });
    bump(a);
    expect(indexFile(db, a, { deviceId: DEV }).sessionId).toBe(sid);
    expect(liveRows()).toHaveLength(1);
  });

  /** 圧縮より前（u1、a1）と後（u9、a9）を持つ元の本文。a1 は圧縮の後にも写される。 */
  const compacted = () => [...source(), user(A, 'u9', '圧縮の後の依頼', '2026-12-01T11:00:00.000Z'), reply(A, 'a9', '返答の九', '2026-12-01T11:00:05.000Z')];
  const texts = (sid: string) => readFilePage(db, sid, {}, { normalize: normalizeRecord, open: openFsBody }).events.flatMap((e) => (e.kind === 'user' || e.kind === 'assistant' ? [e.text] : []));
  const ALL = [PROMPT, '返答の一', '圧縮の後の依頼', '返答の九'];

  it('写されなかった前の部分を元の本文から足し、1 つの会話として読める。使用量は二重にしない', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, compacted());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, copy('acct-2'));
    indexFile(db, b, { deviceId: DEV });
    expect(texts(sid)).toEqual(ALL);
    expect(promptHits(sid)).toBe(1);
    expect(usageFiles(sid)).toEqual([{ file_path: b.path, i: 200 }]);
    expect(db.prepare('select turns from session_stats where session_id = ?').get(sid)).toEqual({ turns: 2 });
    // 続きを読んでも、元の本文が動いても、前の部分は残る。
    append(b, user(B, 'u10', '続きの依頼', '2026-12-01T12:00:00.000Z'));
    bump(b);
    indexFile(db, b, { deviceId: DEV });
    append(a, { type: 'last-prompt', lastPrompt: 'x', sessionId: A });
    bump(a);
    expect(indexFile(db, a, { deviceId: DEV }).changed).toBe(false);
    expect(texts(sid)).toEqual([...ALL, '続きの依頼']);
    expect(tfOf(b.path)?.indexer_version).not.toBe(0);
  });

  it('圧縮の境目より前の行も写されていれば、写しの側だけを積む', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, compacted());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, [...copy('acct-2'), reply(B, 'a1', '返答の一', '2026-12-01T10:00:05.000Z', { forkedFrom: { sessionId: A, messageUuid: 'a1' } })]);
    indexFile(db, b, { deviceId: DEV });
    expect(texts(sid)).toEqual([PROMPT, '圧縮の後の依頼', '返答の九', '返答の一']);
  });

  it('2 回写した会話は、最初の本文までたどる', () => {
    const a = fileOf(A); const b = fileOf(B); const c = fileOf(C);
    write(a, compacted());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, [...copy('acct-2'), user(B, 'u10', '二度目の圧縮の後', '2026-12-01T12:00:00.000Z')]);
    indexFile(db, b, { deviceId: DEV });
    write(c, [owner(C, 'acct-3'), user(C, 'u10', '二度目の圧縮の後', '2026-12-01T12:00:00.000Z', { forkedFrom: { sessionId: B, messageUuid: 'u10' } })]);
    expect(indexFile(db, c, { deviceId: DEV }).sessionId).toBe(sid);
    expect(texts(sid)).toEqual([...ALL, '二度目の圧縮の後']);
  });

  it('ほかの PC のコピーでも前の部分を足す。前の版の索引は 1 度だけ読み直し、どちらの順で読んでも同じになる', () => {
    const a = fileOf(A, 'dev-2'); const b = fileOf(B, 'dev-2');
    upsertShared(db, 'sessions', { id: 's9', provider: 'claude-code', provider_session_id: A, cwd: CWD, home_device: 'dev-2' }, 'dev-2');
    write(a, compacted());
    indexFile(db, a, { deviceId: DEV, remote: true });
    // 持ち主の PC のつなぎ替えが同期で到着した。
    db.prepare("update sessions set provider_session_id = ? where id = 's9'").run(B);
    write(b, copy('acct-2'));
    indexFile(db, b, { deviceId: DEV, remote: true });
    expect(texts('s9')).toEqual(ALL);
    expect(usageFiles('s9')).toEqual([{ file_path: b.path, i: 200 }]);
    for (const order of [[a, b], [b, a]]) {
      db.prepare('delete from settings_local').run();
      expect(reindexMovedOnce(db)).toBe(2);
      expect(reindexMovedOnce(db)).toBe(0);
      for (const f of order) indexFile(db, f, { deviceId: DEV, remote: true });
      expect(texts('s9')).toEqual(ALL);
      expect(usageFiles('s9')).toEqual([{ file_path: b.path, i: 200 }]);
    }
  });

  it('元の本文が索引から外れて戻ったら、写しを読み直して前の部分を足す', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, compacted());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, copy('acct-2'));
    indexFile(db, b, { deviceId: DEV });
    forgetTranscriptFile(db, a.path);
    indexFile(db, b, { deviceId: DEV });
    expect(texts(sid)).toEqual(ALL.slice(2));
    indexFile(db, a, { deviceId: DEV });
    indexFile(db, b, { deviceId: DEV });
    expect(texts(sid)).toEqual(ALL);
  });

  it('移る前の ID で作られた本文の無い行を片付け、もう作らない。利用者の情報がある行は残す', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, source());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, copy('acct-2'));
    indexFile(db, b, { deviceId: DEV });
    // 別名を覚えない前の版の PC が、history.jsonl から元の ID の行を作った。
    db.prepare('delete from provider_session_aliases').run();
    const ghost = ensureSession(db, A, CWD, 'dev-2');
    expect(ghost).not.toBe(sid);
    setSessionName(db, DEV, ghost, '名前を付けた');
    expect(dropMovedGhosts(db, DEV)).toBe(0);
    db.prepare('delete from session_notes').run();
    expect(dropMovedGhosts(db, DEV)).toBe(1);
    expect(liveRows()).toEqual([{ id: sid, provider_session_id: B }]);
    expect(db.prepare('select provider_session_id p from sessions where id = ?').get(ghost)).toEqual({ p: A });
    expect(ensureSession(db, A, CWD, DEV)).toBe(sid);
    expect(dropMovedGhosts(db, DEV)).toBe(0);
  });

  it('同じアカウントの写し（/branch）は、別の会話のままにする', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, source());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, copy('acct-1'));
    const r = indexFile(db, b, { deviceId: DEV });
    expect(r.sessionId).not.toBe(sid);
    expect(liveRows()).toHaveLength(2);
    expect(db.prepare('select custom_title t from sessions where id = ?').get(r.sessionId)).toEqual({ t: '圧縮の後の依頼 (Branch)' });
  });

  it('前の版が名前にした「… (Branch)」は、読み直したときに外す', () => {
    const a = fileOf(A); const b = fileOf(B);
    write(a, source());
    const sid = indexFile(db, a, { deviceId: DEV }).sessionId;
    write(b, copy('acct-2'));
    indexFile(db, b, { deviceId: DEV });
    db.prepare("update sessions set custom_title = '圧縮の後の依頼 (Branch)' where id = ?").run(sid);
    append(b, { type: 'custom-title', customTitle: '圧縮の後の依頼 (Branch)', sessionId: B });
    bump(b);
    indexFile(db, b, { deviceId: DEV });
    expect(db.prepare('select custom_title t from sessions where id = ?').get(sid)).toEqual({ t: null });
  });
});
