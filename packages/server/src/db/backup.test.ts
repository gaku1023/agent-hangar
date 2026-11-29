import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dbVersionOf as versionOf, nextMigration, seedDbAt as seedAt } from '../../test/oldDb.ts';
import { expectMode, posixIt } from '../../test/platform.ts';
import { backupStamp, DbBackupError, pruneDbBackups } from './backup.ts';
import { MIGRATIONS } from './migrations.ts';
import { openDb } from './open.ts';
import { copyFixtureClaudeDir, SESSION_ALPHA } from '../../test/fixtures.ts';
import { indexFile } from '../../test/claudeIndex.ts';
import { listTranscriptFiles } from '../provider/claude-code/transcript/discover.ts';
import { searchSessions } from '../search/search.ts';
import Database from 'better-sqlite3';

// 製品の一覧が起点だけのあいだは、既存の DB に当てるものが無い。
// 控えは「当てていないものがある既存の DB」で取るので、試験用の仮の次の版を足した一覧で開く。
// LATEST はその仮の版で、LATEST - 1 が製品のいちばん新しい版である。
const NEXT = nextMigration();
const LATEST = NEXT.version;
const WITH_NEXT = [...MIGRATIONS, NEXT];

const AT = new Date(Date.UTC(2026, 9, 7, 6, 30, 0, 123));
const STAMP = '20261007T063000123Z';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-dbbak-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('openDb の控え', () => {
  it('当てていないマイグレーションがあれば、当てる前の DB を backups/db に控える', () => {
    const file = path.join(tmp, 'hangar.db');
    seedAt(file, LATEST - 1);
    openDb(file, { now: () => AT, migrations: WITH_NEXT }).close();
    const dir = path.join(tmp, 'backups', 'db');
    const name = `hangar-v${LATEST - 1}-${STAMP}.db`;
    expect(fs.readdirSync(dir)).toEqual([name]);
    expect(versionOf(path.join(dir, name))).toBe(LATEST - 1);
    expect(versionOf(file)).toBe(LATEST);
    expectMode(path.join(dir, name), 0o600);
  });
  it('新しい DB、当てるものが無い DB、:memory: では控えない', () => {
    const file = path.join(tmp, 'hangar.db');
    openDb(file).close();
    openDb(file).close();
    openDb(':memory:').close();
    expect(fs.existsSync(path.join(tmp, 'backups'))).toBe(false);
  });
  it('控えが取れなければ、マイグレーションを当てずに理由を投げる', () => {
    const file = path.join(tmp, 'hangar.db');
    seedAt(file, LATEST - 1);
    fs.writeFileSync(path.join(tmp, 'blocker'), 'x');
    expect(() => openDb(file, { backupDir: path.join(tmp, 'blocker', 'db'), migrations: WITH_NEXT })).toThrow(DbBackupError);
    expect(versionOf(file)).toBe(LATEST - 1);
  });
  it('控えは新しいものから 5 つ残し、控えの形でないファイルには触れない', () => {
    const dir = path.join(tmp, 'backups', 'db');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(dir, `hangar-v3-2026010${i}T000000000Z.db`), '');
    fs.writeFileSync(path.join(dir, 'mine.db'), 'keep');
    const file = path.join(tmp, 'hangar.db');
    seedAt(file, LATEST - 1);
    openDb(file, { now: () => AT, migrations: WITH_NEXT }).close();
    expect(fs.readdirSync(dir).sort()).toEqual([
      `hangar-v${LATEST - 1}-${STAMP}.db`,
      'hangar-v3-20260103T000000000Z.db', 'hangar-v3-20260104T000000000Z.db', 'hangar-v3-20260105T000000000Z.db', 'hangar-v3-20260106T000000000Z.db',
      'mine.db',
    ].sort());
  });
  it('コピーの置き換えに失敗したら、控えの形のファイルも一時ファイルも残さず、マイグレーションを当てない', () => {
    const file = path.join(tmp, 'hangar.db');
    seedAt(file, LATEST - 1);
    const dir = path.join(tmp, 'backups', 'db');
    const name = `hangar-v${LATEST - 1}-${STAMP}.db`;
    // 控えの名前の場所にディレクトリがあると、一時ファイルからの改名が失敗する。
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    expect(() => openDb(file, { now: () => AT, migrations: WITH_NEXT })).toThrow(DbBackupError);
    expect(versionOf(file)).toBe(LATEST - 1);
    expect(fs.readdirSync(dir)).toEqual([name]);
    expect(fs.statSync(path.join(dir, name)).isDirectory()).toBe(true);
  });
  it('時計が戻って新しい時刻の控えが 5 つ以上あっても、いま取った控えは刈らない', () => {
    const dir = path.join(tmp, 'backups', 'db');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(dir, `hangar-v3-209901${String(i).padStart(2, '0')}T000000000Z.db`), '');
    const file = path.join(tmp, 'hangar.db');
    seedAt(file, LATEST - 1);
    openDb(file, { now: () => AT, migrations: WITH_NEXT }).close();
    expect(fs.readdirSync(dir).sort()).toEqual([
      `hangar-v${LATEST - 1}-${STAMP}.db`,
      'hangar-v3-20990102T000000000Z.db', 'hangar-v3-20990103T000000000Z.db', 'hangar-v3-20990104T000000000Z.db', 'hangar-v3-20990105T000000000Z.db',
    ].sort());
  });
  // シンボリックリンクは Unix でしか作れない（Windows では権限が要る）ので飛ばす。
  posixIt('backups/db がシンボリックリンクなら、リンクの先に何も書かず、マイグレーションを当てない', () => {
    const file = path.join(tmp, 'hangar.db');
    seedAt(file, LATEST - 1);
    const target = path.join(tmp, 'elsewhere');
    fs.mkdirSync(target);
    fs.mkdirSync(path.join(tmp, 'backups'));
    fs.symlinkSync(target, path.join(tmp, 'backups', 'db'));
    expect(() => openDb(file, { now: () => AT, migrations: WITH_NEXT })).toThrow(DbBackupError);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(versionOf(file)).toBe(LATEST - 1);
  });
  // シンボリックリンクは Unix でしか作れないので飛ばす。
  posixIt('刈り込みは、控えの名前をしたシンボリックリンクを消さない', () => {
    const dir = path.join(tmp, 'backups', 'db');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 2; i <= 4; i++) fs.writeFileSync(path.join(dir, `hangar-v3-2026010${i}T000000000Z.db`), '');
    const outside = path.join(tmp, 'outside.db');
    fs.writeFileSync(outside, 'keep');
    fs.symlinkSync(outside, path.join(dir, 'hangar-v3-20260101T000000000Z.db'));
    pruneDbBackups(dir, 1);
    expect(fs.readdirSync(dir).sort()).toEqual(['hangar-v3-20260101T000000000Z.db', 'hangar-v3-20260104T000000000Z.db']);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
  });
});

describe('控えの索引', () => {
  const n = (db: Database.Database, sql: string) => (db.prepare(sql).get() as { c: number }).c;
  it('控えには索引の表の中身を入れず、元の DB はそのまま。控えから戻して読み直すと検索が引ける', () => {
    const claude = copyFixtureClaudeDir();
    try {
      const file = path.join(tmp, 'hangar.db');
      const main = listTranscriptFiles(claude).find((f) => f.sessionId === SESSION_ALPHA && f.agentId === null)!;
      const live = openDb(file);
      indexFile(live, main, { deviceId: 'dev-1' });
      const before = { idx: n(live, 'select count(*) c from event_index'), fts: n(live, 'select count(*) c from event_fts') };
      expect(before.idx).toBeGreaterThan(0);
      expect(before.fts).toBeGreaterThan(0);
      live.close();
      const again = openDb(file, { now: () => AT, migrations: WITH_NEXT });
      // 元の DB は触られない。
      expect(n(again, 'select count(*) c from event_index')).toBe(before.idx);
      expect(n(again, 'select count(*) c from event_fts')).toBe(before.fts);
      again.close();

      const bak = path.join(tmp, 'backups', 'db', `hangar-v${LATEST - 1}-${STAMP}.db`);
      const raw = new Database(bak, { readonly: true });
      expect(n(raw, 'select count(*) c from event_index')).toBe(0);
      expect(n(raw, 'select count(*) c from event_fts')).toBe(0);
      // 索引が指していたパスの表も、控えには残さない（番号で指す表なので、行といっしょに抜く）。
      expect(n(raw, 'select count(*) c from event_paths')).toBe(0);
      // 元から作り直せない表と、作り直しの印は残る。
      expect(n(raw, 'select count(*) c from sessions')).toBe(1);
      expect(n(raw, 'select count(*) c from transcript_files where indexer_version = 0')).toBe(1);
      raw.close();

      // 戻す：控えを DB の場所に置き、読み直す。
      const restored = path.join(tmp, 'restored.db');
      fs.copyFileSync(bak, restored);
      const r = openDb(restored);
      indexFile(r, main, { deviceId: 'dev-1' });
      expect(n(r, 'select count(*) c from event_index')).toBe(before.idx);
      expect(searchSessions(r, { q: 'channels' }).total).toBe(1);
      r.close();
    } finally { fs.rmSync(claude, { recursive: true, force: true }); }
  });
});

describe('控えの索引（元の jsonl が無い会話）', () => {
  it('jsonl が消えた会話の索引は控えに残り、戻したあとも検索で引ける。抜いた分の印だけが付く', () => {
    const claude = copyFixtureClaudeDir();
    try {
      const file = path.join(tmp, 'hangar.db');
      const main = listTranscriptFiles(claude).find((f) => f.sessionId === SESSION_ALPHA && f.agentId === null)!;
      const live = openDb(file);
      indexFile(live, main, { deviceId: 'dev-1' });
      live.close();
      fs.rmSync(main.path);
      openDb(file, { now: () => AT, migrations: WITH_NEXT }).close();
      const bak = path.join(tmp, 'backups', 'db', `hangar-v${LATEST - 1}-${STAMP}.db`);
      const raw = new Database(bak, { readonly: true });
      const n = (sql: string) => (raw.prepare(sql).get() as { c: number }).c;
      expect(n('select count(*) c from event_index')).toBe(17);
      // 残した行は番号でパスを指し、その表の行も残る。
      expect(n('select count(*) c from event_index e join event_paths p on p.id = e.path_id and p.path = ' + `'${main.path.replaceAll("'", "''")}'`)).toBe(17);
      expect(n("select count(*) c from event_fts where text match '\"channels\"'")).toBe(3);
      expect(n('select count(*) c from transcript_files where indexer_version = 0')).toBe(0);
      raw.close();
      const restored = path.join(tmp, 'restored.db');
      fs.copyFileSync(bak, restored);
      const r = openDb(restored);
      expect(searchSessions(r, { q: 'channels' }).total).toBe(1);
      r.close();
    } finally { fs.rmSync(claude, { recursive: true, force: true }); }
  });
});

describe('控えの形', () => {
  // 控えは、残す行だけを新しいファイルへ写して作る。表、索引、トリガー、ビューの定義と、索引の表以外の行は、元の DB と同じでなければならない。
  it('定義、索引の表以外の行、自動の番号、user_version は元の DB と同じになる', () => {
    const file = path.join(tmp, 'hangar.db');
    seedAt(file, LATEST - 1, (db) => {
      db.exec(`
        create table probe_auto (id integer primary key autoincrement, note text not null);
        create table probe_gen (a integer not null, b integer generated always as (a * 2) virtual, c integer generated always as (a * 3) stored);
        create table probe_norowid (k text primary key, v text) without rowid;
        create index probe_gen_a on probe_gen(a);
        create view probe_view as select note from probe_auto;
        create trigger probe_trig after insert on probe_norowid begin update probe_auto set note = note || '!' where id = 1; end;
        insert into probe_auto (note) values ('one'), ('two'), ('three');
        delete from probe_auto where id = 3;
        insert into probe_gen (a) values (1), (2);
        insert into probe_norowid values ('x', 'y');
        pragma user_version = 7;
      `);
    });
    const schemaOf = (db: Database.Database) => db.prepare("select type, name, tbl_name, sql from sqlite_master where name not like 'sqlite_autoindex_%' order by type, name").all();
    const before = new Database(file, { readonly: true });
    const schema = schemaOf(before);
    const tables = (before.prepare("select name from sqlite_master where type = 'table' and sql not like 'create virtual%' and name not like 'event_fts_%'").all() as { name: string }[]).map((r) => r.name);
    const rows = Object.fromEntries(tables.map((t) => [t, before.prepare(`select * from "${t}" order by 1`).all()]));
    before.close();

    openDb(file, { now: () => AT, migrations: WITH_NEXT }).close();
    const raw = new Database(path.join(tmp, 'backups', 'db', `hangar-v${LATEST - 1}-${STAMP}.db`), { readonly: true });
    try {
      expect(schemaOf(raw)).toEqual(schema);
      for (const t of tables) expect(raw.prepare(`select * from "${t}" order by 1`).all(), t).toEqual(rows[t]);
      expect(raw.pragma('user_version', { simple: true })).toBe(7);
      expect(raw.pragma('integrity_check', { simple: true })).toBe('ok');
      // 自動の番号は、消した 3 の続きから振られる。
      expect(raw.prepare("select seq from sqlite_sequence where name = 'probe_auto'").get()).toEqual({ seq: 3 });
    } finally { raw.close(); }
  });
});

describe('backupStamp', () => {
  it('UTC のミリ秒までを詰めた形で、辞書順がそのまま時刻順になる', () => {
    expect(backupStamp(AT)).toBe(STAMP);
    expect(backupStamp(new Date(Date.UTC(2026, 9, 7, 6, 30, 0, 124))) > STAMP).toBe(true);
  });
});
