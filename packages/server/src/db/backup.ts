import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { causeOf, msg, MessageError } from '../i18n/message.ts';

/** 控えを残す数。新しいものから数える。 */
export const DB_BACKUP_GENERATIONS = 5;
/** 控えの名前。当てた最後の版と、UTC の時刻（ミリ秒まで）を持つ。刈るときはこの形のものだけを見る。 */
const NAME = /^hangar-v(\d+)-(\d{8}T\d{9}Z)\.db$/;

/** 控えが取れなかった。マイグレーションは当てていない。 */
export class DbBackupError extends MessageError {
  constructor(readonly file: string, cause: unknown) {
    super(msg('db.backup.failed', { file, cause: causeOf(cause) }));
    this.name = 'DbBackupError';
  }
}

/** 20261007T063000123Z の形。辞書順がそのまま時刻順になる。 */
export function backupStamp(d: Date): string {
  return d.toISOString().replace(/[-:.]/g, '');
}

/** 控えの保存先の既定。hangar.db と同じ保存先の backups/db（~/.agent-hangar/backups/db）である。 */
export function defaultDbBackupDir(dbFile: string): string {
  return path.join(path.dirname(dbFile), 'backups', 'db');
}

/**
 * VACUUM INTO で DB のコピーを取り、新しいものから keep 個を残して古いものを消す。
 * VACUUM はトランザクションの中では動かないので、マイグレーションを当てる前に、トランザクションの外で呼ぶ。
 * コピーは控えの形でない一時の名前に書き、0600 にして fsync してから改名する。途中で失敗したり落ちたりしても、控えに見えるものは残らない。
 * 保存先がシンボリックリンクなら取らない（刈る側の pruneBackupFiles と、書く側の resolveUnder にそろえる）。
 * コピーからは、作り直せる本文の索引を抜く（dropRebuildableIndex）。
 * コピーが取れなければ DbBackupError を投げる。刈り込みの失敗は投げない（控えはもう取れている）。
 */
export function backupDb(db: Database.Database, dir: string, lastVersion: number, now: Date, keep: number = DB_BACKUP_GENERATIONS): string {
  const file = path.join(dir, `hangar-v${lastVersion}-${backupStamp(now)}.db`);
  // NAME は .db で終わる形だけを控えと見るので、.tmp を付けた名前は刈り込みにも控えにも数えられない。
  const tmp = `${file}.tmp`;
  try {
    assertNotSymlink(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 前の失敗の残りが同じ名前であると VACUUM INTO が断るので、先に消す。
    fs.rmSync(tmp, { force: true });
    db.prepare('vacuum into ?').run(tmp);
    dropRebuildableIndex(tmp);
    // コピーは会話の本文の抜粋（event_fts は抜いても、要約や題名）を持つので、トークンと同じ 0600 にする。
    fs.chmodSync(tmp, 0o600);
    // VACUUM INTO の出力は SQLite が fsync しない。続くマイグレーションは耐久的に確定するので、先にコピーを固める。
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 残っても控えの形ではない */ }
    throw new DbBackupError(file, e);
  }
  try {
    pruneDbBackups(dir, keep, path.basename(file));
  } catch (e) {
    console.error('[db] 古い控えを刈れませんでした', e instanceof Error ? e.message : e);
  }
  return file;
}

/**
 * コピーから、元のファイルから作り直せる本文の索引（event_index の、transcript_files に載るファイルの行と、本文を DB に持つ会話に属さない event_fts の行。event_fts は表ごと作り直す）を抜く。
 * 検索の索引は DB の大半を占める（1GB を超える DB の 9 割以上）が、控えを戻したあとにインデクサが読み直せば元に戻る。
 * 読み直しの印として transcript_files の indexer_version を 0 にしておく（indexFile が先頭から積み直す。IndexerService.rebuild と同じ印）。
 * 表の形は残すので、戻した DB はそのまま開ける。
 * 本文を DB に持つ束（opencode）の行と、その検索の行は、元のファイルが無く作り直せるか分からないので抜かない。ディスクに元の jsonl が無い会話も同じで、行も印も残す（event_fts は会話と線（主線かサブエージェント）で見分ける。古い行は fts_rowid を持たない）。
 * 抜いたあとに VACUUM して、ファイルを縮める。
 */
function dropRebuildableIndex(file: string): void {
  const copy = new Database(file);
  try {
    // FTS5 は行を消しても印を付けるだけで、VACUUM でも縮まない。消さずに、残す行を控えて表を作り直す。
    const ddl = (copy.prepare("select sql from sqlite_master where name = 'event_fts'").get() as { sql: string } | undefined)?.sql;
    // 元のファイルがディスクに無い会話（Claude Code の掃除で消えたものなど）は、読み直せないので索引を残す。
    const gone = (copy.prepare('select path from transcript_files').all() as { path: string }[]).filter((r) => !fs.existsSync(r.path)).map((r) => r.path);
    copy.exec('create temp table gone_files (path text primary key)');
    const insGone = copy.prepare('insert or ignore into gone_files values (?)');
    for (const g of gone) insGone.run(g);
    // 控えは「当てる前」の DB のコピーなので、版 65 より前の DB はパスの文字を行ごとに持つ（file_path_ref）。どちらの形でも抜けるようにする。
    // 控えは「当てる前」の DB のコピーなので、多くは版 65 より前の形（file_path_ref だけ）だが、版 65 以降の DB に次の版を当てるときは、番号の行と旧い列の行が混じる。どちらも抜ける。
    const byNumber = (copy.prepare("select 1 from pragma_table_info('event_index') where name = 'path_id'").get() as unknown) !== undefined;
    const live = 'select path from transcript_files where path not in (select path from gone_files)';
    copy.exec(byNumber
      ? `delete from event_index where path_id in (select p.id from event_paths p where p.path in (${live})) or file_path_ref in (${live});
         delete from event_paths where id not in (select distinct path_id from event_index where path_id is not null);`
      : `delete from event_index where file_path_ref in (${live});`);
    copy.exec(`
      update transcript_files set indexer_version = 0 where path not in (select path from gone_files);
    `);
    if (ddl !== undefined) {
      copy.exec(`
        create temp table keep_fts as select rowid r, session_id, agent_id, seq, role, text from event_fts f where exists (select 1 from event_index e where e.session_id = f.session_id and ifnull(e.parent_agent, '') = ifnull(f.agent_id, ''));
        drop table event_fts;
      `);
      copy.exec(ddl);
      copy.exec('drop table gone_files; insert into event_fts (rowid, session_id, agent_id, seq, role, text) select r, session_id, agent_id, seq, role, text from keep_fts; drop table keep_fts;');
    }
    copy.exec('vacuum');
  } finally {
    copy.close();
  }
}

/** 保存先そのものがリンクだと、書くのも刈るのもリンクの先に出てしまう。無いのは構わない（今後作る）。 */
function assertNotSymlink(dir: string): void {
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new MessageError(msg('db.backup.symlink'));
}

/**
 * 控えの形の名前のファイルだけを、時刻の新しい順に keep 個残して消す。
 * protect の名前（いま取った控え）は時刻に関わらず残し、数に入れる。時計が戻っても、いま取った控えを刈らないため。
 * 保存先に利用者が置いたファイルとリンクには触れない。消せなかったものは次の機会に回す。
 */
export function pruneDbBackups(dir: string, keep: number = DB_BACKUP_GENERATIONS, protect?: string): number {
  assertNotSymlink(dir);
  const limit = Math.max(1, keep);
  const files = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && NAME.test(e.name))
    .map((e) => ({ name: e.name, stamp: NAME.exec(e.name)![2]! }))
    .sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : a.name < b.name ? 1 : -1));
  const protectedHere = protect !== undefined && files.some((f) => f.name === protect);
  // 守る控えが 1 つ入る分、ほかは keep - 1 個まで。
  const others = files.filter((f) => f.name !== protect);
  let removed = 0;
  for (const f of others.slice(protectedHere ? limit - 1 : limit)) {
    try { fs.rmSync(path.join(dir, f.name)); removed++; } catch { /* 次の機会に消える */ }
  }
  return removed;
}
