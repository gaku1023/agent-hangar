export type Migration = { version: number; sql: string };

/**
 * 起点の版。
 * 版 1 から版 16 までのマイグレーションを、版 16 と同じスキーマを作る 1 本にまとめた（2026-10-09）。
 * 新しい DB は起点を当てるとこの版になる。
 * これより古い版の DB は、上げる道を持たないので、openDb が開かずに断る（db/open.ts の DbTooOldError）。
 * まとめる前のマイグレーションは試験の側（packages/server/test/legacyMigrations.ts）に残してあり、
 * 起点が同じスキーマを作ることを db/baseline.test.ts が突き合わせる。
 */
export const BASELINE_VERSION = 16;

/**
 * 起点のスキーマ。行は 1 つも入れない。
 * まとめる前のマイグレーションのうち行を書き換えていたもの（版 6、版 13、版 16）は、空の DB では何もしないので、ここには無い。
 *
 * 注記は create 文の外に書く。文の中に書くと、sqlite_master が持つ SQL に注記まで残る。
 * 列の並びは、まとめる前に `alter table add column` で足した順のまま（足した列が末尾）にしてある。
 * 版 1 から上がってきた DB と、起点から作った DB で、表の形を同じにするためである。
 */
const BASELINE_SQL = `
-- 共有テーブル。updated_at、deleted_at、origin_device を持ち、書き込みは changes に積まれて同期に載る。
-- shell_hook は、外のターミナルの claude を hangar で開く包み（hangar shell install）を、この端末に入れたか。on / off / unsupported。
create table devices (
  id text primary key, name text not null, platform text not null,
  last_seen_at integer, updated_at integer not null, deleted_at integer, origin_device text not null,
  shell_hook text
);
create table projects (
  id text primary key, name text not null,
  status text not null check (status in ('active','paused','done','archived')),
  is_scratch integer not null default 0,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
create table project_roots (
  id text primary key, project_id text not null references projects(id),
  device_id text not null, path text not null,
  resolved integer not null default 1,
  updated_at integer not null, deleted_at integer, origin_device text not null,
  unique (project_id, device_id)
);
create table sessions (
  id text primary key,
  provider text not null,
  provider_session_id text not null,
  project_id text references projects(id),
  name text,
  cwd text not null,
  first_prompt text, ai_title text,
  started_at integer, last_activity_at integer,
  home_device text not null,
  memo text,
  updated_at integer not null, deleted_at integer, origin_device text not null,
  unique (provider, provider_session_id)
);
create index sessions_project on sessions(project_id, last_activity_at);
create table runs (
  id text primary key, session_id text not null references sessions(id),
  device_id text not null,
  kind text not null check (kind in ('start','resume','fork')),
  tmux_name text not null, pid integer,
  launch_params text not null,
  started_at integer not null, ended_at integer, end_reason text,
  heartbeat_at integer not null,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
-- accountOfSession の全表走査をなくすための索引。
create index runs_session_started on runs (session_id, started_at);
create table run_tabs (
  id text primary key, run_id text not null references runs(id),
  tmux_name text not null, title text, created_at integer not null, closed_at integer,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
-- source_id は、どの要約器が書いた要約か。この列ができる前の行は null で、UI では不明と出す。
create table session_summaries (
  session_id text primary key references sessions(id),
  title text not null, one_liner text not null, body text not null,
  state text not null check (state in ('in_progress','done','blocked','abandoned')),
  next_steps text not null,
  source text not null check (source in ('baseline','in_session','post_hoc')),
  source_model text, based_on_turns integer not null,
  updated_at integer not null, deleted_at integer, origin_device text not null,
  source_id text
);
-- candidate_ で始まる列は完了の候補。セッションが「片付いた」と判断しても完了にはせず、利用者が確かめるまで候補として持つ。
-- rejected_sessions は、この TODO の候補を却下されたセッション ID の JSON 配列である。
create table todos (
  id text primary key, project_id text not null references projects(id),
  text text not null, done integer not null default 0, position integer not null,
  session_id text references sessions(id),
  updated_at integer not null, deleted_at integer, origin_device text not null,
  candidate_at integer,
  candidate_session_id text,
  candidate_note text,
  rejected_sessions text not null default '[]'
);
create index todos_project on todos(project_id, position);
create table project_memos (
  project_id text primary key references projects(id),
  markdown text not null,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
create table artifacts (
  id text primary key, project_id text references projects(id),
  url text not null unique, title text, description text, favicon text,
  first_published_at integer not null, last_published_at integer not null,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
create table artifact_versions (
  id text primary key, artifact_id text not null references artifacts(id),
  session_id text not null references sessions(id), file_path text, published_at integer not null,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
create index artifact_versions_session on artifact_versions(session_id);
create index artifact_versions_artifact on artifact_versions(artifact_id);
create table takeover_requests (
  id text primary key, run_id text not null references runs(id),
  from_device text not null, requested_at integer not null,
  state text not null check (state in ('requested','acked','forced','cancelled')),
  updated_at integer not null, deleted_at integer, origin_device text not null
);
-- セッションの状態（Paused、Done、Archived）と Claude の提案。設計は docs/superpowers/specs/2026-10-01-session-status-design.md。
-- sessions の列にしないのは、sessions の行が索引のたびに全列で書き直され、同期が行ごとの後勝ちなので、
-- 別の PC で付けた状態が、本文を持つ PC の索引で上書きされるからである。
-- return_time と candidate_return_time は Paused の戻る時刻（HH:MM、この PC の時刻）で、日付は return_on のまま持つ。
-- 同じ列に日時を入れると、上げていない PC が同期で受け取ったときに日付として読めなくなる。
create table session_states (
  session_id text primary key references sessions(id),
  status text check (status in ('paused','done','archived')),
  note text,
  return_on text,
  set_by text check (set_by in ('user','conversation','import')),
  set_at integer,
  candidate_status text check (candidate_status in ('paused','done')),
  candidate_note text,
  candidate_return_on text,
  candidate_source text check (candidate_source in ('in_session','exit','post_hoc')),
  candidate_at integer,
  rejected_at integer,
  updated_at integer not null, deleted_at integer, origin_device text not null,
  return_time text,
  candidate_return_time text
);
-- 同期へ送る差分の列。
create table changes (
  seq integer primary key autoincrement,
  table_name text not null, row_id text not null,
  op text not null check (op in ('upsert','delete')),
  payload text not null,
  updated_at integer not null, device_id text not null,
  pushed_at integer
);

-- ここから下は端末ローカルの表。共有テーブルの列を持たないので、同期の changes には載らない。
-- device_id は、その本文がどの端末のものかを持つ（他端末からダウンロードした本文と自分の本文を分けるため）。
-- この列ができる前の行は null である。端末の id は DB ではなく device.json にあり、マイグレーションからは読めない。
create table transcript_files (
  path text primary key, session_id text not null, agent_id text,
  size integer not null, mtime integer not null, indexed_bytes integer not null,
  indexer_version integer not null, last_error text,
  device_id text
);
create index transcript_files_session on transcript_files(session_id);
create index transcript_files_device on transcript_files(session_id, device_id);
create table event_index (
  id integer primary key,
  session_id text not null, seq integer not null,
  kind text not null,
  ts integer, byte_offset integer not null, byte_length integer not null,
  file_path_ref text not null,
  parent_agent text,
  tool_name text, file_path text
);
create unique index event_index_pos on event_index(session_id, ifnull(parent_agent, ''), seq);
create index event_index_tool on event_index(session_id, tool_name);
create virtual table event_fts using fts5 (
  session_id unindexed, agent_id unindexed, seq unindexed, role, text,
  tokenize = 'trigram'
);
create table session_stats (
  session_id text primary key,
  turns integer not null default 0,
  model text, effort text,
  files_changed integer not null default 0,
  pr_url text,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  first_ts integer, last_ts integer,
  last_prompt text
);
-- account は、どのアカウントのセッションから到着したか。null は最初のアカウントとして読む。
create table usage_snapshots (
  at integer primary key, payload text not null,
  account text
);
create index usage_snapshots_account_at on usage_snapshots (account, at);
create table sync_state (key text primary key, value text not null);
create table settings_local (key text primary key, value text not null);
create table session_live_stats (
  provider_session_id text primary key,
  model text, effort text,
  context_used integer, context_size integer,
  cost_usd real,
  updated_at integer not null
);
create table artifact_calls (
  tool_id text primary key, session_id text not null,
  file_path text, description text, favicon text
);
-- 鍵に「どのファイル由来か」を持つ。主線を作り直すときに、そのファイルのぶんだけを消せるようにするため。
create table usage_daily (
  session_id text not null, day text not null, file_path text not null,
  input_tokens integer not null default 0, output_tokens integer not null default 0,
  primary key (session_id, file_path, day)
);
-- run ごとの MCP の秘密。本体のトークンとは別の鍵を claude に配るための保存先である。
-- サーバの再起動をまたいで生きる run があるので、メモリではなくここに置く。
create table mcp_secrets (
  session_id text primary key,
  secret text not null,
  created_at integer not null
);
-- R2 との同期の台帳。同じ内容を二度上げないための指紋と、上げたときの seq を持つ。
create table file_sync (
  key text primary key, kind text not null, path text not null, device_id text not null,
  sha256 text not null, size integer not null, mtime integer not null,
  remote_seq integer, synced_at integer not null
);
create index file_sync_path on file_sync(kind, path);
-- 実行中のセッションが最後に呼んだツールと、答えを待っている AskUserQuestion の問い。Home のカードに出す。
-- 主線のトランスクリプトの追記を読むたびに書き直し、索引の作り直しでは先頭から積み直す。
create table session_activity (
  session_id text primary key,
  tool text not null,
  summary text not null,
  tool_id text not null,
  question text,
  updated_at integer not null
);
-- セッションが set_turn_intent で書いた「このターンで何のために何をするか」。右ペインの意図の段に出す。
-- そのターンのあいだしか意味を持たないので、同期しない。
create table turn_intents (
  session_id text not null,
  at integer not null,
  text text not null,
  primary key (session_id, at)
);
`;

/**
 * 版 17 が sessions からコピーした名前とメモ（session_notes の行）に付ける updated_at。コピーの印である。
 *
 * どの PC でも同じ、固定の小さな値にする。本物の書き込みの時刻（Date.now()）より必ず古い。
 * - 上げた後の本物の書き込みは、どの PC がいつ上がっても、その PC のコピーに必ず勝つ。
 *   元の sessions の行の時刻を使うと、まだ上げていない PC では索引がその時刻を進め続けるので、
 *   後から上がった PC の古いコピーが、先に上がった PC で書き直した名前やメモに勝ちうる。
 * - 2 台のコピーは必ず同じ時刻になる。中身が違うときの決着は sync/apply.ts の applyRemoteChange にある
 *   （先にクラウドへ上がったコピーに、どの PC も揃える）。
 * - クラウドに残る古い形の sessions の payload から名前とメモを取得して作る行も、この時刻にする（同じくコピーである）。
 * 0 は「時刻なし」と紛れるので使わない。
 */
export const MIGRATED_NOTE_AT = 1;

/**
 * 版 17。セッションの名前とメモを、sessions から別の表 session_notes へ移す。
 *
 * sessions の行は索引が本文の伸びるたびに全列で書き直し、同期はその行ごとの後勝ちで運ぶ。
 * 名前とメモが sessions の列にあると、別の PC で付けた名前やメモを、本文を持つ PC の索引が古い値で上書きする。
 * 状態（session_states）を分けたのと同じ理由である。
 *
 * - 写すのは、名前かメモのどちらかに中身がある行だけである。空の行は作らない。
 *   空の行を作ると、後から上がった PC の空の行が、先に上がった PC の名前やメモに勝ちうる。
 * - コピーした行の updated_at は、どの PC でも同じ固定の定数（MIGRATED_NOTE_AT）にする。当てた時刻にも、元の sessions の行の時刻にもしない。
 *   どちらも、後から上がった PC のコピー（古い中身）が、先に上がった PC で上げた後に付けた名前やメモに勝ちうる。
 *   origin_device は、元の sessions の行のものをそのまま使う。
 * - コピーした行は、まだ送っていない差分として changes に積む。積まないと、クラウドには名前もメモも上がらない。
 *   端末の id はマイグレーションから読めないので、差分の device_id には元の行の origin_device を入れる（送るときには使わない）。
 * - sessions.custom_title は、索引が本文から取得する題名（Claude Code の側で付けた名前）である。
 *   これまでは同じ name の列に索引も書いていた。索引が書く事実として sessions の側に分ける。
 *   過去の name がどちらの由来かは見分けられないので、全部を session_notes へコピー、custom_title は空から始める。
 */
const V17_SESSION_NOTES_SQL = `
create table session_notes (
  session_id text primary key references sessions(id),
  name text,
  memo text,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
insert into session_notes (session_id, name, memo, updated_at, deleted_at, origin_device)
  select id,
    case when trim(name, ' ' || char(9) || char(10) || char(13)) = '' then null else name end,
    case when trim(memo, ' ' || char(9) || char(10) || char(13)) = '' then null else memo end,
    ${MIGRATED_NOTE_AT}, null, origin_device
  from sessions
  where ifnull(trim(name, ' ' || char(9) || char(10) || char(13)), '') <> ''
     or ifnull(trim(memo, ' ' || char(9) || char(10) || char(13)), '') <> '';
insert into changes (table_name, row_id, op, payload, updated_at, device_id)
  select 'session_notes', session_id, 'upsert',
    json_object('session_id', session_id, 'name', name, 'memo', memo, 'updated_at', updated_at, 'deleted_at', deleted_at, 'origin_device', origin_device),
    updated_at, origin_device
  from session_notes order by session_id;
alter table sessions add column custom_title text;
alter table sessions drop column name;
alter table sessions drop column memo;
`;

/**
 * 版 18。Claude Code の設定の同期の作り直し（docs/superpowers/specs/2026-10-09-config-sync-rebuild-design.md）の 3 表。
 * 旧実装は file_sync の行と R2 の config/<端末>/<相対パス>で動いていた（版 19 が、その記録を消す）。この 3 表は旧実装の記録とは別である。
 *
 * - config_snapshots は共有テーブルで、PC ごとに 1 行（主キーは端末の ID）。その PC がいま送っている束の指紋と、マニフェスト（manifest）を持つ。
 *   マニフェストの JSON が大きすぎる（クラウドの 1 行の上限 128 KiB に近い）ときは null にする。束の中にも同じマニフェストがあり、受け手はそちらを読む。
 * - config_base は端末ローカルで、項目ごとに「最後に両方の PC で同じだった中身の指紋」を持つ。3 方向の判定の共通の祖先である。
 * - config_unsent は端末ローカルで、送らなかった項目（落とした絶対パスの権限の規則、秘密らしい文字列のあった項目）。
 *   allowed は「それでも送る」を押した印で、content_sha256 が変わったら無効になる（呼び手が見る）。
 */
const V18_CONFIG_SYNC_SQL = `
create table config_snapshots (
  device_id text primary key,
  bundle_sha256 text not null,
  bundle_size integer not null,
  item_count integer not null,
  manifest text,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
create table config_base (
  item_id text primary key,
  sha256 text not null,
  synced_at integer not null
);
create table config_unsent (
  id text primary key,
  kind text not null check (kind in ('permission-rule','secret')),
  item_id text not null,
  label text not null,
  reason text not null,
  content_sha256 text not null,
  allowed integer not null default 0,
  found_at integer not null
);
`;

/**
 * 版 19。旧実装の設定の同期（段 4 の PR 18 で消した）が端末に残した記録を、1 回だけ消す。
 *
 * - file_sync の kind が config の行は、旧実装が取り込んだ他の PC の設定ファイルの台帳だった。
 * - sync_state の configPullConfirmed（取り込みの確認の印）と configPending（まだ取り込んでいない他の PC の設定の一覧）も旧実装のものである。
 * - sync_state の skipped:(config) は、旧実装の取り込みが 3 回続けて失敗したときのダウンロードの諦めの控えである。
 *   残すと「諦めた本文」として画面に出続け、取り直しが設定の項目を本文としてダウンロードしようとする。
 * 設定の同期の作り直しの表（config_*）と、本文の記録（kind が transcript の file_sync、ほかの skipped:）には触らない。
 */
const V19_DROP_LEGACY_CONFIG_SQL = `
delete from file_sync where kind = 'config';
delete from sync_state where key in ('configPullConfirmed', 'configPending', 'skipped:(config)');
`;

/**
 * 版 20。todos に Claude の提案の 2 列を足す。
 * suggested_at が null でなければ、MCP の update_project の add_todos で Claude が足した提案で、利用者はまだ受け入れていない。
 * suggested_note は提案の理由で、無ければ null。受け入れると両方を null に戻す。既存の行は null のままで、提案ではない。
 * 同期は行を JSON の payload のまま運ぶので、クラウドにマイグレーションは要らない（版 10 の完了の候補の列と同じ）。
 * 列を持たない古い端末は、適用のときに自分の表に無い列を捨てるので、提案は確定の TODO として見える。
 */
const V20_TODO_SUGGESTION_SQL = `
alter table todos add column suggested_at integer;
alter table todos add column suggested_note text;
`;

/**
 * 版 21。セッションのノート（session_notes.memo）を落とす（0.4.0）。名前（session_notes.name）は残す。
 *
 * ノートは使われておらず、要約（set_session_summary）と Paused の戻る日がその役を担うので、画面からも MCP からも外した。
 * 列を残さずに落とすのは、読み書きする口が無いのに列だけがあると、後から誰かが読んで、もう書かれない値を正と取り違えるからである。
 * - 中身は、当てる前に取る DB の控え（backups/db、db/backup.ts）に残る。ほかの表へは写さない。
 * - 行は消さない。名前が空でノートだけがあった行も、名前が null の行として残す。
 *   消すと、同じセッションの古い形の sessions の payload が降りたときに、この PC に行が無いと見て作り直す（sync/apply.ts の adoptNoteFromOldSession）など、
 *   名前の同期の決着が変わる。名前が null の行は、画面にも MCP にも何も出さない。
 * - changes には積まない。表の形をこの PC で変えるだけで、他の PC の行には触らない。
 * - 古い版の PC と同期で混ざっても壊れない。
 *   古い版が送ってくる payload の memo は、適用（sync/apply.ts の applyRemoteChange）がローカルの表に無い列として捨てる。
 *   この版が送る payload は行の全列なので memo の項目を持たず、古い版の適用は payload に無い列を上書きしないので、古い版のこの PC のノートは消えない。
 *   クラウド（Worker）は行を JSON の payload のまま運ぶので、マイグレーションは要らない。
 */
const V21_DROP_SESSION_MEMO_SQL = `
alter table session_notes drop column memo;
`;

/**
 * 版 22。中断の再開と、同じファイルの編集の警告に使う端末ローカルの表を足す（0.5.0）。どれも同期しない。
 *
 * - interrupted_runs は、中断の群（ホームのバナーの「前回実行中」）の行である。
 *   起動の見回りで tmux のセッションが無かった run（cause が restart）と、hangar が動いている間に tmux のサーバごと消えた run（mux）を、1 つの束として持つ。
 *   at は束を記録した時刻、last_live は止まる前の最後の状態（busy、waiting、idle。分からなければ null）、dismissed_at は「再開しない」と決めた時刻である。
 *   新しい束を記録すると、前の束の行は消す（runs/interrupted.ts）。
 * - run_last_live は、生きた run ごとの最後の状態（Claude の登録の status）である。中断の群の並びと行の文に使う。
 * - session_overlaps は、同じファイルを別のセッションと編集していることのコピーで、payload は SessionOverlapDto の JSON である。
 *   監視（sessions/overlap.ts）が書き直し、セッションの行に左結合して配る。
 * - overlap_dismissals は「このファイルでは表示しない」の印である。2 つのセッションの id は小さい方を session_a に置く。
 */
const V22_RESUME_CONFLICT_SQL = `
create table interrupted_runs (
  run_id text primary key,
  session_id text not null,
  at integer not null,
  cause text not null check (cause in ('restart','mux')),
  last_live text,
  dismissed_at integer
);
create table run_last_live (
  run_id text primary key,
  status text not null,
  at integer not null
);
create table session_overlaps (
  session_id text primary key,
  payload text not null,
  updated_at integer not null
);
create table overlap_dismissals (
  session_a text not null,
  session_b text not null,
  path text not null,
  at integer not null,
  primary key (session_a, session_b, path)
);
`;

/**
 * 版 23。使用制限で止まっているセッション（session_limits）。端末ローカルで、同期しない。
 *
 * 索引が主線の本文の合成の行（error が rate_limit）から書き、次の指示か返答が載ったら消す（provider/claude-code/transcript/limit.ts）。
 * セッションが実行中から外れたときも消す（sessions/liveChange.ts）。再開した後に、前の run の使用制限を出さないためである。
 * - kind は枠（five_hour、weekly、other）、resets_at はリセットの時刻（ミリ秒）、hit_at は当たった時刻（ミリ秒）。
 * - auto は、Claude Code が自動の続きを予約したと本文に書いたこと（1 か 0）。
 * session_activity とは分ける。activity はツールの呼び出しが無いと行を持たないが、使用制限は呼び出しの前にも当たる。
 */
const V23_SESSION_LIMITS_SQL = `
create table session_limits (
  session_id text primary key,
  kind text not null,
  resets_at integer not null,
  auto integer not null default 0,
  hit_at integer not null
);
`;

/**
 * 版 24。projects に git の remote（git_remote）を足す（0.6.1）。
 *
 * 値は正規化した形（`github.com/owner/repo`。ssh と https を同じに読み、資格情報とトークンは入れない。git/remote.ts の normalizeRemote）。
 * ほかの PC から到着したプロジェクトと、この PC のフォルダを同じものと見分けるのに使う（projects/link.ts）。
 * 場所を持つ PC が、登録と結び付けと索引の起動のときに、空のものだけを埋める。git でないフォルダのプロジェクトは null のままである。
 * 同期は行を JSON の payload のまま運ぶので、クラウド（Worker）にマイグレーションは要らず、互換の版も変えない（版 20 の TODO の提案の列と同じ）。
 * 列を持たない古い PC は、適用のときに自分の表に無い列を捨てる。古い PC が送る payload はこの列を持たず、適用は payload に無い列を上書きしないので、埋めた値は消えない。
 */
const V24_PROJECT_REMOTE_SQL = `
alter table projects add column git_remote text;
`;

/**
 * 版 25。session_states に利用者が移した先（project_id）と削除の印（trashed_at）を足す（2026-10-16）。
 *
 * 所属と削除は利用者が決めることなので、本文から読み取れる事実を置く sessions ではなく、利用者の操作でしか書かれない session_states に置く。
 * 索引の書き直しや、古い所属を持った sessions の後勝ちで戻らないようにするためである。
 * - project_id は移した先。null なら cwd からの自動の振り分けに従う。sessions.project_id はこれに合わせ直す（sessions/move.ts）。
 *   外部キーは付けない。同期の最初のコピーは session_states が projects より先に降りることがあり、一覧から削除した先を指す行も残りうるからである。読む側が生きているプロジェクトだけを採る。
 * - trashed_at は削除の印。null なら生きている。行の論理削除の deleted_at とは別物である。
 * 同期は行を JSON の payload のまま運ぶので、クラウド（Worker）にマイグレーションは要らず、互換の版も変えない（版 24 と同じ）。
 * 列を持たない古い PC は、適用のときに自分の表に無い列を捨てる。
 */
const V25_SESSION_PLACEMENT_SQL = `
alter table session_states add column project_id text;
alter table session_states add column trashed_at integer;
`;

/**
 * 版 26。セッションの削除（sessions/trash.ts）のための端末ローカルの表を 2 つ足す（2026-10-16）。
 * どちらも同期に載らない。共有の列（updated_at など）を持たない。
 * - trashed_transcripts は、この PC がゴミ箱へ移した本文（主線の jsonl とサブエージェントのフォルダ）の元のパスの控えである。
 *   同じパスに主線のファイルが戻ってきたら、削除の印を外して索引し直す（ゴミ箱から戻す復元）。
 * - trash_applied は、この PC が削除の印を処理し終えたセッションと、そのときの印の時刻である。
 *   印を受け取るたびに同じ処理をくり返さないためで、印が付け直されたら時刻が変わるので処理し直す。
 */
const V26_SESSION_TRASH_SQL = `
create table trashed_transcripts (
  path text primary key,
  session_id text not null,
  kind text not null check (kind in ('file','dir')),
  trashed_at integer not null
);
create index trashed_transcripts_session on trashed_transcripts(session_id);
create table trash_applied (
  session_id text primary key,
  trashed_at integer not null
);
`;

/**
 * 版 27。session_states に restored_at（明示の復元の時刻）を足す（2026-10-16）。
 * 削除の印（trashed_at）は、明示の復元でしか外れない。
 * 印を受け取る前のほかの PC が同じ行を書く（自動の Done、状態の変更）と、印の無い行が後勝ちで到着する。
 * 取り込み（sync/apply.ts）は、到着した行の restored_at がこの PC の印より新しいときだけ印を外し、そうでなければ印を保って上げ直す。
 * 版 25 と同じく列を足すだけなので、クラウド（Worker）にマイグレーションは要らず、互換の版も変えない。
 */
const V27_SESSION_RESTORED_SQL = `
alter table session_states add column restored_at integer;
`;

/**
 * 版 28。ほかの PC で動いている会話を止めて引き継ぐための共有表を 2 つ足す（2026-10-16）。
 * - takeovers は、引き継ぐ側が書く「止めて」の頼みである。mode が ask なら他の PC の返事を待ち、force なら待たずに引き継ぐ印である。
 * - takeover_answers は、頼まれた側が書く応答である。止めたか（stopped）、すでに動いていなかったか（not_running）と、最後に上げた本文の sha256 と大きさを載せる。
 * 同期する表には check を付けない。後の版が値を足しても、古い PC の適用が落ちないようにするためである。
 * 外部キーも付けない。頼みは他の PC の行より先に到着しうる一時の行だからである。
 * クラウド（Worker）のマイグレーションは要らない（行は JSON の payload のまま運ぶ）。表を知る版は、同期の版 6 に含めた（互換の版 6）。
 * run の状態（作業中、入力待ち、アイドル）は共有の行に載せない。同期の版 6 で heartbeat を共有しなくなり、載せる機会が無いためである。
 */
const V28_TAKEOVER_SQL = `
create table takeovers (
  id text primary key, session_id text not null, run_id text not null,
  target_device text not null, from_device text not null, requested_at integer not null,
  mode text not null, cancelled_at integer,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
create index takeovers_target on takeovers(target_device, run_id);
create table takeover_answers (
  ask_id text primary key, run_id text not null, result text not null, answered_at integer not null,
  transcript_sha256 text, transcript_size integer,
  updated_at integer not null, deleted_at integer, origin_device text not null
);
`;

/**
 * スマホからの起動の依頼のうち、この PC が扱い終えたもの（版 29）。同期しない（この PC だけの記録）。
 * 起動する前に Worker で claim し、起動したら答えを送る前にここへ書く。答えを送れなくても、同じ依頼を二度起動しない。
 * result は started か、断った理由（bad-payload、expired、project-missing、account-missing、launch-failed）。
 */
const V29_MOBILE_LAUNCHES_SQL = `
create table mobile_launches (id text primary key, handled_at integer not null, result text not null);
`;

/**
 * --remote-control で起動した run の画面から検出した Remote Control の URL（mobile/remoteUrl.ts）。
 * 会話ごとに最新の 1 つを残す。at は検出した時刻で、受信箱は今の run の起動より後に検出したものだけを使う。
 * その PC の claude につなぐ URL なので、同期しない。
 */
const V30_RUN_REMOTE_URLS_SQL = `
create table run_remote_urls (session_id text primary key, url text not null, at integer not null);
`;

/**
 * スマホからの起動の依頼に返した答えの控え（版 31）。
 * sealed_answer はスマホ用の鍵で封じた答え、ok はその ok、answered は Worker が答えを受け取った（または 409 で、もう受け取れない）か。
 * 答えを送れなかった行は、扱ってから 10 分のあいだ、同じ封のまま送り直す（mobile/launchInbox.ts）。
 * 版 29 の前からある行は封を持たないので、送り直さない。
 */
const V31_MOBILE_LAUNCH_ANSWERS_SQL = `
alter table mobile_launches add column sealed_answer text;
alter table mobile_launches add column ok integer;
alter table mobile_launches add column answered integer not null default 0;
`;

/**
 * この PC が上げた本文の世代の控え（版 32）。
 * R2 の鍵名は世代の `/index` の鍵の HMAC なので、世代を回した後に上げ直した本文は、世代ごとに別の鍵名で残る。
 * ゴミ箱の掃除（sync/trashSweep.ts）は、ここから上げた世代を引いて鍵名を求め直し、DELETE /blobs で消す。
 * ledger_key は台帳（file_sync）と同じ形の鍵（sync/ledgerKey.ts）で、DB の外には出さない。
 * 端末ローカルの表で、同期しない。
 */
const V32_BLOB_UPLOADS_SQL = `
create table blob_uploads (ledger_key text not null, epoch integer not null, primary key (ledger_key, epoch));
`;

/**
 * スマホの依頼で起動した会話の印（版 33、試作 F1）。
 * session_id は起動した会話の ID、permission_mode は依頼の権限モード（空は既定）。起動できなかった依頼はどちらも null。
 * 会話の一覧はこれを引いて SessionDto.fromPhone を載せる（ラベル「スマホから」）。
 * 共有の sessions に列を足すと同期の形が変わるので、起動した PC のローカルの表に置く。他の PC ではラベルが付かない。
 */
const V33_MOBILE_LAUNCH_SESSION_SQL = `
alter table mobile_launches add column session_id text;
alter table mobile_launches add column permission_mode text;
create index mobile_launches_session on mobile_launches(session_id);
`;

/**
 * 同じ URL の Artifact を、2 台が別々の ID で記録したときの付け替え（版 34）。
 * artifacts.url は unique なので、同期で到着した方とこの PC の方のどちらかしか残せない。ID の小さい方を残す（sync/apply.ts の settleArtifactUrl）。
 * alias_id は残さなかった方の ID、artifact_id は残した方の ID である。その ID を指す版が後から到着したら、残した方へ付け替える。
 * 端末ローカルの表で、同期しない。どの PC も、両方の行を受け取った時点で同じ表を作る。
 */
const V34_ARTIFACT_ALIASES_SQL = `
create table artifact_aliases (alias_id text primary key, artifact_id text not null);
`;

/**
 * 本文を DB に持つエージェント（opencode）の本文（版 35）。
 * opencode の本文は serve の API（`/api/session/{id}/message`）から読み、正規化したイベント（TranscriptEvent）にして、ここに 1 行 1 イベントで写す（provider/opencode/transcript/）。
 * opencode の SQLite は読まない。
 * 位置（session_id、agent_key、seq）は event_index と同じ番号で、agent_key は主線なら空、サブエージェントなら agentId である。
 * 書くのは索引の書き手（indexer/write.ts）だけで、event_index と同じ取引で書く。読むのは transcript/stored.ts である。
 * event_index に本文の列を足さずに別の表にしたのは、Claude の行（本文はファイルにある）に空の列を増やさず、本文を持つ行だけをこの表で数え、消し、作り直せるようにするためである。
 * 端末ローカルの表で、同期しない（ほかの PC へは opencode の export を上げる。段 E）。
 */
const V35_AGENT_EVENTS_SQL = `
create table agent_events (
  session_id text not null,
  agent_key text not null,
  seq integer not null,
  body text not null,
  primary key (session_id, agent_key, seq)
) without rowid;
`;

/**
 * 最後の入力・返答の時刻（版 36）。終わった会話の見出しの「終了 N 分前」はこれで数える（ui の presentLeadCard）。
 * last_ts は本文の最後の記録の時刻で、返答の後に書かれる system の記録（離席中の要約など）でも進むので、別の列にする。
 * 主線の発言（user）と返答（assistant）の時刻の最大で、索引の書き手（indexer/write.ts）が書く。今ある行は event_index から埋める。
 * 端末ローカルの表で、同期しない。
 */
const V36_LAST_TURN_TS_SQL = `
alter table session_stats add column last_turn_ts integer;
update session_stats set last_turn_ts = (select max(e.ts) from event_index e
  where e.session_id = session_stats.session_id and e.parent_agent is null and e.kind in ('user', 'assistant'));
`;

/**
 * 本文の索引（transcript_files）に、どのエージェントの本文かを持たせる列（版 37）。
 * 索引が複数のファイル型のエージェントを受けるので、保存先から消えた本文の片付けや読み手の選び分けが、エージェントごとにできるようにする。
 * 今ある行はすべて Claude Code の本文である（ファイル型は Claude だけだった）。端末ローカルの表で、同期しない。
 */
const V37_TRANSCRIPT_FILES_AGENT_SQL = `
alter table transcript_files add column agent text not null default 'claude-code';
`;

/**
 * 版 38。config_unsent の kind に 'unknown-key'（知らない鍵）を足す。
 * 表は端末ローカルの「送らなかった項目」。check 制約を替えるので作り直し、中身（「それでも送る」の印を含む）は写す。
 */
const V38_CONFIG_UNSENT_UNKNOWN_KEY_SQL = `
create table config_unsent_new (
  id text primary key,
  kind text not null check (kind in ('permission-rule','secret','unknown-key')),
  item_id text not null,
  label text not null,
  reason text not null,
  content_sha256 text not null,
  allowed integer not null default 0,
  found_at integer not null
);
insert into config_unsent_new select id, kind, item_id, label, reason, content_sha256, allowed, found_at from config_unsent;
drop table config_unsent;
alter table config_unsent_new rename to config_unsent;
`;

/**
 * 版 39 は、エージェントが notify_user で知らせた未読の表を足す。
 * ローカルだけの表で、同期しない。count は開くまでにたまった回数、latest_text と latest_at は最後の知らせである。
 * session_activity とは分ける。あちらは索引の作り直しで積み直すが、未読は利用者がまだ見ていないという事実なので、作り直しで消えてはならない。
 * セッションを消すとき（sessions/trash.ts）に、行も片付ける。
 */
/**
 * MCP の create_session で起動した会話の起動元（呼んだセッション）。ローカルだけの表で、同期しない。
 * 引き継ぎ（handoff）で起動した会話は残さない。画面は起動元の下に入れ子で並べる。
 */
/**
 * 同じ会話がほかの PC で別の ID を持つときの読み替え（版 42）。
 * alias_id は到着した ID、session_id はこの PC の ID、merged_at は読み替えを覚えた時刻である（sync/apply.ts の settleSessionId）。
 * 端末ローカルの表で、同期しない。
 */
const V42_SESSION_ALIASES_SQL = `
create table session_aliases (alias_id text primary key, session_id text not null, merged_at integer not null);
`;

// 未送信の行は少ないのに、数えるたびに changes を全部読んでいた。送るときの並び（seq）も同じ索引で引ける。
const V41_CHANGES_UNPUSHED_SQL = `
create index changes_unpushed on changes(seq) where pushed_at is null;
`;

const V40_SESSION_SPAWNS_SQL = `
create table session_spawns (
  session_id text primary key,
  parent_id text not null,
  created_at integer not null
);
`;

/**
 * 版 47。session_spawns を同期の共有表にする（別の PC への起動と結果の返却、D17）。
 * 足す列：parent_device_id と child_device_id（親と子の会話がある PC）、relay（結果を返し続けるか、on か off）、closed_at（off にした時刻）、
 * 共有表の三つ組（updated_at、deleted_at、origin_device）。
 * 既存の行の親と子の PC は、マイグレーションからは自分の device_id が読めないので null のまま置き、起動時にこの PC の ID で埋める（sessions/spawns.ts の backfillSpawnDevices）。
 * 埋める前の行は、同期の行としてまだ上げない。
 * 同期する表には check を付けない。後の版が値を足しても、古い PC の適用が落ちないようにするためである。
 * 古い版の PC はこの表を共有表として知らないので、到着した行を知らない表として捨てる（sync/apply.ts）。ローカルの表の中身は触られない。
 * 列の追加に not null の既定が要るので、表を作り直す。
 */
const V49_PEER_LAUNCHES_SQL = `
create table peer_launches (
  id text primary key,
  from_device text not null,
  handled_at integer not null,
  result text not null,
  sealed_answer text,
  ok integer,
  answered integer not null default 0,
  session_id text,
  parent_session_id text
);
create index peer_launches_session on peer_launches(session_id);
`;

/**
 * 別の PC から起動された会話の、結果の返却の状態（ローカルだけの表、T6）。
 * peer_relay は会話 1 つに 1 行で、頼みの ID と頼んだ PC、結果の連番（seq）の最後の値、呼び出し元が入れたターンの印（armed_at）、終わりを返したか（ended）を持つ。
 * seq はここに持つので、再起動をまたいでも重複しない。
 * peer_relay_out は書いた結果の封で、Worker へ到着するまで送り直す。
 */
const V50_PEER_RELAY_SQL = `
create table peer_relay (
  session_id text primary key,
  request_id text not null,
  from_device text not null,
  seq integer not null default 0,
  armed_at integer,
  ended integer not null default 0,
  title text not null default '',
  created_at integer not null
);
create table peer_relay_out (
  request_id text not null,
  seq integer not null,
  payload text not null,
  sent integer not null default 0,
  created_at integer not null,
  primary key (request_id, seq)
);
`;

const V47_SESSION_SPAWNS_SYNC_SQL = `
create table session_spawns_v47 (
  session_id text primary key,
  parent_id text not null,
  created_at integer not null,
  parent_device_id text,
  child_device_id text,
  relay text not null default 'on',
  closed_at integer,
  updated_at integer not null default 0,
  deleted_at integer,
  origin_device text not null default ''
);
insert into session_spawns_v47 (session_id, parent_id, created_at, updated_at)
  select session_id, parent_id, created_at, created_at from session_spawns;
drop table session_spawns;
alter table session_spawns_v47 rename to session_spawns;
`;

/**
 * 版 48。別の PC へ置いた起動の頼みと、呼び出し元の会話へまだ渡していない報告（T7）。ローカルだけの表で、同期には載らない。
 * peer_outbox は頼み 1 件に 1 行で、受け取り済みの結果の連番（received_seq）を覚えて二重に入れないために使う。
 * peer_deliveries は送り込む入力の保留分で、呼び出し元がターンの最中や停止中のときに残す。seq が 0 の行は答え（断りと期限切れ）である。
 * notice_held は呼び出し元が止まっているときに、notice_gone は呼び出し元が消えているときに、未読と通知へ出す短い文である。
 */
const V48_PEER_OUTBOX_SQL = `
create table peer_outbox (
  request_id text primary key,
  to_device text not null,
  caller_session_id text not null,
  state text not null default 'requested',
  child_session_id text,
  title text,
  reason text,
  received_seq integer not null default 0,
  seen_seq integer not null default 0,
  created_at integer not null,
  updated_at integer not null
);
create table peer_deliveries (
  id integer primary key autoincrement,
  request_id text not null,
  seq integer not null,
  caller_session_id text not null,
  text text not null,
  notice_held text not null,
  notice_gone text not null,
  notified integer not null default 0,
  created_at integer not null,
  delivered_at integer,
  unique (request_id, seq)
);
create index peer_deliveries_open on peer_deliveries (caller_session_id) where delivered_at is null;
`;

/**
 * 版 54。呼ぶ側の頼みの種類（T8 の続き）。launch は起動、send と stop は起動した会話への入力と停止（D16）。
 * send と stop の答えは、起動の答えと違って結び付きを作らない。受け取ったら終わりで、断られたときだけ呼び出し元へ理由を返す。
 */
const V54_PEER_OUTBOX_OP_SQL = `
alter table peer_outbox add column op text not null default 'launch';
`;

/**
 * 版 55。
 * 外のできごとで動く結び付け（#563）。
 * ローカルだけの表で、同期には載らない。
 * event_bindings の inbox_private_key と hook_secret は秘密で、DTO にも同期にもログにも出さない。
 * event_deliveries は、GitHub の x-github-delivery を結び付けごとに覚え、再送された荷物を二度動かさないための表である。
 * session_prs は、会話が持つ PR の印である。
 * state が active のものだけが、レビューの宛先になる。
 * session_states.candidate_wake_on は、Paused の提案に添えた起動する条件（WakeOn の JSON）である。
 */
const V55_EVENT_BINDINGS_SQL = `
create table event_bindings (
  id text primary key,
  inbox_id text not null,
  inbox_public_key text not null,
  inbox_private_key text not null,
  webhook_id integer,
  hook_secret text,
  source text not null,
  action text not null,
  prompt text not null,
  pass_body integer not null default 0,
  allow_authors text not null default '[]',
  state text not null check (state in ('draft','active','held','error')),
  from_session_id text,
  created_at integer not null,
  expires_at integer
);
create index event_bindings_inbox on event_bindings(inbox_id);
create table event_runs (
  id text primary key,
  binding_id text not null,
  planned_at integer not null,
  started_at integer not null,
  ended_at integer,
  result text not null,
  session_id text,
  error text
);
create index event_runs_of on event_runs(binding_id, started_at);
create table event_deliveries (
  binding_id text not null,
  delivery_id text not null,
  seen_at integer not null,
  primary key (binding_id, delivery_id)
);
create index event_deliveries_seen on event_deliveries(seen_at);
create table session_prs (
  session_id text not null,
  repo text not null,
  pr integer not null,
  state text not null check (state in ('draft','active')),
  claimed_at integer not null,
  primary key (session_id, repo, pr)
);
create index session_prs_of on session_prs(repo, pr, state);
alter table session_states add column candidate_wake_on text;
`;

/**
 * 版 56。
 * GitHub の webhook と Worker の受け箱の後片付けの保留分（#563）。
 * ローカルだけの表で、同期には載らない。
 * 受け箱を使う最後の結び付けが消えたとき、その受け箱（と GitHub の webhook）を外す仕事をここに預ける。
 * 外すのに失敗しても、結び付けの行はもう無いので、この行が次の試しの手がかりになる。
 * 秘密の値は持たない。
 * 外すのに要るのは、受け箱の ID と webhook の ID だけである。
 */
const V56_EVENT_HOOK_ORPHANS_SQL = `
create table event_hook_orphans (
  inbox_id text primary key,
  repo text,
  webhook_id integer,
  created_at integer not null
);
`;

/**
 * 版 57。
 * run の行に、その run の PC が見ている状態を載せる列を足す。
 * ほかの PC のサイドバーが、点（作業中・入力待ち・休み）と待ちの時間に使う。
 * live_status は busy、waiting、idle（null は未知）、live_reason は permission、limit、reset（null は理由なし）、live_at はその状態になった時刻である。
 * 書き手はその run の PC だけで、変わったときだけ書く（runs/liveShare.ts）。
 */
const V57_RUN_LIVE_SQL = `
alter table runs add column live_status text;
alter table runs add column live_reason text;
alter table runs add column live_at integer;
`;

/**
 * 版 58。設定の同期の適用の履歴（2026-11-13 の決定 12、13）。ローカルだけの表で、同期しない。適用 1 回に 1 行。
 * mode は auto（到着した束をサーバが自分で適用した）か manual（Rust 側の命令や hangar config apply で人が適用した）。
 * items は適用した項目（id、kind、label、op）の JSON、generations は対象ごとの控えの世代名（target、name）の JSON、undone は戻した項目の id の JSON。
 * seen は既読の印で、自動の適用だけ 0 で始まる（ヘッダのバッジの数）。from_device は到着した元の端末で、項目の元が 1 つでなければ null。
 */
const V58_CONFIG_HISTORY_SQL = `
create table config_history (
  id integer primary key autoincrement,
  at integer not null,
  from_device text,
  mode text not null check (mode in ('auto', 'manual')),
  items text not null,
  generations text not null,
  undone text not null default '[]',
  seen integer not null default 0
);
create index idx_config_history_at on config_history (at);
`;

/**
 * 版 59。統括が許可の方針に沿って自分で出した許可の記録（docs/design.md「統括」）。ローカルだけの表で、同期しない。答え 1 回に 1 行。
 * 書いてからキーを打ち、打てなければ消す（記録の無い自動の許可を残さない）。90 日より古い行は書くときに捨てる。
 * title はその時点の会話の題名、input はツールの主な引数（2000 字まで）、label は押した行、reason は統括が書いた 1 行、policy_text はその時点の方針の言葉（既定のときは null）。
 */
const V59_AUTO_APPROVALS_SQL = `
create table auto_approvals (
  id text primary key,
  at integer not null,
  session_id text not null,
  title text not null,
  tool text not null,
  input text not null,
  label text not null,
  reason text not null,
  policy_text text
);
create index idx_auto_approvals_at on auto_approvals (at);
`;

/**
 * MCP の delete_session の依頼を、利用者が答えるまで保留する表（#547）。ローカルだけの表で、同期しない。会話 1 つに 1 行。
 */
const V44_DELETE_APPROVALS_SQL = `
create table delete_approvals (
  id text primary key,
  session_id text not null unique,
  from_session_id text,
  requested_at integer not null,
  state text not null,
  decided_at integer,
  failure text
);
`;

/**
 * 版 45。定期の実行の予定と履歴（#549）。ローカルだけの表で、同期には載らない。
 */
const V45_SCHEDULES_SQL = `
create table schedules (
  id text primary key,
  device_id text not null,
  project_id text,
  prompt text not null,
  spec text not null,
  target text not null,
  enabled integer not null,
  next_at integer,
  anchor_at integer not null,
  from_session_id text,
  created_at integer not null,
  updated_at integer not null
);
create index schedules_due on schedules(device_id, enabled, next_at);
create table schedule_runs (
  id text primary key,
  schedule_id text not null,
  planned_at integer not null,
  started_at integer not null,
  ended_at integer,
  result text not null,
  session_id text,
  error text
);
create index schedule_runs_of on schedule_runs(schedule_id, started_at);
`;

/**
 * 版 46。各 PC が自分の様子（アカウントとログインの可否、入っているエージェント、LAN の IP、ホスト鍵の指紋、hangar の版）を JSON で載せる列。
 * 同期の行の鍵で封じて送られるので、Worker は読めない。この列を知らない古い版は、到着した行の列を落とす（sync/apply.ts）。
 */
const V46_DEVICE_STATUS_SQL = `
alter table devices add column status text;
`;

/**
 * 版 61。notify_user の保留分（live/unreadHold.ts）を残す表。ローカルだけで、同期しない。
 * 保留分はターンを抜けるまでのメモリの値で、サーバを止めると消えて知らせも未読の数も出なかった。起動時に読み戻す。
 */
const V61_UNREAD_HOLD_SQL = `
create table unread_hold (
  session_id text primary key,
  text text not null,
  sent text not null,
  unread integer not null,
  count integer not null,
  meta text not null
);
`;

const V39_SESSION_UNREAD_SQL = `
create table session_unread (
  session_id text primary key,
  count integer not null,
  latest_text text,
  latest_at integer not null
);
`;

/**
 * 版 43。session_states にピン留めの時刻（pinned_at）を足す（2026-11-02）。
 * ピンは利用者が決める会話の属性で、2 台の PC で同期するので、状態や移した先と同じ行に置く。null は留めていないこと。
 * 版 25 と同じく列を足すだけなので、クラウド（Worker）にマイグレーションは要らず、互換の版も変えない。
 */
const V43_SESSION_PINNED_SQL = `
alter table session_states add column pinned_at integer;
`;

/**
 * 版 52。別の PC への起動の承認待ち（D8）。ローカルだけの表で、同期しない。頼みの 1 件に 1 行（id は頼みの request_id）。
 * request は封じる前の頼みの中身（JSON）で、承認されたら封じて置く。承認待ちの間は呼び出し元の PC にだけ残る。
 * state は pending、approved、denied、timeout、failed。答えた行は、画面が結果を見せる間だけ残して外す。
 * 期限は created_at から決まるので、hangar を再起動しても同じに決まる。
 */
const V52_PEER_APPROVALS_SQL = `
create table peer_approvals (
  id text primary key,
  caller_session_id text not null,
  to_device text not null,
  to_name text not null,
  project_id text,
  scratch integer not null default 0,
  request text not null,
  created_at integer not null,
  state text not null default 'pending',
  decided_at integer
);
create index peer_approvals_state on peer_approvals (state);
`;

/**
 * 版 53。SSH の予備の経路（T11）。ローカルだけの表で、同期には載らない。
 * peer_outbox.via は頼みを置いたときに決めた経路（cloud か ssh）で、送った後に乗り換えない。
 * peer_ssh_requests は SSH のトンネル越しに受けた頼みの保存先（Worker の peer_launches の代わり）で、
 * 受け取り（claimed）、答え（sealed_answer）、結果の行（peer_ssh_results）をこの PC で保持する。呼ぶ側は /peer の outbox と results で取りに来る。
 */
const V53_PEER_SSH_SQL = `
alter table peer_outbox add column via text not null default 'cloud';
create table peer_ssh_requests (
  id text primary key,
  from_device text not null,
  sealed text not null,
  status text not null default 'pending',
  sealed_answer text,
  created_at integer not null,
  updated_at integer not null
);
create index idx_peer_ssh_requests_from on peer_ssh_requests (from_device, updated_at);
create table peer_ssh_results (
  request_id text not null,
  seq integer not null,
  sealed text not null,
  created_at integer not null,
  primary key (request_id, seq)
);
`;

/**
 * 版 60：event_index に、対応する event_fts の行の rowid（fts_rowid）を持たせる。
 * 作り直しと削除で event_fts を消すとき、位置（session_id、agent_id）で引くと、FTS5 の unindexed の列には索引が無いので中身の表を全部なめる。
 * rowid で引けば、消す行の数だけで済む（docs/design.md の「索引」）。
 * 0 は検索の行を持たないイベント（meta、本文の無い発言など）、null はこの版より前に積んだ行で、どの行を指すか分からない。
 * 今ある行は埋め戻さない。null の行がある位置は、次の作り直しで今までどおり位置ごとに消し、積み直した後は rowid で引けるようになる。
 */
const V60_EVENT_FTS_ROWID_SQL = `
alter table event_index add column fts_rowid integer;
`;

/**
 * 版 62。session_states に事実ごとの書いた時刻を足す（2026-11-18）。
 * 1 行に独立した事実（状態、提案、移した先、ピン、削除の印）が入っているので、行ごとの後勝ちでは、
 * 同期が到着する前に 2 台が別の事実を書くと片方が消える。取り込みは事実ごとに新しい方を採る（sync/apply.ts の mergeFacts）。
 * 削除の印は trashed_at と restored_at で合わせる（mergeTrash）ので、ここには足さない。
 * 既存の行は null のままにする。null は時刻 0 として比べ、同じ時刻は行の時刻で決めるので、移る前の行はこれまでどおり行ごとの後勝ちになる。
 * 列を足すだけなので、クラウド（Worker）にマイグレーションは要らず、互換の版も変えない。
 */
/**
 * 版 67。未読を 2 台で同期する（2026-11-21、未読の同期）。
 * ローカルだけの表（session_unread）をやめ、session_states の 1 つの事実（unread_changed_at が時刻）として持つ。
 * 事実ごとの後勝ち（sync/apply.ts の mergeFacts）に乗るので、積むのも既読も、どちらの PC で書いても到着した側で同じになる。
 * unread_kind は最後の知らせの場面（done・ask・progress、未読に戻したときは null）、unread_device は数えた PC である。
 * 受け取った PC は、場面で自分の知らせ方の決まりを引き、数えた PC でほかの PC の会話の未読かを見分ける。
 * 列を足すだけなので、クラウド（Worker）にマイグレーションは要らない（行は封じて運ぶ）。
 * コピーした行は changes に積まない。次に積むか既読にしたときに、行ごと送る。
 */
const V67_UNREAD_SYNC_SQL = `
alter table session_states add column unread_count integer;
alter table session_states add column unread_text text;
alter table session_states add column unread_at integer;
alter table session_states add column unread_kind text;
alter table session_states add column unread_device text;
alter table session_states add column unread_changed_at integer;
update session_states set
  unread_count = (select u.count from session_unread u where u.session_id = session_states.session_id),
  unread_text = (select u.latest_text from session_unread u where u.session_id = session_states.session_id),
  unread_at = (select u.latest_at from session_unread u where u.session_id = session_states.session_id),
  unread_changed_at = (select u.latest_at from session_unread u where u.session_id = session_states.session_id)
  where session_id in (select session_id from session_unread where count > 0);
insert into session_states (session_id, updated_at, origin_device, unread_count, unread_text, unread_at, unread_changed_at)
  select u.session_id, u.latest_at, coalesce(s.home_device, s.origin_device), u.count, u.latest_text, u.latest_at, u.latest_at
  from session_unread u join sessions s on s.id = u.session_id
  where u.count > 0 and not exists (select 1 from session_states st where st.session_id = u.session_id);
drop table session_unread;
`;

const V62_SESSION_STATE_FACT_AT_SQL = `
alter table session_states add column status_changed_at integer;
alter table session_states add column candidate_changed_at integer;
alter table session_states add column project_changed_at integer;
alter table session_states add column pinned_changed_at integer;
`;

/**
 * 版 63。別の PC から起動された会話の、結果の返却の行に、終わった時刻を足す（peer/relay.ts）。
 * 掃除は終わった時刻から数え、到着していない控えがある行は消さない。前は作った時刻から数えたので、起動から 7 日を過ぎて終えると、控えより先に行が消えて ended が到着しなかった。
 * 終わっている行は、作った時刻を終わった時刻とみなす。
 * 行が先に消えて送れなくなった控えは、受けた頼みの記録（peer_launches）から頼んだ PC が分かれば、終わった行を作り直して送れるようにする。分からなければ外す。
 */
const V63_PEER_RELAY_ENDED_AT_SQL = `
alter table peer_relay add column ended_at integer;
update peer_relay set ended_at = created_at where ended = 1;
insert or ignore into peer_relay (session_id, request_id, from_device, seq, armed_at, ended, ended_at, title, created_at)
  select l.session_id, o.request_id, l.from_device, max(o.seq), null, 1, max(o.created_at), '', min(o.created_at)
  from peer_relay_out o join peer_launches l on l.id = o.request_id
  where l.session_id is not null and not exists (select 1 from peer_relay r where r.request_id = o.request_id)
  group by o.request_id;
delete from peer_relay_out where not exists (select 1 from peer_relay r where r.request_id = peer_relay_out.request_id);
`;

/**
 * 非対話の会話（claude -p などのバッチ）の印。端末ローカルの session_stats に持ち、同期しない。
 * 1 は本文の entrypoint が sdk- で始まるものだけの会話、0 はそれ以外、null はまだ決めていない会話である。
 * 今ある行は null のまま残し、索引の埋め戻し（indexer/headless.ts の backfillHeadless）が本文の先頭と末尾を読んで埋める。
 */
const V64_SESSION_HEADLESS_SQL = `
alter table session_stats add column headless integer;
`;

/**
 * 版 65：event_index が行ごとに持っていたファイルのパス（file_path_ref、平均 135 字）を、別の表 event_paths の番号（path_id）で指す。
 * 同じファイルの行は 1 つのパスを指すので、パスの文字は索引が何百万行になっても、ファイルの数（数千）だけになる。
 * 開くときは表と列を足すだけにする。行を書き直すと、大きな DB（行が百万単位）で起動が十数秒止まるので、行への番号振りは起動後に背面で数千行ずつ進める（db/pathRef.ts の startPathRefFill）。
 * 旧い列（file_path_ref）は NOT NULL で後から外せず、落とすと表の書き直しと VACUUM が要る。新しい行は空の文字を入れ、番号を振った行も空にする。埋め終えるまでは、番号が null の行を旧い列で読む。
 * 控えは当てる前に取り、そこでは索引を抜いてある（db/backup.ts）。
 */
const V65_EVENT_PATH_REF_SQL = `
create table event_paths (
  id integer primary key,
  path text not null unique
);
alter table event_index add column path_id integer;
`;

/**
 * 版 66：event_fts の text の末尾に区切りの文字（search/ftsTail.ts の FTS_TAIL）を足す仕事の、進み具合の印を置く。
 * 積むときは writeBatch が足す。今ある行は、起動の後に背面で少しずつ足す（search/ftsTailBackfill.ts）。
 * ここで一度に update すると、実データ（百万行台）で数分かかり、サーバが立たない。
 */
const V66_FTS_TAIL_SQL = `
insert into settings_local (key, value) values ('fts_tail_backfill_rowid', '0') on conflict(key) do nothing;
`;

/**
 * スキーマのマイグレーション一覧。version の昇順で一度だけ適用する。
 * 先頭は起点である。スキーマを変えるときは、起点を書き換えずに、次の版を末尾に足す。
 * 起点の SQL に残る sessions.name と sessions.memo は、版 17 が落とす。
 */
/**
 * 版 68。session_states にミュートの時刻（muted_at）と、その事実の時刻（muted_changed_at）を足す（2026-11-21、静かな会話）。
 * ミュートは利用者が決める会話の属性で、2 台の PC で同期するので、ピン留めと同じ行に置く。null はミュートしていないこと。
 * 列を足すだけなので、クラウド（Worker）にマイグレーションは要らない。
 */
const V68_SESSION_MUTED_SQL = `
alter table session_states add column muted_at integer;
alter table session_states add column muted_changed_at integer;
`;

/**
 * 版 84。会話が裏のプロセスへ移ったとき（Claude の continued-in）の、元の ID の別名（indexer/continuedIn.ts）。
 * alias_id は元の会話の ID（provider_session_id）、session_id はつなぎ替えた hangar の会話の ID である。
 * 元の本文や history.jsonl の行を後で読んでも、別の行を作らずに同じ会話へ当てるために引く（indexer/write.ts の sessionRow）。
 * 端末ローカルの表で、同期しない。つなぎ替えた行そのもの（provider_session_id）は sessions の同期でほかの PC へ伝わる。
 */
const V84_PROVIDER_SESSION_ALIASES_SQL = `
create table provider_session_aliases (provider text not null, alias_id text not null, session_id text not null, created_at integer not null, primary key (provider, alias_id));
`;

/**
 * 版 85。schedules に、届かなかった予定を利用者が確認済みにした時刻（confirmed_at）を足す（予定の画面の作り直し）。
 * すでに停止中の 1 回だけの予定は確認済みにする。更新した直後に、過去の分が並ぶのを避けるためである。
 */
const V85_SCHEDULE_CONFIRMED_SQL = `
alter table schedules add column confirmed_at integer;
update schedules set confirmed_at = updated_at where enabled = 0 and json_extract(spec, '$.kind') = 'once';
`;

/**
 * 版 82。session_states に、リマインダーの時刻が来たときの動き（on_reminder と candidate_on_reminder）を足す（2026-12-01、Paused の自動再開）。
 * 値は resume（時刻が来たら hangar が自動で再開する）か notify（行を出すだけ）で、Paused の状態と提案だけが持つ。同期する列で、事実の単位は状態と提案のそれぞれに含める（sessions/stateFacts.ts）。
 * 既存の Paused と提案は notify にする。古い会話が、更新の後にいきなり動き出さないようにするためである。
 * 日付はあるが時刻の無い Paused と提案には、時刻 09:00 を補う（時刻を必須にしたため）。日付の無い Paused はそのままにする。
 * 列を足すだけなので、クラウド（Worker）にマイグレーションは要らない。
 */
const V82_ON_REMINDER_SQL = `
alter table session_states add column on_reminder text;
alter table session_states add column candidate_on_reminder text;
update session_states set on_reminder = 'notify' where status = 'paused';
update session_states set candidate_on_reminder = 'notify' where candidate_status = 'paused' and candidate_at is not null;
update session_states set return_time = '09:00' where status = 'paused' and return_on is not null and return_time is null;
update session_states set candidate_return_time = '09:00' where candidate_status = 'paused' and candidate_return_on is not null and candidate_return_time is null;
`;

/**
 * 版 83。session_states にサイドバーの非表示の時刻（hidden_at）と、その事実の時刻（hidden_changed_at）を足す（2026-12-02、会話ごとの非表示）。
 * 非表示は利用者が決める会話の属性で、ピン留めと同じく 2 台の PC で同期するので、同じ行に置く。null は非表示にしていないこと。
 * ミュートとは別の印で、通知と未読には影響しない。
 * 列を足すだけなので、クラウド（Worker）にマイグレーションは要らない。
 */
const V83_SESSION_HIDDEN_SQL = `
alter table session_states add column hidden_at integer;
alter table session_states add column hidden_changed_at integer;
`;

/**
 * 版 75。session_states にスヌーズの時刻（snoozed_at）と、その事実の時刻（snoozed_changed_at）を足す（2026-11-30、完了までスヌーズ）。
 * スヌーズは利用者が決める会話の属性で、ミュートと同じく 2 台の PC で同期するので、同じ行に置く。null はスヌーズしていないこと。
 * 列を足すだけなので、クラウド（Worker）にマイグレーションは要らない。
 */
const V75_SESSION_SNOOZED_SQL = `
alter table session_states add column snoozed_at integer;
alter table session_states add column snoozed_changed_at integer;
`;

/**
 * 版 71。別の PC への起動の承認待ちの表（版 52）を外す。
 * 別のプロジェクトやクイックセッションへの起動も承認を挟まず頼みとして通すので、承認待ちの行は作らなくなった（2026-11-21）。
 * ローカルだけの表で同期しないので、クラウド（Worker）のマイグレーションは要らない。
 */
const V71_DROP_PEER_APPROVALS_SQL = `
drop index if exists peer_approvals_state;
drop table if exists peer_approvals;
`;

/** いま開いて見ている会話を 2 台で共有する（live/viewingShare.ts）。devices のこの PC の行に、会話の id の JSON の配列と、書いた時刻を置く。 */
const V69_DEVICE_VIEWING_SQL = `
alter table devices add column viewing text;
alter table devices add column viewing_at integer;
`;

/**
 * 版 70。run の行に、裏だけが動いている印（LiveAsideDto の JSON）を足す。
 * 本体は入力を受け付けていて、裏の Bash やサブエージェントだけが動いている間、ほかの PC のサイドバーも薄い点にするためである。
 * null は印が無いこと。書き手は live_status と同じくその run の PC だけ（runs/liveShare.ts）。列を足すだけなので、Worker の変更は要らない。
 */
const V70_RUN_LIVE_ASIDE_SQL = `
alter table runs add column live_aside text;
`;

/**
 * 版 72。session_stats に、記録から出した文脈の量（context_tokens）とそのモデル（context_model）を足す。
 * statusline は動いている間しか到着しないので、止まった会話、hangar の外で動かした会話、別 PC の会話の輪と数字はこの値で出す。
 * 値は索引が最後の返答から付ける。今ある行は null のまま残り、次に本文が読み直されたときに埋まる。
 */
const V72_SESSION_CONTEXT_SQL = `
alter table session_stats add column context_tokens integer;
alter table session_stats add column context_model text;
create index session_live_stats_model on session_live_stats (model, updated_at);
`;

/** ほかの PC の会話から開く SSH のシェルタブ（ローカルだけの表、同期しない）と、PC ごとの上書きの Host 名。 */
const V73_REMOTE_SHELL_SQL = `
create table remote_tabs (
  id text primary key,
  session_id text not null,
  device_id text not null,
  remote_name text not null,
  title text not null,
  created_at integer not null,
  closed_at integer,
  kill_pending integer not null default 0
);
create index remote_tabs_open on remote_tabs (session_id, created_at) where closed_at is null;
create table remote_ssh_hosts (
  device_id text primary key,
  host text not null,
  updated_at integer not null
);
`;

/**
 * 版 74。アカウントの使用率（5 時間と週）を、アカウントの名前ごとに 1 行で 2 台に共有する表。
 * 使用率はアカウントに付く値だが、到着するのはこの PC の statusline（Claude）と app-server・rollout（Codex）だけなので、別の PC で使った分がこの PC の計器に出なかった。
 * 主キーは `<agent>:<アカウントの名前>`（usage/share.ts の usageShareId）。アカウントの一覧は PC ごとの設定なので、名前で結ぶ（#846 の顔と同じ）。
 * 期間は RateWindowDto の JSON（無い期間は null）。observed_at は観測の時刻で、読む側はこの PC の観測と比べて新しい方を出す。
 * 同期する表には check を付けない。古い版の PC は知らない表の行を捨てる（sync/apply.ts）。
 */
const V74_ACCOUNT_USAGE_SQL = `
create table account_usage (
  id text primary key,
  agent text not null,
  account_name text not null,
  five_hour text,
  seven_day text,
  plan text,
  observed_at integer not null,
  updated_at integer not null,
  deleted_at integer,
  origin_device text not null
);
`;

/**
 * 版 76。PC ごとの、アカウントのログインの状態を 2 台に共有する表（2026-11-30）。
 * 別の PC の設定から「この PC のどのアカウントがログイン済みか」を知るための土台である。
 * 主キーは `<device_id>:<agent>:<アカウントの名前>`（config/loginShare.ts の loginShareId）。アカウントの一覧は PC ごとの設定なので、名前で結ぶ。
 * 入れるのは `claude auth status --json` の範囲（ログインの有無、表示用のメール、プラン、読んだ時刻）だけで、トークンも URL もコードも入れない。
 * 同期する表には check を付けない。古い版の PC は知らない表の行を捨てる（sync/apply.ts）。封じた行で運ぶので、Worker の更新は要らない。
 */
const V76_ACCOUNT_LOGINS_SQL = `
create table account_logins (
  id text primary key,
  device_id text not null,
  agent text not null,
  account_name text not null,
  logged_in integer not null,
  email text,
  plan text,
  checked_at integer not null,
  updated_at integer not null,
  deleted_at integer,
  origin_device text not null
);
`;

/** 別の PC の画面からログインを頼むために、ログインの途中の状態（走っているか、URL、断られた数）を account_logins に足す。同期する表なので check は付けない。 */
const V77_ACCOUNT_LOGIN_RUNNING_SQL = `
alter table account_logins add column login_running integer not null default 0;
alter table account_logins add column login_url text;
alter table account_logins add column login_rejected integer not null default 0;
`;

/**
 * 版 78。仮に進めた質問（asks/held.ts）を 2 台に共有する表（2026-11-30）。
 * 推奨の案で仮に進めた AskUserQuestion の 1 回の呼び出しが 1 行で、「このままにする」を押すか、会話を Done にするか削除するまで残す。
 * questions は問いごとの { question, header, options, chosen } の JSON、reason は仮に進んだ理由（later か away）、at は仮に進めた時刻。
 * 書くのは会話が動いている PC（device_id）で、どちらの PC の画面からも消せる。
 * 同期する表には check を付けない。封じた行で運ぶので Worker の更新は要らず、古い版の PC は知らない表の行を捨てる（sync/apply.ts）。
 */
const V78_HELD_ASKS_SQL = `
create table held_asks (
  id text primary key,
  session_id text not null,
  device_id text not null,
  questions text not null,
  context text,
  reason text not null,
  at integer not null,
  updated_at integer not null,
  deleted_at integer,
  origin_device text not null
);
create index held_asks_session on held_asks (session_id);
`;

/**
 * 版 79。devices の行に「任せる」の点灯（away_on）と、その変化の時刻（away_at）を足す（2026-11-30）。
 * 点灯と消灯を 2 台で共有するためである（live/awayShare.ts）。新しい変化が勝つ。輪の時間（deferAt）は共有しない。
 * 列を足すだけなので、列を知らない古い版の PC は取り込みで捨てる。
 */
const V79_DEVICE_AWAY_SQL = `
alter table devices add column away_on integer;
alter table devices add column away_at integer;
`;

/**
 * 版 80。使用制限のリセットの後に、hangar が続きの指示を自動で送った印を session_limits に足す（sessions/limitResume.ts）。端末ローカルで、同期しない。
 * - auto_sent_at は送った時刻（ミリ秒）。同じ行には二度送らない。
 * - auto_failed_at は、送れなかった、または送ったのに動かなかった時刻。真の行は今までどおりリセット済みとして見せ、もう送らない。
 * 新しく当たった行（hit_at が変わった行）では、索引が両方を空に戻す（indexer/write.ts）。
 */
const V80_LIMIT_AUTO_RESUME_SQL = `
alter table session_limits add column auto_sent_at integer;
alter table session_limits add column auto_failed_at integer;
`;

/**
 * 版 81。MCP の create_session が準備の問いで止まったときの、利用者の答えを待つ起動（#882）。ローカルだけの表で、同期しない。
 * args は MCP の引数（JSON）、args_key は同じ呼び出し元の同じ引数をまとめるための鍵、ask は準備の問い（JSON）。
 * from_session_id は呼び出し元の会話、launched_by は人のいない起動元（予定など）。
 * device_id は起動先が他の PC のときのその PC、peer_request_id は他の PC から受けた頼みの ID。
 * launching_at は起動中にした時刻で、送った側の写しが起動中のまま固まったかを見るのに使う。
 */
const V81_LAUNCH_APPROVALS_SQL = `
create table launch_approvals (
  id text primary key,
  from_session_id text,
  launched_by text,
  args text not null,
  args_key text not null,
  agent text not null,
  model text,
  ask text not null,
  state text not null,
  requested_at integer not null,
  device_id text,
  peer_request_id text,
  launching_at integer
);
create index idx_launch_approvals_key on launch_approvals (args_key);
`;

export const MIGRATIONS: Migration[] = [
  { version: BASELINE_VERSION, sql: BASELINE_SQL },
  { version: 17, sql: V17_SESSION_NOTES_SQL },
  { version: 18, sql: V18_CONFIG_SYNC_SQL },
  { version: 19, sql: V19_DROP_LEGACY_CONFIG_SQL },
  { version: 20, sql: V20_TODO_SUGGESTION_SQL },
  { version: 21, sql: V21_DROP_SESSION_MEMO_SQL },
  { version: 22, sql: V22_RESUME_CONFLICT_SQL },
  { version: 23, sql: V23_SESSION_LIMITS_SQL },
  { version: 24, sql: V24_PROJECT_REMOTE_SQL },
  { version: 25, sql: V25_SESSION_PLACEMENT_SQL },
  { version: 26, sql: V26_SESSION_TRASH_SQL },
  { version: 27, sql: V27_SESSION_RESTORED_SQL },
  { version: 28, sql: V28_TAKEOVER_SQL },
  { version: 29, sql: V29_MOBILE_LAUNCHES_SQL },
  { version: 30, sql: V30_RUN_REMOTE_URLS_SQL },
  { version: 31, sql: V31_MOBILE_LAUNCH_ANSWERS_SQL },
  { version: 32, sql: V32_BLOB_UPLOADS_SQL },
  { version: 33, sql: V33_MOBILE_LAUNCH_SESSION_SQL },
  { version: 34, sql: V34_ARTIFACT_ALIASES_SQL },
  { version: 35, sql: V35_AGENT_EVENTS_SQL },
  { version: 36, sql: V36_LAST_TURN_TS_SQL },
  { version: 37, sql: V37_TRANSCRIPT_FILES_AGENT_SQL },
  { version: 38, sql: V38_CONFIG_UNSENT_UNKNOWN_KEY_SQL },
  { version: 39, sql: V39_SESSION_UNREAD_SQL },
  { version: 40, sql: V40_SESSION_SPAWNS_SQL },
  { version: 41, sql: V41_CHANGES_UNPUSHED_SQL },
  { version: 42, sql: V42_SESSION_ALIASES_SQL },
  { version: 43, sql: V43_SESSION_PINNED_SQL },
  { version: 44, sql: V44_DELETE_APPROVALS_SQL },
  { version: 45, sql: V45_SCHEDULES_SQL },
  { version: 46, sql: V46_DEVICE_STATUS_SQL },
  { version: 47, sql: V47_SESSION_SPAWNS_SYNC_SQL },
  { version: 48, sql: V48_PEER_OUTBOX_SQL },
  { version: 49, sql: V49_PEER_LAUNCHES_SQL },
  { version: 50, sql: V50_PEER_RELAY_SQL },
  { version: 52, sql: V52_PEER_APPROVALS_SQL },
  { version: 53, sql: V53_PEER_SSH_SQL },
  { version: 54, sql: V54_PEER_OUTBOX_OP_SQL },
  { version: 55, sql: V55_EVENT_BINDINGS_SQL },
  { version: 56, sql: V56_EVENT_HOOK_ORPHANS_SQL },
  { version: 57, sql: V57_RUN_LIVE_SQL },
  { version: 58, sql: V58_CONFIG_HISTORY_SQL },
  { version: 59, sql: V59_AUTO_APPROVALS_SQL },
  { version: 60, sql: V60_EVENT_FTS_ROWID_SQL },
  { version: 61, sql: V61_UNREAD_HOLD_SQL },
  { version: 62, sql: V62_SESSION_STATE_FACT_AT_SQL },
  { version: 63, sql: V63_PEER_RELAY_ENDED_AT_SQL },
  { version: 64, sql: V64_SESSION_HEADLESS_SQL },
  { version: 65, sql: V65_EVENT_PATH_REF_SQL },
  { version: 66, sql: V66_FTS_TAIL_SQL },
  { version: 67, sql: V67_UNREAD_SYNC_SQL },
  { version: 68, sql: V68_SESSION_MUTED_SQL },
  { version: 69, sql: V69_DEVICE_VIEWING_SQL },
  { version: 70, sql: V70_RUN_LIVE_ASIDE_SQL },
  { version: 71, sql: V71_DROP_PEER_APPROVALS_SQL },
  { version: 72, sql: V72_SESSION_CONTEXT_SQL },
  { version: 73, sql: V73_REMOTE_SHELL_SQL },
  { version: 74, sql: V74_ACCOUNT_USAGE_SQL },
  { version: 75, sql: V75_SESSION_SNOOZED_SQL },
  { version: 76, sql: V76_ACCOUNT_LOGINS_SQL },
  { version: 77, sql: V77_ACCOUNT_LOGIN_RUNNING_SQL },
  { version: 78, sql: V78_HELD_ASKS_SQL },
  { version: 79, sql: V79_DEVICE_AWAY_SQL },
  { version: 80, sql: V80_LIMIT_AUTO_RESUME_SQL },
  { version: 81, sql: V81_LAUNCH_APPROVALS_SQL },
  { version: 82, sql: V82_ON_REMINDER_SQL },
  { version: 83, sql: V83_SESSION_HIDDEN_SQL },
  { version: 84, sql: V84_PROVIDER_SESSION_ALIASES_SQL },
  { version: 85, sql: V85_SCHEDULE_CONFIRMED_SQL },
];
