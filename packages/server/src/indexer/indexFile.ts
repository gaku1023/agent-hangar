import fs from 'node:fs';
import type { Db } from '../db/open.ts';
import type { TranscriptFile, TranscriptFiles } from '../agent/types.ts';
import { stmt } from './statements.ts';
import { deleteIndexed, sessionRow, skipWrite, writeBatch, type ProcessStartOf, type SessionRow } from './write.ts';
import { continueOwnerCopy, continueSession, dropSupersededMain, earlierMainOf, isEarlierPart, isSupersededMain } from './continuedIn.ts';

// 本文をファイルに持つエージェント（Claude）の索引。どこまで読んだか（transcript_files）を持ち、続きを driver に読ませて indexer/write.ts で書く。
// ファイルを読んで束にするのは driver の側（TranscriptFiles.read、Claude は provider/claude-code/transcript/batch.ts）である。

export const INDEXER_VERSION = 1;

/**
 * remote が true なら他端末から取得したコピーである。sessions と session_summaries には書かない。
 * reader は本文を束にする口で、索引（indexer/service.ts）はエージェントのトランスクリプトの面をそのまま渡す。
 * stat は呼び手が直前に取ったファイルの大きさと更新時刻である。渡せば、ここでもう一度 statSync しない。
 */
export type IndexFileOptions = {
  deviceId: string; reader: Pick<TranscriptFiles, 'agent' | 'read' | 'ownerCopyOf'>;
  indexerVersion?: number; cwdFallback?: string; remote?: boolean; processStartOf?: ProcessStartOf; stat?: FileStat;
};
/** ファイルの大きさと更新時刻。fs.Stats をそのまま渡してよい。 */
export type FileStat = { size: number; mtimeMs: number };
/** rekeyed は、本文の continued-in を読んで会話の行を新しい ID へつなぎ替えたこと。新しい本文を早く読ませるため、呼び手は全件走査を頼む。 */
export type IndexFileResult = { sessionId: string; providerSessionId: string; appended: number; changed: boolean; badLines: number; artifactIds: string[]; skipped: boolean; rekeyed?: boolean };

type TfRow = { path: string; session_id: string; agent_id: string | null; size: number; mtime: number; indexed_bytes: number; indexer_version: number };

/**
 * 先頭からの索引が抜けたファイルを、先頭から読み直させる（版を 0 にする）。直した件数を返す。
 * 前の版の forgetTranscriptFile は、移った先のパスの索引まで消して読み進めた位置だけを残した。そのファイルは続きしか積まれていない。
 * 索引がある（読めた行がある）のに先頭の行の索引が無いものを壊れたと見る。起動のたびに呼んでも、揃ったものには触らない。
 */
export function markTruncatedForReindex(db: Db): number {
  return stmt(db, `update transcript_files set indexer_version = 0
    where indexer_version <> 0
      and exists (select 1 from event_index e where e.session_id = transcript_files.session_id and ifnull(e.parent_agent, '') = ifnull(transcript_files.agent_id, '') and (e.path_id = (select p.id from event_paths p where p.path = transcript_files.path) or e.file_path_ref = transcript_files.path))
      and not exists (select 1 from event_index e where e.session_id = transcript_files.session_id and ifnull(e.parent_agent, '') = ifnull(transcript_files.agent_id, '') and (e.path_id = (select p.id from event_paths p where p.path = transcript_files.path) or e.file_path_ref = transcript_files.path) and e.byte_offset = 0)`).run().changes;
}

/**
 * markTruncatedForReindex を 1 度だけ回したことの印（settings_local）。
 * 直すのは前の版の forgetTranscriptFile の壊れ方で、今の版は作らない。起動のたびに回すと、1 万ファイル分の相関した問い合わせで 1.2 秒かかった（2026-11-30 の実測）。
 */
export const TRUNCATED_REPAIR_DONE_KEY = 'truncated_reindex_repaired';

/** 印が無ければ markTruncatedForReindex を回して印を置き、直した件数を返す。印があれば何もせず 0 を返す。 */
export function repairTruncatedOnce(db: Db): number {
  if (stmt(db, 'select 1 from settings_local where key = ?').get(TRUNCATED_REPAIR_DONE_KEY)) return 0;
  const n = markTruncatedForReindex(db);
  stmt(db, "insert into settings_local (key, value) values (?, '1') on conflict(key) do update set value = excluded.value").run(TRUNCATED_REPAIR_DONE_KEY);
  return n;
}

/**
 * 索引化をやめたファイルの索引と行を消す。同じ位置のファイルは常に 1 つだけ索引化する前提に立つ。
 * keepUsage を立てると、日別の使用量（usage_daily）は残す。セッションの削除（sessions/trash.ts）が使う。
 * 実際に使った量なので、会話を消しても集計からは消さない。ゴミ箱から戻して索引し直すときは、先頭からの作り直しで同じファイル由来のぶんを消してから積むので、二重に数えない。
 */
export function forgetTranscriptFile(db: Db, filePath: string, o: { keepUsage?: boolean } = {}): void {
  const row = stmt(db, 'select session_id, agent_id from transcript_files where path = ?').get(filePath) as { session_id: string; agent_id: string | null } | undefined;
  if (!row) return;
  const agentKey = row.agent_id ?? '';
  const run = db.transaction(() => {
    deleteIndexed(db, row.session_id, agentKey);
    // 日別の集計はこのファイル由来のぶんを鍵に持っている。
    // 残すと、同じ会話を別のパス（コピーからこの PC へ切り替わったとき）で積み直したぶんと足し合わさり、
    // event_index が正しいのに使用量のゲージだけが静かに倍になる。indexFile の reset 側と同じ 1 文である。
    if (!o.keepUsage) stmt(db, 'delete from usage_daily where session_id = ? and file_path = ?').run(row.session_id, filePath);
    // 「いま何をしているか」は主線の行だけが持つ。主線のファイルそのものを解除するときは、
    // 残すと後で息を吹き返したセッションに、答え済みの問いなど古い「いま」を見せてしまう。
    // サブエージェントのファイルを解除するだけなら、主線の行はそのまま正しいので触らない。
    if (row.agent_id === null) stmt(db, 'delete from session_activity where session_id = ?').run(row.session_id);
    // 使用制限の行も主線のものである。
    if (row.agent_id === null) stmt(db, 'delete from session_limits where session_id = ?').run(row.session_id);
    stmt(db, 'delete from transcript_files where path = ?').run(filePath);
    // 上の deleteIndexed は位置ごとに消すので、同じ位置を別のパスで読んでいたぶんも消える。
    // EnterWorktree は本文を worktree 用の projects の下へ移すので、移った先を読み終えた後に元のパスを解除する順がありうる。
    // そのパスの読み進めた位置だけが残ると、続きしか積まれず、最初の依頼が目次から抜ける。版を 0 にして先頭から読み直させる。
    stmt(db, "update transcript_files set indexer_version = 0 where session_id = ? and ifnull(agent_id, '') = ?").run(row.session_id, agentKey);
  });
  run();
}

/**
 * 前に索引化したときから、大きさも更新時刻も索引の版も変わっていないか。
 * indexFile が何もせずに返す条件そのもので、呼び手が先に引いた行で同じ判定をして indexFile を呼ばずに済ませるのに使う。
 */
export function isUnchanged(tf: { size: number; mtime: number; indexer_version: number }, stat: FileStat, version = INDEXER_VERSION): boolean {
  return tf.indexer_version === version && tf.size === stat.size && tf.mtime === Math.floor(stat.mtimeMs);
}


/**
 * 1 つの transcript ファイルを索引化する。
 * 前回から size も mtime も版も変わっていなければ何もしない。
 * 版が違うか、ファイルが短くなっていたら、そのファイル分の索引を消して先頭から作り直す。
 * DB に置くのはバイト位置と検索用の本文だけで、記録そのものは保存しない。
 */
export function indexFile(db: Db, file: TranscriptFile, opts: IndexFileOptions): IndexFileResult {
  const version = opts.indexerVersion ?? INDEXER_VERSION;
  // 論理パスと実体が違うエージェントは、呼び手が実体の stat を渡す（索引の側が TranscriptFiles.stat で取る）。
  const stat = opts.stat ?? fs.statSync(file.path);
  let tf = stmt(db, 'select * from transcript_files where path = ?').get(file.path) as TfRow | undefined;
  // 同じ位置の索引が、いまの行き先（sessionId と agentId）と食い違うなら、外して読み直す。
  // 前の版が独立した会話として索引した Codex の子（agentId が null）は、いまは親の下の子として読む。その行が論理削除されていても、ここで外せば子が親の下に入る。
  if (tf && (tf.agent_id ?? null) !== (file.agentId ?? null)) {
    forgetTranscriptFile(db, file.path);
    tf = undefined;
  }
  const remote = opts.remote === true;
  const byId = (id: string) => stmt(db, 'select id, deleted_at from sessions where id = ?').get(id) as SessionRow | undefined;
  // 索引した先の行が論理削除され、本文の ID がいまは別の生きた行を指すなら、外して読み直す。
  // 写しでできた行を元の行へ寄せたとき（indexer/continuedIn.ts）、ほかの PC のコピーの索引がまだ寄せた行を指している。
  if (tf) {
    const was = byId(tf.session_id);
    const now = was?.deleted_at != null ? sessionRow(db, file.sessionId, opts.reader.agent) : undefined;
    if (now && now.id !== tf.session_id && now.deleted_at === null) {
      forgetTranscriptFile(db, file.path);
      tf = undefined;
    }
  }
  // 別のアカウントへの写しは、新しい行を作る前に元の行へつなぐ。行を作ってから寄せると、間に同期で配った行をほかの PC が書き直し、後から消せずに 2 行に分かれる。
  const continued = !tf && !remote && file.agentId === null && !sessionRow(db, file.sessionId, opts.reader.agent) && continueOwnerCopy(db, file, opts.reader, opts.deviceId);
  // 論理削除したセッションと、行のまだ到着していない他端末のコピーは、読まずに見送る（write.ts の skipWrite）。
  const known = tf ? byId(tf.session_id) : sessionRow(db, file.sessionId, opts.reader.agent);
  const skip = skipWrite(known, remote && !tf);
  if (skip) return { ...skip, providerSessionId: file.sessionId, changed: false, badLines: 0 };
  const sameVersion = tf?.indexer_version === version;
  if (tf && isUnchanged(tf, stat, version)) {
    return { sessionId: tf.session_id, providerSessionId: file.sessionId, appended: 0, changed: false, badLines: 0, artifactIds: [], skipped: false };
  }
  const record = (sessionId: string, nextByte: number) => stmt(db, `insert into transcript_files (path, session_id, agent_id, device_id, size, mtime, indexed_bytes, indexer_version, last_error, agent) values (?,?,?,?,?,?,?,?,null,?)
      on conflict(path) do update set session_id = excluded.session_id, agent_id = excluded.agent_id, agent = excluded.agent, device_id = excluded.device_id, size = excluded.size, mtime = excluded.mtime, indexed_bytes = excluded.indexed_bytes, indexer_version = excluded.indexer_version, last_error = null`)
    .run(file.path, sessionId, file.agentId, file.deviceId, stat.size, Math.floor(stat.mtimeMs), nextByte, version, opts.reader.agent);
  // 会話が別の ID の本文へ移った後の、移る前の本文の主線は読まない。新しい本文が全文の写しを持つ（indexer/continuedIn.ts）。
  // 前に積んだ分があれば外し、読み進めた位置だけを今の大きさに進める。
  if (known && file.agentId === null && isSupersededMain(db, { sessionId: known.id, providerSessionId: file.sessionId, provider: opts.reader.agent, remote })) {
    let dropped = false;
    db.transaction(() => {
      // 新しい本文の前の部分として積んだ行は残す。
      if (!isEarlierPart(db, known.id, file.path)) {
        dropped = dropSupersededMain(db, known.id, file.path);
        // 索引から外れていた元の本文が戻ったときは、新しい本文を読み直させ、前の部分を足す。
        if (!tf && !dropped) stmt(db, 'update transcript_files set indexer_version = 0 where session_id = ? and agent_id is null').run(known.id);
      }
      record(known.id, stat.size);
    })();
    return { sessionId: known.id, providerSessionId: file.sessionId, appended: 0, changed: dropped, badLines: 0, artifactIds: [], skipped: false };
  }
  const from = tf && sameVersion ? tf.indexed_bytes : 0;
  const batch = opts.reader.read(file, from, known ? { earlierOf: (id) => (id === file.sessionId ? null : earlierMainOf(db, known.id, id)) } : undefined);
  let written = { sessionId: '', appended: 0, artifactIds: [] as string[] };
  let rekeyed = continued;
  // 前の部分の使用量は、この本文を出どころとして積む。元の本文を出どころとする分が残っていれば、二重になるので消す。
  const earlierPaths = new Set(batch.records.flatMap((r) => (r.locator.kind === 'file' && r.locator.path !== file.path ? [r.locator.path] : [])));
  const run = db.transaction(() => {
    if (known) for (const p of earlierPaths) stmt(db, 'delete from usage_daily where session_id = ? and file_path = ?').run(known.id, p);
    written = writeBatch(db, batch, { deviceId: opts.deviceId, remote, cwdFallback: opts.cwdFallback, processStartOf: opts.processStartOf, origin: file.path, sessionId: tf?.session_id ?? known?.id });
    // continued-in を読んだら、行を移った先の ID へつなぎ替え、この本文から積んだ主線を外す。行を書くのは本文の持ち主の PC だけである。
    const to = file.agentId === null && !remote ? [...batch.records].reverse().find((r) => r.facts.continuedIn)?.facts.continuedIn : undefined;
    if (to && continueSession(db, { sessionId: written.sessionId, provider: opts.reader.agent, from: file.sessionId, to, deviceId: opts.deviceId })) {
      rekeyed = true;
      dropSupersededMain(db, written.sessionId, file.path);
    }
    record(written.sessionId, batch.nextByte);
  });
  run();
  return { sessionId: written.sessionId, providerSessionId: file.sessionId, appended: written.appended, changed: true, badLines: batch.badLines, artifactIds: written.artifactIds, skipped: false, ...(rekeyed ? { rekeyed } : {}) };
}
