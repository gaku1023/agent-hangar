import type { Db } from '../db/open.ts';

/**
 * 統括の会話を再開できるか（keeper の resumable）。行が消えていないことが前提。
 * Claude Code は hangar の本文のコピー（transcript_files）があるときだけ再開する。run が早く終わって本文の無いまま残った行は、新しく起動する。
 * Codex（thread/resume）と opencode（serve の会話）は接続先の側に会話があり、hangar のコピーは要らない。接続先の会話の id があれば再開する。
 * コピーで判定すると Codex と opencode は常に「消えた」になり、指定の変更や hangar の再起動のたびに新しい会話が起きていた。
 */
export function orchestratorResumable(db: Db, sessionId: string): boolean {
  const row = db.prepare('select provider, provider_session_id psid from sessions where id = ? and deleted_at is null').get(sessionId) as { provider: string; psid: string | null } | undefined;
  if (!row) return false;
  if (row.provider !== 'claude-code') return !!row.psid;
  return !!db.prepare('select 1 from transcript_files where session_id = ? and agent_id is null limit 1').get(sessionId);
}
