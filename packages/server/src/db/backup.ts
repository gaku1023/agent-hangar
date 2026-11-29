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
 * DB の控えを取り、新しいものから keep 個を残して古いものを消す。マイグレーションを当てる前に呼ぶ。
 * 控えは、作り直せない行だけを新しいファイルへ写して作る（copyKeeping）。
 * 元の DB を丸ごと書き出してから索引を抜くと、2GB の DB で起動が Mac で 10 秒、Windows で 40 秒止まった（2026-11-30 の実測）。
 * コピーは控えの形でない一時の名前に書き、0600 にして fsync してから改名する。途中で失敗したり落ちたりしても、控えに見えるものは残らない。
 * 保存先がシンボリックリンクなら取らない（刈る側の pruneBackupFiles と、書く側の resolveUnder にそろえる）。
 * コピーが取れなければ DbBackupError を投げる。刈り込みの失敗は投げない（控えはもう取れている）。
 */
export function backupDb(db: Database.Database, dir: string, lastVersion: number, now: Date, keep: number = DB_BACKUP_GENERATIONS): string {
  const file = path.join(dir, `hangar-v${lastVersion}-${backupStamp(now)}.db`);
  // NAME は .db で終わる形だけを控えと見るので、.tmp を付けた名前は刈り込みにも控えにも数えられない。
  const tmp = `${file}.tmp`;
  try {
    assertNotSymlink(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 前の失敗の残りがあれば、その上に写さないよう先に消す。
    fs.rmSync(tmp, { force: true });
    copyKeeping(db.name, tmp);
    // コピーは会話の本文の抜粋（event_fts は抜いても、要約や題名）を持つので、トークンと同じ 0600 にする。
    fs.chmodSync(tmp, 0o600);
    // コピーは fsync を省いて書く。続くマイグレーションは耐久的に確定するので、先にコピーを固める。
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

/** FTS5 が仮想表ごとに作る影の表の名前の末尾。CREATE VIRTUAL TABLE が作り直すので、写さない。 */
const FTS5_SHADOW = ['_data', '_idx', '_content', '_docsize', '_config'];

type SchemaRow = { type: string; name: string; sql: string };

/**
 * src の DB から、元のファイルから作り直せる本文の索引を除いた中身を、新しい DB の out に写す。
 * 除くのは、event_index の、transcript_files に載るファイルの行（と、その行だけが指していた event_paths の行）と、本文を DB に持つ会話に属さない event_fts の行である。
 * 検索の索引は DB の大半を占める（1GB を超える DB の 9 割以上）が、控えを戻したあとにインデクサが読み直せば元に戻る。
 * 読み直しの印として transcript_files の indexer_version を 0 にしておく（indexFile が先頭から積み直す。IndexerService.rebuild と同じ印）。
 * 表、索引、トリガー、ビューの定義はそのまま写すので、戻した DB はそのまま開ける。
 * 本文を DB に持つ束（opencode）の行と、その検索の行は、元のファイルが無く作り直せるか分からないので残す。ディスクに元の jsonl が無い会話も同じで、行も印も残す（event_fts は会話と線（主線かサブエージェント）で見分ける。古い行は fts_rowid を持たない）。
 * src は写す側の接続から読むだけにし、呼び手の接続には何も実行させない。写す間は 1 つのトランザクションに収め、src の同じ時点を写す。
 */
function copyKeeping(src: string, out: string): void {
  const copy = new Database(out);
  try {
    // 写し終わるまでのコピーは、失敗したら捨てる一時のファイルなので、ジャーナルと fsync を省く。最後に呼び手が fsync する。
    copy.pragma('journal_mode = OFF');
    copy.pragma('synchronous = OFF');
    copy.prepare('attach database ? as src').run(src);
    copy.pragma(`page_size = ${Number(copy.pragma('src.page_size', { simple: true }))}`);
    const schema = copy.prepare("select type, name, sql from src.sqlite_master where sql is not null and name not like 'sqlite_%' order by rowid").all() as SchemaRow[];
    const virtual = new Set(schema.filter((r) => r.type === 'table' && /^create\s+virtual\s+table/i.test(r.sql)).map((r) => r.name));
    const shadow = new Set([...virtual].flatMap((v) => FTS5_SHADOW.map((s) => `${v}${s}`)));
    const tables = schema.filter((r) => r.type === 'table' && !shadow.has(r.name));
    const has = (name: string): boolean => tables.some((t) => t.name === name);
    const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;
    // 生成列と隠れた列は写さない（生成列は写した先で計算し直される）。
    const columnsOf = (name: string): string => (copy.prepare("select name from pragma_table_xinfo(?, 'src') where hidden = 0").all(name) as { name: string }[]).map((c) => q(c.name)).join(', ');

    // 元のファイルがディスクに無い会話（Claude Code の掃除で消えたものなど）は、読み直せないので索引を残す。
    const gone = has('transcript_files')
      ? (copy.prepare('select path from src.transcript_files').all() as { path: string }[]).map((r) => r.path).filter((p) => !fs.existsSync(p))
      : [];
    copy.transaction(() => {
      for (const t of tables) copy.exec(t.sql);
      copy.exec('create temp table gone_files (path text primary key)');
      const insGone = copy.prepare('insert or ignore into temp.gone_files values (?)');
      for (const g of gone) insGone.run(g);
      const live = 'select path from src.transcript_files where path not in (select path from temp.gone_files)';
      // 控えは「当てる前」の DB のコピーなので、版 65 より前の DB はパスの文字を行ごとに持つ（file_path_ref）。
      // 版 65 以降の DB に次の版を当てるときは、番号の行と旧い列の行が混じる。どちらも抜ける。
      const byNumber = has('event_index') && copy.prepare("select 1 from pragma_table_info('event_index', 'src') where name = 'path_id'").get() !== undefined;
      const dropped = byNumber
        ? `path_id in (select p.id from src.event_paths p where p.path in (${live})) or file_path_ref in (${live})`
        : `file_path_ref in (${live})`;
      const filterOf: Record<string, string> = {
        // 抜く条件が NULL になる行（パスを持たない行）は、元の削除と同じく残す。
        event_index: `where not ifnull(${dropped}, 0)`,
        // 残した event_index の行が指すパスだけを残す。
        ...(byNumber ? { event_paths: 'where id in (select distinct path_id from main.event_index where path_id is not null)' } : {}),
      };
      // event_paths は残した event_index の行から決めるので、最後に写す。
      const ordered = [...tables.filter((t) => t.name !== 'event_paths'), ...tables.filter((t) => t.name === 'event_paths')];
      for (const t of ordered) {
        if (virtual.has(t.name)) continue;
        const cols = columnsOf(t.name);
        copy.exec(`insert into main.${q(t.name)} (${cols}) select ${cols} from src.${q(t.name)} ${filterOf[t.name] ?? ''}`);
      }
      if (has('transcript_files')) copy.exec('update main.transcript_files set indexer_version = 0 where path not in (select path from temp.gone_files)');
      // AUTOINCREMENT の番号の続き。表を作ったときに main にも sqlite_sequence ができている。
      const hasSeq = (schemaName: string): boolean => copy.prepare(`select 1 from ${schemaName}.sqlite_master where name = 'sqlite_sequence'`).get() !== undefined;
      if (hasSeq('src') && hasSeq('main')) copy.exec('delete from main.sqlite_sequence; insert into main.sqlite_sequence (name, seq) select name, seq from src.sqlite_sequence');
      // 索引は行を入れた後に作る（1 行ずつ索引を伸ばすより速い）。event_fts の絞り込みが event_index の索引を引くので、その前に作る。
      for (const r of schema) if (r.type === 'index') copy.exec(r.sql);
      for (const v of virtual) {
        const cols = columnsOf(v);
        const keep = v === 'event_fts' && has('event_index')
          ? "where exists (select 1 from main.event_index e where e.session_id = f.session_id and ifnull(e.parent_agent, '') = ifnull(f.agent_id, ''))"
          : '';
        copy.exec(`insert into main.${q(v)} (rowid, ${cols}) select rowid, ${cols} from src.${q(v)} f ${keep}`);
      }
      // トリガーは写し終えてから作る。先に作ると、写す行で発火する。
      for (const r of schema) if (r.type === 'view' || r.type === 'trigger') copy.exec(r.sql);
      copy.pragma(`user_version = ${Number(copy.pragma('src.user_version', { simple: true }))}`);
    })();
    copy.exec('detach database src');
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
