import type { Db } from '../db/open.ts';
import { softDeleteShared, upsertShared } from '../db/shared.ts';
import type { AgentKind, TranscriptFile, TranscriptFiles } from '../agent/types.ts';
import { stmt } from './statements.ts';
import { deleteIndexed } from './write.ts';

// 会話が別の ID の本文へ移ったときの索引（docs/design.md の「保存先と読み方」）。
// Claude Code 2.1.333 は、入力欄が空のときの ← で会話を裏のプロセスへ移す。
// そのとき元の本文（A）の全文を新しい ID（B）の本文へ写し（各行の sessionId が B、sessionKind が bg）、A の末尾に continued-in の行を書く。以後の会話は B で続く。
// hangar は元の行の provider_session_id を B へつなぎ替え、別の行を作らない。A は別名（provider_session_aliases）として覚える。
// 主線の本文は、行の今の ID の本文（B）だけから読む。B は A の全文の写しなので、A の分を積むと本文、検索、使用量が二重になる。
// 別のアカウントへの写しは最後の圧縮より後だけなので、写されなかった A の前の部分を、B を先頭から読むときに一緒に積む（earlierMainOf と driver の read）。

/** 別名の表から、元の ID が指す会話の行を引く。 */
export function aliasedSessionRow(db: Db, providerSessionId: string, provider: AgentKind): { id: string; deleted_at: number | null } | undefined {
  return stmt(db, 'select s.id, s.deleted_at from provider_session_aliases a join sessions s on s.id = a.session_id where a.provider = ? and a.alias_id = ?')
    .get(provider, providerSessionId) as { id: string; deleted_at: number | null } | undefined;
}

/**
 * 本文のファイル（providerSessionId の主線）が、行の今の ID とは別の、移る前の本文か。
 * ローカルの本文は、この PC がつなぎ替えて別名を覚えたときだけそう見る。
 * ほかの PC のコピー（remote）は、別名の表がこの PC に無いので、索引した先の行の ID が本文の ID と違うことで見る（持ち主の PC のつなぎ替えが同期で到着した後）。
 */
export function isSupersededMain(db: Db, o: { sessionId: string; providerSessionId: string; provider: AgentKind; remote: boolean }): boolean {
  const row = stmt(db, 'select provider_session_id from sessions where id = ? and deleted_at is null').get(o.sessionId) as { provider_session_id: string } | undefined;
  if (!row || row.provider_session_id === o.providerSessionId) return false;
  if (o.remote) return true;
  return aliasedSessionRow(db, o.providerSessionId, o.provider)?.id === o.sessionId;
}

/**
 * 移る前の本文（path）から積んだ主線の索引を外す。外したら true を返す。
 * 主線の索引は位置ごとに消す（deleteIndexed）ので、同じ位置を新しい本文で読んでいた分も消える。その本文は版を 0 にして先頭から読み直させる。
 * 日別の使用量は、移る前の本文の分を消す。新しい本文が全文の写しを持つので、残すと二重に数える。
 * 「いま」と使用制限は主線の行のもので、新しい本文の先頭からの読み直しで書き直る。
 */
export function dropSupersededMain(db: Db, sessionId: string, filePath: string): boolean {
  stmt(db, 'delete from usage_daily where session_id = ? and file_path = ?').run(sessionId, filePath);
  const has = stmt(db, `select 1 from event_index where session_id = ? and ifnull(parent_agent, '') = ''
    and (path_id = (select p.id from event_paths p where p.path = ?) or file_path_ref = ?) limit 1`).get(sessionId, filePath, filePath);
  if (!has) return false;
  deleteIndexed(db, sessionId, '');
  stmt(db, 'delete from session_activity where session_id = ?').run(sessionId);
  stmt(db, 'delete from session_limits where session_id = ?').run(sessionId);
  stmt(db, 'update transcript_files set indexer_version = 0 where session_id = ? and agent_id is null and path <> ?').run(sessionId, filePath);
  return true;
}

/** 会話（sessionId）の行に属する主線の本文のうち、ID が providerSessionId のものの場所。無ければ null。この PC の本文を、ほかの PC のコピーより先に採る。 */
export function earlierMainOf(db: Db, sessionId: string, providerSessionId: string): string | null {
  const rows = stmt(db, 'select path from transcript_files where session_id = ? and agent_id is null order by device_id is not null, path').all(sessionId) as { path: string }[];
  return rows.find((r) => r.path.endsWith(`${providerSessionId}.jsonl`))?.path ?? null;
}

/** 移る前の本文（path）の行が、新しい本文の前の部分として索引に入っているか。新しい本文の行と一緒にあれば、そう見る。 */
export function isEarlierPart(db: Db, sessionId: string, filePath: string): boolean {
  const r = stmt(db, `select max(e.path_id = p.id) mine, max(e.path_id <> p.id) other from event_index e, event_paths p
    where p.path = ? and e.session_id = ? and ifnull(e.parent_agent, '') = ''`).get(filePath, sessionId) as { mine: number | null; other: number | null };
  return r.mine === 1 && r.other === 1;
}

/**
 * 2 つ以上の主線の本文を持つ Claude の会話を、1 度だけ先頭から読み直させる。件数を返す。
 * 0.26.1 までの版は、別のアカウントへの写しの前の部分を積んでいなかった。
 */
export const EARLIER_PART_DONE_KEY = 'earlier_part_reindexed';
export function reindexMovedOnce(db: Db): number {
  if (stmt(db, 'select 1 from settings_local where key = ?').get(EARLIER_PART_DONE_KEY)) return 0;
  const n = stmt(db, `update transcript_files set indexer_version = 0 where agent = 'claude-code' and agent_id is null
    and session_id in (select session_id from transcript_files where agent = 'claude-code' and agent_id is null group by session_id having count(*) > 1)`).run().changes;
  stmt(db, "insert into settings_local (key, value) values (?, '1') on conflict(key) do update set value = excluded.value").run(EARLIER_PART_DONE_KEY);
  return n;
}

/**
 * 写しでできた行を、利用者の情報を消さずに寄せられるか。
 * 寄せる行は論理削除するので、利用者がその行に残したもの（run、名前、状態、ピン、移した先、削除の印）があれば寄せない。
 * そのときは、つなぎ替えをやめて 2 行のまま残す（今までと同じ見え方で、情報は消えない）。
 * 自動で付くもの（索引の要約、一時フォルダの自動のミュート）は数えない。
 */
function absorbable(db: Db, id: string): boolean {
  if (stmt(db, 'select 1 from runs where session_id = ? limit 1').get(id)) return false;
  if (stmt(db, 'select 1 from session_notes where session_id = ? and deleted_at is null and name is not null').get(id)) return false;
  const st = stmt(db, 'select 1 from session_states where session_id = ? and (status is not null or pinned_at is not null or project_id is not null or trashed_at is not null)').get(id);
  return !st;
}

/**
 * 写しでできた行（other）を、つなぎ替える行（target）へ寄せる。
 * 一意の制約（provider, provider_session_id）を空けるため、行の ID を使わない値（continued:<行の id>）に替えてから論理削除する。
 * 削除の変更は、つなぎ替えの変更より先に changes へ積む。受ける PC が逆の順で当てると、一意の制約に当たって別の会話への読み替え（sync/apply.ts の settleSessionId）になる。
 * 索引と、この PC だけの集計は消し、本文のファイルは寄せる先の行で先頭から読み直させる。
 */
function absorb(db: Db, otherId: string, targetId: string, deviceId: string): void {
  stmt(db, 'update sessions set provider_session_id = ? where id = ?').run(`continued:${otherId}`, otherId);
  deleteIndexed(db, otherId);
  for (const t of ['usage_daily', 'session_stats', 'session_activity', 'session_limits', 'artifact_calls', 'agent_events']) {
    stmt(db, `delete from ${t} where session_id = ?`).run(otherId);
  }
  stmt(db, 'update transcript_files set session_id = ?, indexer_version = 0 where session_id = ?').run(targetId, otherId);
  stmt(db, 'update provider_session_aliases set session_id = ? where session_id = ?').run(targetId, otherId);
  softDeleteShared(db, 'sessions', otherId, deviceId);
}

/**
 * 会話（sessionId）を、本文の ID from から to へつなぎ替える。つなぎ替えたら true を返す。
 * 行がもう to を指していれば、別名だけを覚えて false を返す。行が from 以外を指しているときは何もしない。
 * to の行が既にあれば（新しい本文を先に索引した）、寄せられるときだけ寄せる（absorbable）。
 * sessions は同期する表なので、upsertShared で書く。ほかの PC は、行の provider_session_id が変わったことを受け取る。
 */
export function continueSession(db: Db, o: { sessionId: string; provider: AgentKind; from: string; to: string; deviceId: string }): boolean {
  const cur = stmt(db, 'select * from sessions where id = ?').get(o.sessionId) as Record<string, unknown> | undefined;
  if (!cur || cur.deleted_at != null || cur.provider !== o.provider) return false;
  if (cur.provider_session_id === o.to) {
    rememberAlias(db, o.provider, o.from, o.sessionId);
    return false;
  }
  if (cur.provider_session_id !== o.from) return false;
  const other = stmt(db, 'select id from sessions where provider = ? and provider_session_id = ?').get(o.provider, o.to) as { id: string } | undefined;
  if (other && other.id !== o.sessionId) {
    if (!absorbable(db, other.id)) return false;
    absorb(db, other.id, o.sessionId, o.deviceId);
  }
  upsertShared(db, 'sessions', { ...cur, provider_session_id: o.to }, o.deviceId);
  rememberAlias(db, o.provider, o.from, o.sessionId);
  return true;
}

/**
 * 新しい本文（file）が別のアカウントで続けるための写しなら、元の会話の行を file の ID へつなぎ替え、元の本文から積んだ主線を外す。つなぎ替えたら true。
 * 元の行が別の本文へ移った後（別のアカウントへ 2 回写した 2 つ目など）は、つなぎ替えずに別の会話として扱う。
 */
export function continueOwnerCopy(db: Db, file: TranscriptFile, reader: Pick<TranscriptFiles, 'agent' | 'ownerCopyOf'>, deviceId: string): boolean {
  const pathOf = (id: string): string | null => (stmt(db, `select t.path from transcript_files t join sessions s on s.id = t.session_id
    where s.provider = ? and s.provider_session_id = ? and s.deleted_at is null and t.agent_id is null order by t.device_id is not null limit 1`).get(reader.agent, id) as { path: string } | undefined)?.path ?? null;
  const from = reader.ownerCopyOf?.(file, pathOf) ?? null;
  const path = from === null ? null : pathOf(from);
  if (from === null || path === null) return false;
  const row = stmt(db, 'select id from sessions where provider = ? and provider_session_id = ?').get(reader.agent, from) as { id: string };
  return db.transaction(() => {
    if (!continueSession(db, { sessionId: row.id, provider: reader.agent, from, to: file.sessionId, deviceId })) return false;
    dropSupersededMain(db, row.id, path);
    return true;
  })();
}

/**
 * 移る前の ID で誤って作られた、本文の無い行を片付ける。件数を返す。
 * 0.26.1 までの版は、ほかの PC のつなぎ替えを同期で受け取っても元の ID を別名に覚えず、history.jsonl に残る元の ID から別の行を作っていた。
 * 先に、行に属する移る前の本文から、覚えていない別名を補う。
 * 行の ID（provider_session_id）は変えない。変えると、前の版の PC が history.jsonl から同じ行をまた作る。
 * run、名前、ピン、移した先、削除の印のどれかがある行は残す。
 */
export function dropMovedGhosts(db: Db, deviceId: string): number {
  const old = stmt(db, `select t.path, s.id from transcript_files t join sessions s on s.id = t.session_id
    where t.agent = 'claude-code' and t.agent_id is null and s.provider = 'claude-code' and s.deleted_at is null and instr(t.path, s.provider_session_id) = 0`).all() as { path: string; id: string }[];
  return db.transaction(() => {
    for (const f of old) {
      const id = /([0-9a-f-]{36})\.jsonl$/.exec(f.path)?.[1];
      if (id && aliasedSessionRow(db, id, 'claude-code') === undefined) rememberAlias(db, 'claude-code', id, f.id);
    }
    const ghosts = stmt(db, `select s.id from provider_session_aliases a
      join sessions s on s.provider = a.provider and s.provider_session_id = a.alias_id and s.id <> a.session_id and s.deleted_at is null
      join sessions t on t.id = a.session_id and t.deleted_at is null
      where not exists (select 1 from transcript_files f where f.session_id = s.id)
        and not exists (select 1 from agent_events e where e.session_id = s.id)
        and not exists (select 1 from runs r where r.session_id = s.id)
        and not exists (select 1 from session_notes n where n.session_id = s.id and n.deleted_at is null and n.name is not null)
        and not exists (select 1 from session_states x where x.session_id = s.id and (x.pinned_at is not null or x.project_id is not null or x.trashed_at is not null))`).all() as { id: string }[];
    for (const g of ghosts) softDeleteShared(db, 'sessions', g.id, deviceId);
    return ghosts.length;
  })();
}

/** 会話の元の ID（aliasId）を、行（sessionId）の別名として覚える。同期でつなぎ替えを受け取った PC も呼ぶ（sync/apply.ts）。 */
export function rememberAlias(db: Db, provider: AgentKind, aliasId: string, sessionId: string): void {
  stmt(db, `insert into provider_session_aliases (provider, alias_id, session_id, created_at) values (?,?,?,?)
    on conflict(provider, alias_id) do update set session_id = excluded.session_id`).run(provider, aliasId, sessionId, Date.now());
}
