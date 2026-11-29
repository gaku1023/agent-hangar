import type { LaunchResultDto, ResumeHereConflictDto } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { RunError } from '../runs/manager.ts';
import { copyTranscriptForResume } from './copy.ts';
import { isExportAgent } from './agentSync.ts';
import { resumeOpencodeHere, type OpencodeResumeDeps } from './opencodeResume.ts';
import { resumeCodexHere, type CodexResumeDeps } from './codexResume.ts';
import { msg } from '../i18n/message.ts';

export type ResumeHereDeps = {
  db: Db; home: string; claudeDir: string;
  /**
   * コピーする前の確かめ。RunManager.resumeCwdOf を渡す。この PC で起動できない会話（この PC にプロジェクトの場所が無い）なら投げる。
   * コピーしてから再開で断ると、~/.claude に本文だけが残り、利用者には 400 しか見えない。
   */
  check?: (sessionId: string) => void;
  /** コピーし終えたあとの再開。RunManager.resume を渡す。 */
  resume: (sessionId: string) => LaunchResultDto;
  /** 本文の控えの世代を刈る。 */
  pruneTranscripts: () => void;
  /** 試験がコピーの結果を差し替える口。既定は copyTranscriptForResume である。 */
  copy?: typeof copyTranscriptForResume;
};

/** 他端末の本文をこの PC にコピーしてから再開する。~/.claude への本文の書き込みはここだけを通る。 */
export function resumeHere(deps: ResumeHereDeps, sessionId: string, overwrite: boolean): LaunchResultDto | ResumeHereConflictDto {
  deps.check?.(sessionId);
  const r = (deps.copy ?? copyTranscriptForResume)({ db: deps.db, home: deps.home, claudeDir: deps.claudeDir, sessionId, overwrite });
  if (r.kind === 'ask') return { error: 'local_smaller', localSize: r.localSize, remoteSize: r.remoteSize };
  if (r.kind === 'none') throw new RunError(400, msg('sync.resume.noTranscript'));
  // 控えを取った回だけ刈る。控えはもうファイルになっているので、ここで転んでも書き戻しには響かない。
  if (r.kind === 'copied' && r.backedUp !== null) deps.pruneTranscripts();
  return deps.resume(sessionId);
}

/**
 * 「この PC で再開」を会話のエージェントで振り分ける。
 * Claude は今までどおり本文を ~/.claude にコピーして再開する（同期のまま返す）。
 * opencode はダウンロードした export を opencode に取り込んでから再開する（sync/opencodeResume.ts）。serve を起動するので約束で返す。
 * Codex はダウンロードした rollout を $CODEX_HOME にコピーしてから再開する（sync/codexResume.ts）。app-server を起動するので約束で返す。
 * opencode と Codex の口は使うときにだけ組む（serve の管理は同期より後に組まれるため）。
 */
export function resumeHereFor(
  o: { db: Db; claude: ResumeHereDeps; opencode: () => OpencodeResumeDeps; codex?: () => CodexResumeDeps },
  sessionId: string,
  overwrite: boolean,
): LaunchResultDto | ResumeHereConflictDto | Promise<LaunchResultDto | ResumeHereConflictDto> {
  const row = o.db.prepare('select provider from sessions where id = ? and deleted_at is null').get(sessionId) as { provider: string } | undefined;
  if (isExportAgent(row?.provider)) return resumeOpencodeHere(o.opencode(), sessionId, overwrite);
  if (row?.provider === 'codex') {
    if (!o.codex) throw new RunError(400, msg('sync.resume.noTranscript'));
    return resumeCodexHere(o.codex(), sessionId, overwrite);
  }
  return resumeHere(o.claude, sessionId, overwrite);
}
