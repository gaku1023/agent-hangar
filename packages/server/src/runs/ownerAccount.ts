import fs from 'node:fs';
import { PRIMARY_ACCOUNT_ID, type Account, type AccountStore } from '../config/accounts.ts';
import type { Db } from '../db/open.ts';
import { claudeJsonFor } from '../provider/claude-code/config/claudeJson.ts';
import { transcriptOwner } from '../provider/claude-code/transcript/ownerCopy.ts';

/** そのアカウントのディレクトリにログインしている人の accountUuid。ログインしたことが無い、読めないときは null。 */
function loginUuid(a: Account, homeDir: string): string | null {
  try {
    const c = JSON.parse(fs.readFileSync(claudeJsonFor(a.id === PRIMARY_ACCOUNT_ID ? null : a.dir, homeDir), 'utf8')) as { oauthAccount?: { accountUuid?: unknown } | null };
    const id = c.oauthAccount?.accountUuid;
    return typeof id === 'string' && id !== '' ? id : null;
  } catch { return null; }
}

/**
 * ほかの PC で最後に動いた会話を、この PC で再開するときのアカウント。会話の持ち主と同じ人でログイン済みのものを返す。
 * アカウントの id と名前は PC ごとの設定なので使わず、本文の先頭の持ち主（session-owner の accountUuid）と、各アカウントの設定の accountUuid を比べる。
 * どちらも Claude Code が「別のアカウントの会話」を問うかどうかの判定に使う値で、同じなら問いは出ず、会話の ID も変わらない。
 * 最後に動かしたのがこの PC、持ち主が分からない、同じ人のアカウントが無いかログアウト済みなら null を返す（今までの決め方に任せる）。
 */
export function ownerAccount(o: { db: Db; store: AccountStore; homeDir: string; deviceId: string }, sessionId: string): Account | null {
  const s = o.db.prepare(`select provider, provider_session_id psid,
      coalesce((select r.device_id from runs r where r.session_id = s.id and r.deleted_at is null order by r.started_at desc, r.id desc limit 1), s.home_device) device
    from sessions s where s.id = ?`).get(sessionId) as { provider: string; psid: string; device: string } | undefined;
  if (!s || s.provider !== 'claude-code' || s.device === o.deviceId) return null;
  // 再開の直前にコピーしたローカルの本文は、まだ索引に無いことがある。ほかの PC のコピーでも、先頭の持ち主は同じである。
  const files = o.db.prepare('select path from transcript_files where session_id = ? and agent_id is null order by device_id is not null').all(sessionId) as { path: string }[];
  const file = files.find((f) => f.path.endsWith(`${s.psid}.jsonl`));
  const owner = file ? transcriptOwner(file.path) : null;
  if (owner === null) return null;
  const loggedOut = o.db.prepare("select 1 from account_logins where device_id = ? and agent = 'claude' and account_name = ? and logged_in = 0 and deleted_at is null");
  const same = o.store.list().filter((a) => loginUuid(a, o.homeDir) === owner && !loggedOut.get(o.deviceId, a.name));
  // 同じ人のアカウントが 2 つあれば、いま選んでいる方にする。
  return same.find((a) => a.id === o.store.current().id) ?? same[0] ?? null;
}
