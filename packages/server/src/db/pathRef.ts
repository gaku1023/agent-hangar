import type { Db } from './open.ts';
import { stmt } from '../indexer/statements.ts';

/**
 * 索引（event_index）が指すファイルのパスの番号を返す。無ければ event_paths に足す。
 * 索引は行ごとにパスの文字を持たず、この番号（path_id）で指す。
 */
export function pathRefId(db: Db, path: string): number {
  const found = stmt(db, 'select id from event_paths where path = ?').get(path) as { id: number } | undefined;
  if (found) return found.id;
  return Number(stmt(db, 'insert into event_paths (path) values (?)').run(path).lastInsertRowid);
}

/**
 * event_index の行（別名 e）が指すファイルのパスを返す SQL の式。
 * 番号（path_id）で指す行はその表から、埋め終えていない旧い行（path_id が null）は旧い列（file_path_ref）から読む。
 */
export const EVENT_PATH_SQL = "coalesce((select p.path from event_paths p where p.id = e.path_id), e.file_path_ref)";

/**
 * 旧い列（file_path_ref）でパスを持つ行のうち、id の小さいほうから limit 行に番号を振り、旧い列を空にする。振った行数を返す（0 なら埋め終わり）。
 * 旧い列の NOT NULL は後から外せないので、空の文字で埋める。空にすると、行が縮んでページの中に空きができ、後の書き込みが使い回す。
 * 1 回は 1 つの取引で、途中で止まっても、振った行は番号のまま、残りは旧い列のままで、次の呼びが続きから振る。
 */
export function fillPathRefs(db: Db, limit = 5000): number {
  return fillPathRefsAfter(db, 0, limit).filled;
}

/**
 * fillPathRefs の、id が after より大きい行から読む版。振った最後の id（last）も返す。
 * 毎回 id の先頭から探し直すと、番号を振り終えた行を何度もなめて、行が多いほど後半の 1 回が重くなる。呼ぶ側は last を覚えて次の after に渡す。
 * 再開は after = 0 から始めればよい（振り終えた行は条件で外れ、主キーの範囲で先頭から読むので、最初の 1 回だけ前の分をなめる）。
 * 読んだ行が無ければ filled は 0 で、last は after のまま（after より後ろに旧い行は無い）。
 */
export function fillPathRefsAfter(db: Db, after: number, limit = 5000): { filled: number; last: number } {
  return db.transaction(() => {
    const ids = (stmt(db, 'select id from event_index where id > ? and path_id is null and file_path_ref <> \'\' order by id limit ?').all(after, limit) as { id: number }[]).map((r) => r.id);
    if (ids.length === 0) return { filled: 0, last: after };
    const lo = ids[0]!;
    const hi = ids[ids.length - 1]!;
    // 範囲の中に、振り終えた行や旧い列が空の行が混じっても、条件で絞る。
    stmt(db, "insert or ignore into event_paths (path) select distinct file_path_ref from event_index where id between ? and ? and path_id is null and file_path_ref <> ''").run(lo, hi);
    const filled = stmt(db, "update event_index set path_id = (select p.id from event_paths p where p.path = event_index.file_path_ref), file_path_ref = '' where id between ? and ? and path_id is null and file_path_ref <> ''").run(lo, hi).changes;
    return { filled, last: hi };
  })();
}

export type PathRefFillOptions = { limit?: number; delayMs?: number; onDone?: () => void };

/**
 * 埋め終えたことの印（settings_local）。今の書き手（indexer/write.ts）は file_path_ref を空にして path_id を書くので、一度埋め終えた DB に振る行は増えない。
 * 印が無いと、起動のたびに event_index を全部なめて「残りが無い」ことを確かめる。path_id には索引が無く、181 万行で 3 秒、イベントループが止まった（2026-11-30 の実測）。
 */
export const PATH_REF_FILL_DONE_KEY = 'path_ref_fill_done';

/**
 * 起動の後ろで、埋め終えるまで fillPathRefs を 1 回ずつ間を置いて呼ぶ。返す関数で止める。
 * 1 回ごとに待ちを挟み、その間にほかの処理（イベントループ、DB の書き込み）が入れるようにする。失敗しても落とさず、次の起動で続きから振る。
 * 埋め終えたら印（PATH_REF_FILL_DONE_KEY）を置き、印のある DB では何もしない。
 */
export function startPathRefFill(db: Db, opts: PathRefFillOptions = {}): () => void {
  const delay = opts.delayMs ?? 50;
  let stopped = false;
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const step = (): void => {
    if (stopped) return;
    try {
      if (db.prepare('select 1 from settings_local where key = ?').get(PATH_REF_FILL_DONE_KEY)) { opts.onDone?.(); return; }
      const r = fillPathRefsAfter(db, last, opts.limit);
      last = r.last;
      if (r.filled === 0) {
        db.prepare("insert into settings_local (key, value) values (?, '1') on conflict(key) do update set value = excluded.value").run(PATH_REF_FILL_DONE_KEY);
        opts.onDone?.();
        return;
      }
    } catch (e) {
      console.error('[db] path number fill stopped', e instanceof Error ? e.message : e);
      return;
    }
    timer = setTimeout(step, delay);
    timer.unref();
  };
  timer = setTimeout(step, delay);
  timer.unref();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
