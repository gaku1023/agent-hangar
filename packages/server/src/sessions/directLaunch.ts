import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { Db } from '../db/open.ts';
import { MoveError, moveSession } from './move.ts';
import { recordSpawn } from './spawns.ts';
import { setSessionMuted } from './states.ts';

/**
 * hangar が起動していない会話のうち、一時の作業フォルダで動いたものを、見つけたときにミュートにする（2026-11-30）。
 * 監視や調査の会話を `claude` で直接起動すると、通常の会話としてサイドバー、未読、統括に載ってしまうためである。
 * 当てるのは、次のどちらかの下を作業フォルダにした会話である。
 * - Claude Code の一時の作業フォルダ：`<OS の一時フォルダ>/claude-<uid>/<プロジェクトを符号にした名前>/<会話 ID>/...`。
 * - OS の一時フォルダ（os.tmpdir() とその実体、POSIX では /tmp と /private/tmp を含む）。
 * 前者のパスにある会話 ID が hangar の知る会話なら、それを親として session_spawns に書き、プロジェクトを親にそろえる。
 * 判定は、会話の行を初めて作るときの 1 度だけである（indexer/write.ts の ensureIndexedSession）。利用者が後で解いたミュートは戻さない。
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** パスの区切りを / にそろえ、末尾の区切りを落とす。Windows の形（ドライブ文字か \）は大文字小文字を同じとみなして小文字にする。 */
function norm(p: string): string {
  const win = /^[A-Za-z]:[\\/]/.test(p) || p.includes('\\');
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return win ? s.toLowerCase() : s;
}

/** 一時フォルダの根。os.tmpdir() とその実体、POSIX では /tmp と /private/tmp。 */
export function tempRoots(): string[] {
  const out = new Set<string>();
  const add = (p: string) => { if (p) out.add(norm(p)); };
  const t = tmpdir();
  add(t);
  try { add(realpathSync(t)); } catch { /* 実体が引けなければ元のまま */ }
  if (process.platform !== 'win32') { add('/tmp'); add('/private/tmp'); }
  return [...out];
}

/** cwd が根のどれかの下なら、根からの残りのパス（/ 区切り）を返す。そうでなければ null。roots は norm 済みの値で渡す。 */
function underRoot(cwd: string, roots: string[]): string | null {
  const c = norm(cwd);
  for (const r of roots) {
    const root = norm(r);
    if (root !== '' && c.startsWith(`${root}/`)) return c.slice(root.length + 1);
  }
  return null;
}

/** cwd が OS の一時フォルダの下か。 */
export function isUnderTemp(cwd: string, roots: string[] = tempRoots()): boolean {
  return cwd !== '' && underRoot(cwd, roots) !== null;
}

/**
 * cwd が Claude Code の一時の作業フォルダ（`claude-<uid>/<符号>/<会話 ID>/...`）なら、パスの会話 ID を返す。そうでなければ null。
 * uid は macOS と Linux だけにあり、Windows では `claude` である。会話 ID が UUID の形でなければ null。
 */
export function claudeTempWorkDirOwner(cwd: string, roots: string[] = tempRoots()): string | null {
  if (cwd === '') return null;
  const rest = underRoot(cwd, roots);
  if (rest === null) return null;
  const [top, , id] = rest.split('/');
  if (top === undefined || !/^claude(-\d+)?$/i.test(top) || id === undefined || !UUID.test(id)) return null;
  return id.toLowerCase();
}

export type DirectLaunchOptions = { tempRoots?: string[] };

/**
 * 新しく見つけた会話 1 件に、自動のミュートと親の記録を当てる。当てたら true。
 * 親が分からなければミュートだけで、プロジェクトは今の振り分けのままにする。
 * 親子の結び付き（recordSpawn）の relay は on のままでよい。返す側（peer/relay.ts）は relayTarget で別の PC の親にしか返さず、同じ PC の親子では何も書かない。
 * 親のプロジェクトが無い（未分類）、または消えているときは、結び付きだけ書いてプロジェクトは動かさない。
 */
export function silenceDirectLaunch(db: Db, deviceId: string, sessionId: string, cwd: string, o: DirectLaunchOptions = {}): boolean {
  const roots = o.tempRoots ?? tempRoots();
  if (!isUnderTemp(cwd, roots)) return false;
  setSessionMuted(db, deviceId, sessionId, true);
  const ownerUuid = claudeTempWorkDirOwner(cwd, roots);
  if (ownerUuid === null) return true;
  const parent = db.prepare("select id, project_id from sessions where provider = 'claude-code' and provider_session_id = ? and deleted_at is null").get(ownerUuid) as { id: string; project_id: string | null } | undefined;
  if (!parent || parent.id === sessionId) return true;
  recordSpawn(db, deviceId, sessionId, parent.id, Date.now());
  if (parent.project_id !== null) {
    try { moveSession(db, deviceId, sessionId, parent.project_id); } catch (e) { if (!(e instanceof MoveError)) throw e; }
  }
  return true;
}
