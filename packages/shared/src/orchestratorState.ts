/**
 * 統括の keeperの状態（server の orchestrator/keeper.ts の KeeperState と同じ形）。
 * GET /api/orchestrator/state の答えで、変わるたびに WebSocket の orchestrator.state でも配る。
 * asleep は有効だが動いていない状態で、文を送ると起動する（統括は常駐しない）。stopped は起動の失敗が続いて止まった状態（reason は failures）。
 * switching は新しい会話へ切り替えている間だけ真で付き、contextTokens は統括の会話の文脈の量が分かるときだけ付く。
 */
export type OrchestratorStateDto =
  ({ status: 'off' } | { status: 'running' } | { status: 'asleep' } | { status: 'stopped'; reason: 'failures' })
  & { switching?: true; contextTokens?: number };

/** 自動の切り替え（設計の「太ったとき」）の閾値。パネルの文脈の量の棒は、これを超えると作業中の色になる。 */
export const ORCHESTRATOR_CONTEXT_LIMIT = 150_000;
