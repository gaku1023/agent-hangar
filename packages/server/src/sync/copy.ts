import type { ResumeHereReplaceDto } from '@agent-hangar/shared';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backupsRoot } from '../config/cloud.ts';
import type { Db } from '../db/open.ts';
import { causeOf, msg, type Message } from '../i18n/message.ts';
import { mangleCwd } from '../provider/claude-code/transcript/discover.ts';
import { RunError } from '../runs/errors.ts';
import { remoteTranscriptPath } from './puller.ts';

export type CopyResult =
  | { kind: 'copied'; target: string; from: string; bytes: number; backedUp: string | null }
  | { kind: 'kept'; target: string }
  | { kind: 'ask'; localSize: number; remoteSize: number }
  | { kind: 'none' };

/** ローカルにダウンロードしたコピーの選び方。Task 14 の RemotePuller.latestRemoteMain をそのまま渡せる形にしてある。 */
export type RemotePick = { deviceId: string; path: string; size: number; mtime: number };

export type CopyOptions = {
  db: Db;
  home: string;
  claudeDir: string;
  sessionId: string;
  overwrite: boolean;
  now?: () => number;
  /** コピーの選び方を差し替える口。既定は puller と同じ規則で file_sync を引く。 */
  pickRemote?: (sessionUuid: string) => RemotePick | null;
};

const pad = (n: number): string => String(n).padStart(2, '0');

/** Claude Code の本文の名前として安全な UUID だけを通す。共有テーブルの値は他端末が書いたものなので、そのままパスに混ぜない。 */
const UUID_RE = /^[0-9a-fA-F-]{36}$/;

const HASH_BUF = 1 << 20;

/** 競合ファイルの名前に入れる端末名の長さの上限。 */
const MAX_DEVICE_LABEL = 32;

/** バックアップと競合ファイルの名前に使う時刻。 */
export function timestampLabel(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * 端末の名前を、競合ファイルの名前に埋め込める形に正規化する。
 *
 * 参加の入口は名前に空白と `.` を通すので（ホスト名が「さとうの Mac」のような形を取りうる）、
 * ここで英数字とハイフンとアンダースコアだけに落とす。
 * それ以外（空白、`.`、記号、制御文字、非 ASCII）は続く分をまとめて 1 文字のハイフンにする。
 *
 * 日本語だけの名前は正規化すると何も残らないので、そのときは名前の SHA-256 の頭 8 桁を付けた
 * `device-<8 桁>` に倒す。既定の名前を 1 つに決めてしまうと、日本語名の端末が 2 台あったときに
 * 競合ファイルの名前が同じになって見分けが付かなくなる。指紋にしておけば端末ごとに別の名前になる。
 */
export function safeDeviceLabel(name: string): string {
  const trimmed = name.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const label = trimmed.slice(0, MAX_DEVICE_LABEL).replace(/-+$/g, '');
  if (label !== '') return label;
  return `device-${crypto.createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 8)}`;
}

/**
 * ファイルの SHA-256 を同期で取る。
 * 本文は数十 MB になりうるので、1MB ずつ読んで溜め込まない。
 */
function sha256File(file: string): string {
  const h = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(HASH_BUF);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * 選んだコピーが台帳の指紋と一致するか確かめる。
 * ここで通したものだけが ~/.claude の本物を置き換えるので、
 * ダウンロードした後に壊れた（あるいは差し替えられた）コピーを上書きに使わない。
 * file_sync の sha256 と size は平文の jsonl のものである（uploader が上げる前に取り、puller が復号して展開した後に突き合わせる）。
 */
function verifiedAgainstLedger(db: Db, pick: RemotePick, ledgerKey: string): boolean {
  const row = db.prepare('select sha256, size from file_sync where key = ?')
    .get(ledgerKey) as { sha256: string; size: number } | undefined;
  if (!row) return false;
  let stat: fs.Stats;
  try { stat = fs.statSync(pick.path); } catch { return false; }
  if (stat.size !== row.size) return false;
  try { return sha256File(pick.path) === row.sha256; } catch { return false; }
}

const claudeLedgerKey = (deviceId: string, sessionUuid: string): string => `transcripts/${deviceId}/${sessionUuid}.jsonl.gz`;

/**
 * ダウンロードしたコピーのうち、台帳の指紋と合う最も新しいものを選ぶ（Claude と Codex の本文）。
 * keyLike は台帳の鍵の LIKE の型（Claude は `transcripts/%/<UUID>.jsonl.gz`、Codex は `codex/%/<UUID>.jsonl.gz`）、ledgerKeyOf はその PC の台帳の鍵である。
 * exclude を渡せば、その PC（自分）の行は選ばない。保存先の組み立ては puller の remoteTranscriptPath に任せる。
 */
export function pickVerifiedRemote(o: { db: Db; home: string; keyLike: string; ledgerKeyOf: (deviceId: string) => string; exclude?: string }): RemotePick | null {
  const rows = o.db.prepare("select path, device_id, size, mtime from file_sync where kind = 'transcript' and key like ? and device_id <> ? order by mtime desc")
    .all(o.keyLike, o.exclude ?? '') as { path: string; device_id: string; size: number; mtime: number }[];
  for (const r of rows) {
    let p: string;
    try { p = remoteTranscriptPath(o.home, r.device_id, r.path); } catch { continue; }
    if (!fs.existsSync(p)) continue;
    const pick: RemotePick = { deviceId: r.device_id, path: p, size: fs.statSync(p).size, mtime: r.mtime };
    if (verifiedAgainstLedger(o.db, pick, o.ledgerKeyOf(r.device_id))) return pick;
  }
  return null;
}

/**
 * 台帳と食い違うコピーを飛ばしながら、使えるコピーを 1 つ選ぶ。
 * 保存先の組み立ては puller の remoteTranscriptPath に任せる。規則を 2 か所に持つと、片方だけ変わったときに黙って外れる。
 */
function chooseRemote(o: CopyOptions, sessionUuid: string): RemotePick | null {
  if (o.pickRemote) {
    const pick = o.pickRemote(sessionUuid);
    return pick && verifiedAgainstLedger(o.db, pick, claudeLedgerKey(pick.deviceId, sessionUuid)) ? pick : null;
  }
  return pickVerifiedRemote({ db: o.db, home: o.home, keyLike: `transcripts/%/${sessionUuid}.jsonl.gz`, ledgerKeyOf: (d) => claudeLedgerKey(d, sessionUuid) });
}

/**
 * root の下の相対パスを、**段ごとに lstat しながら**絶対パスに直す。
 * 途中のどの段がシンボリックリンクでも投げる。末端の 1 段も見る。
 *
 * `path.join` はリンクの先を指し、`mkdirSync({ recursive: true })` も `rename` も
 * リンクを辿るので、`~/.claude/projects/<潰した cwd>` がリンクだと ~/.claude の外のファイルが
 * 他端末の本文で置き換わる（枝の最終レビューの中 1）。
 *
 * 塞ぎ方を「段ごとの lstat」にしたのは、外に出たかどうかを後から判定するのではなく、
 * **リンクを 1 度も辿らせない**方が意図に近いからである。
 * realpath で後から見る方式だと、入れ物の中で完結するリンクを通してしまう。
 * 足りない段は recursive を使わず 1 段ずつ自分で作るので、作る途中でリンクを踏むこともない。
 * 最後に親の realpath が枠の中にあることも見て、競合状態の取りこぼしに備える。
 *
 * 形は設定の同期の書き込み（sync/config/apply.ts）の経路の塞ぎ方と揃えてある。
 * 返すパスは呼び手が渡した root の綴りのままにする。枠の検査だけ realpath で行う。
 */
export function resolveUnder(root: string, rel: string, label: Message | string, o: { create?: boolean } = {}): string {
  const segs = rel.split('/');
  if (segs.length === 0 || segs.some((x) => x === '' || x === '.' || x === '..')) throw new RunError(409, msg('sync.copy.badRelPath'));
  let fence: string;
  try { fence = fs.realpathSync(root); } catch { fence = path.resolve(root); }
  const base = path.resolve(root);
  let cur = base;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]!);
    const here = segs.slice(0, i + 1).join('/');
    let st: fs.Stats | null;
    try { st = fs.lstatSync(cur); } catch { st = null; }
    if (st?.isSymbolicLink()) throw new RunError(409, msg('sync.copy.symlink', { here, label }));
    if (i === segs.length - 1) break;
    if (st && !st.isDirectory()) throw new RunError(409, msg('sync.copy.notDirectory', { here }));
    if (!st && o.create) fs.mkdirSync(cur, { mode: 0o700 });
  }
  const parent = path.dirname(cur);
  let real: string;
  // まだ無い入れ物は realpath を引けないので、そのときは綴りのまま見る。
  // 綴りの側の枠（base）は cur の組み立て方から必ず満たすが、あると分かっている入れ物は realpath で見る。
  try { real = fs.realpathSync(parent); } catch { real = parent; }
  const under = (p: string, f: string): boolean => p === f || p.startsWith(f + path.sep);
  if (!under(real, fence) && !under(real, base)) throw new RunError(409, msg('sync.copy.outside', { rel, label }));
  return cur;
}

/**
 * コピー先の入れ物に一時ファイルを作ってから rename で被せる。
 * 直に書くと、途中で落ちたときに切れた jsonl が本物として残り、Claude Code がそれを読む。
 * これは ~/.claude の本文を置き換えるためのもので、先にあるファイルを意図して潰す。
 * 潰してはいけない控えの側は backupBeforeOverwrite を使う。
 * 呼び手は必ず resolveUnder で解いたパスを渡す。ここでは入れ物を作らない。
 */
export function copyOverAtomically(from: string, to: string): void {
  const tmp = `${to}.hangar-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.copyFileSync(from, tmp, fs.constants.COPYFILE_EXCL);
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, to);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 片付けられなくても本物は無事である */ }
    throw e;
  }
}

/** 同じ秒に取る控えの上限。ここまで当たるのは異常なので、無限に回さずに投げる。 */
const MAX_BACKUP_TRIES = 100;

/**
 * 上書きの前に控えを取り、置けた場所を返す。
 *
 * 名前は `<uuid>-<yyyyMMdd-HHmmss>.jsonl` で、時刻は秒までしか持たない（opencode の書き出しは ext に `.json` を渡す）。
 * 同じ秒に 2 度上書きすると名前が当たるので、`-2`、`-3` と連番を足す。
 * 控えは「上書きする前の姿を残す」ためのものなので、控えが控えを潰すとその回の直前の姿が失われる。
 * 空いている名前は `wx`（無ければ作る、あれば失敗）で押さえる。
 * `existsSync` で見てから書くと、その隙に割り込まれて同じことが起きる。
 *
 * 控えも一時ファイルと rename で置く。途中までの控えは履歴として当てにならない。
 * 置けなければ投げる。呼び手は ~/.claude を触らずに戻る。
 * この形は apply.ts の `writeMemoConflictCopy` と揃えてある。
 */
export function backupBeforeOverwrite(target: string, home: string, sessionUuid: string, now: number, ext = '.jsonl'): string {
  const root = backupsRoot(home);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const base = `${sessionUuid}-${timestampLabel(now)}`;
  for (let i = 1; i <= MAX_BACKUP_TRIES; i++) {
    // 控えの保存先も段ごとに解く。transcripts がリンクだと控えが控えの外へ出る。
    const dest = resolveUnder(root, `transcripts/${i === 1 ? `${base}${ext}` : `${base}-${i}${ext}`}`, msg('sync.copy.labelBackups'), { create: true });
    const tmp = `${dest}.hangar-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.copyFileSync(target, tmp, fs.constants.COPYFILE_EXCL);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 残っても控えの保存先の中である */ }
      throw e;
    }
    try {
      // 空いている名前を wx で押さえてから被せる。rename だけだと先にある控えを潰す。
      fs.closeSync(fs.openSync(dest, 'wx', 0o600));
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 同上 */ }
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw e;
    }
    try {
      const fd = fs.openSync(tmp, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, dest);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 同上 */ }
      throw e;
    }
    return dest;
  }
  throw new RunError(409, msg('sync.copy.noFreeName'));
}

/** a の中身が b の先頭部分か。1MB ずつ読み比べ、本文を丸ごと溜め込まない。a が b より大きければ偽。 */
export function isPrefixOf(a: string, b: string): boolean {
  const sizeA = fs.statSync(a).size;
  if (sizeA > fs.statSync(b).size) return false;
  const bufA = Buffer.allocUnsafe(HASH_BUF);
  const bufB = Buffer.allocUnsafe(HASH_BUF);
  const fa = fs.openSync(a, 'r');
  try {
    const fb = fs.openSync(b, 'r');
    try {
      for (let pos = 0; pos < sizeA;) {
        const want = Math.min(HASH_BUF, sizeA - pos);
        const na = fs.readSync(fa, bufA, 0, want, pos);
        const nb = fs.readSync(fb, bufB, 0, want, pos);
        if (na === 0 || na !== nb || !bufA.subarray(0, na).equals(bufB.subarray(0, nb))) return false;
        pos += na;
      }
      return true;
    } finally {
      fs.closeSync(fb);
    }
  } finally {
    fs.closeSync(fa);
  }
}

/**
 * 「この PC で再開」でローカルのトランスクリプトを置き換えるかを、写す前に答える（確認の 1 枚に出す、A → B → A）。
 * 写す先とコピーの選び方は copyTranscriptForResume と同じにする。比べたものと置き換えるものが食い違わないためである。
 * ローカル側が無い、コピーが無い、ローカル側が大きいか同じ（コピーで置き換えない）ときは null。
 * ローカル側がコピーの先頭部分なら ahead、そうでなければ diverged。ここでは何も書かない。
 */
export function compareForResume(o: Omit<CopyOptions, 'overwrite'>): ResumeHereReplaceDto | null {
  const s = o.db.prepare('select provider_session_id, cwd from sessions where id = ? and deleted_at is null')
    .get(o.sessionId) as { provider_session_id: string; cwd: string } | undefined;
  if (!s || !UUID_RE.test(s.provider_session_id)) return null;
  let target: string;
  try { target = resolveUnder(o.claudeDir, `projects/${mangleCwd(s.cwd)}/${s.provider_session_id}.jsonl`, '~/.claude'); } catch { return null; }
  if (!fs.existsSync(target)) return null;
  const best = chooseRemote({ ...o, overwrite: false }, s.provider_session_id);
  if (!best) return null;
  const localSize = fs.statSync(target).size;
  if (localSize >= best.size) return null;
  let ahead: boolean;
  try { ahead = isPrefixOf(target, best.path); } catch { return null; }
  return { kind: ahead ? 'ahead' : 'diverged', localSize, remoteSize: best.size };
}

/**
 * 他端末の本文を ~/.claude にコピーして claude -r で再開できるようにする。
 * ~/.claude への書き込みはここと Claude Code 設定の取り込みだけで、どちらも利用者の明示の操作から呼ぶ。
 * 上書きするのはローカル側が小さいときだけで、しかも控えを取れたときだけである。
 */
export function copyTranscriptForResume(o: CopyOptions): CopyResult {
  const s = o.db.prepare('select provider_session_id, cwd from sessions where id = ? and deleted_at is null')
    .get(o.sessionId) as { provider_session_id: string; cwd: string } | undefined;
  if (!s) return { kind: 'none' };
  if (!UUID_RE.test(s.provider_session_id)) throw new RunError(400, msg('sync.copy.badSessionId'));
  // 途中の段がリンクだと ~/.claude の外のファイルを置き換えてしまうので、段ごとに解く。
  // ここでは入れ物を作らない。書くと決まるまで ~/.claude に足跡を残さない。
  const rel = `projects/${mangleCwd(s.cwd)}/${s.provider_session_id}.jsonl`;
  const target = resolveUnder(o.claudeDir, rel, '~/.claude');
  const best = chooseRemote(o, s.provider_session_id);
  if (!best) return fs.existsSync(target) ? { kind: 'kept', target } : { kind: 'none' };
  const local = fs.existsSync(target) ? fs.statSync(target) : null;
  // ローカル側が大きいか同じなら、頼まれていても上書きしない。減らす向きの書き込みは作らない。
  if (local && local.size >= best.size) return { kind: 'kept', target };
  if (local && !o.overwrite) return { kind: 'ask', localSize: local.size, remoteSize: best.size };

  let backedUp: string | null = null;
  if (local) {
    try {
      backedUp = backupBeforeOverwrite(target, o.home, s.provider_session_id, o.now ? o.now() : Date.now());
    } catch (e) {
      // 控えが取れないなら書かない。何を消したか後から追えない上書きは作らない。
      throw new RunError(409, msg('sync.copy.backupFailed', { cause: causeOf(e) }));
    }
  }
  copyOverAtomically(best.path, resolveUnder(o.claudeDir, rel, '~/.claude', { create: true }));
  return { kind: 'copied', target, from: best.path, bytes: best.size, backedUp };
}
