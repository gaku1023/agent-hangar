import type { Db } from '../db/open.ts';
import { touchRow } from '../db/notify.ts';
import type { NoticeEvent } from '../events/publisher.ts';
import type { IndexerListener } from '../indexer/service.ts';
import { assignSession, registerWorkspaceChildOf } from './registry.ts';

type SessionChanged = Parameters<NonNullable<IndexerListener['sessionChanged']>>[0];

export type SessionChangeDeps = {
  db: Db; deviceId: string;
  hub: { broadcast(ev: NoticeEvent): void };
  /**
   * 起動の手続きが済んだか。
   * 最初の全走査では未分類のセッションを数えきれないほど流すので、その場の登録は起動後だけにする。
   */
  started: () => boolean;
  /** ワークスペースのディレクトリ。設定は書き替わるので、呼ばれた時点の値を読む。 */
  workspaceRoot: () => string;
  /** ローカルの本文が動いたときに呼ぶ。同期の上げ手へ渡す。Codex の rollout には provider を添える（Claude の本文は添えない）。 */
  onLocalTranscript?: (f: { path: string; sessionId: string; agentId: string | null; provider?: 'codex' }) => void;
  /** 本文が伸びたときに呼ぶ。git の表示が、実行中のセッションの作業ツリーを読み直す。 */
  onAppended?: (sessionId: string) => void;
};

/**
 * 索引が「セッションが変わった」と知らせたときの受け手を作る。IndexerService.on の sessionChanged に渡す。
 *
 * セッションの行（session.upsert）は、索引が行の変化の口へ知らせ、events/publisher.ts が配る。
 * ここが受け持つのは、プロジェクトへの紐づけと、行に対応しない知らせである。
 *
 * どのルートの配下でもない cwd のセッションは「未分類」に残る（設計どおり）。
 * 一覧にはそのまま出るので、知らせは流さない（toast は操作の結果だけにした。docs/design.md）。
 * ワークスペース直下のフォルダは、その場でプロジェクトにする。
 * ワークスペースの外のフォルダで勝手にプロジェクトを作ることはしない。紐づけは利用者が決める。
 */
export function createSessionChangeHandler(deps: SessionChangeDeps): (e: SessionChanged) => void {
  const { db, deviceId, hub } = deps;
  // その場の自動登録を試したセッション。本文が伸びるたびにディスクを見に行かないために持つ。
  const triedRegister = new Set<string>();
  const providerStmt = db.prepare('select provider from sessions where id = ?');
  const providerOf = (id: string): string | undefined => (providerStmt.get(id) as { provider: string } | undefined)?.provider;
  return (e) => {
    // ローカルのファイルだけを上げる。他端末のコピー（deviceId が入っているもの）は所有者が上げる。
    // 本文を DB に持つエージェント（opencode）の変化は path が無く、上げ手へは渡さない（opencode の本文は export を上げる。段 E）。
    // Codex の rollout は、上げ手が Codex のディレクトリからコピーの path を組むので、エージェントを添える。
    if (e.deviceId === null && e.path !== null) {
      const f = { path: e.path, sessionId: e.providerSessionId, agentId: e.agentId };
      deps.onLocalTranscript?.(providerOf(e.sessionId) === 'codex' ? { ...f, provider: 'codex' } : f);
    }
    // 起動後に現れたセッションは project_id が空のままなので、ここで紐づける。
    const row = db.prepare('select project_id, cwd from sessions where id = ? and deleted_at is null').get(e.sessionId) as { project_id: string | null; cwd: string } | undefined;
    // 消されたセッションは配らない。
    if (!row) return;
    let assigned = row.project_id === null ? assignSession(db, deviceId, e.sessionId) : null;
    // 当たるルートが無ければ、ワークスペース直下の新しいフォルダかを見て、起動時と同じ規則でその場でプロジェクトにする。
    // 起動の途中は syncProjectsFromWorkspace が受け持つので行わない。同じセッションで何度も試さない。
    if (row.project_id === null && !assigned && deps.started() && !triedRegister.has(e.sessionId)) {
      triedRegister.add(e.sessionId);
      if (registerWorkspaceChildOf(db, deviceId, deps.workspaceRoot(), row.cwd)) assigned = assignSession(db, deviceId, e.sessionId);
    }
    // 紐づいたプロジェクトは、行は書いていないが中身（セッションの数と最終活動）が変わったので、配り直しを頼む。
    if (assigned) touchRow(db, 'projects', assigned);
    if (e.appended > 0) {
      hub.broadcast({ type: 'transcript.appended', sessionId: e.sessionId, count: e.appended });
      deps.onAppended?.(e.sessionId);
    }
    // 索引化が取得したアーティファクト。書いたときにも知らせてあるが、本文の伸びの後に並ぶよう、ここでもう一度名指しする。
    for (const id of e.artifactIds) touchRow(db, 'artifacts', id);
  };
}
