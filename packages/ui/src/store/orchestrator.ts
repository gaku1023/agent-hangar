import type { AutoApprovalDto, OrchestratorStateDto, TranscriptEvent } from '@agent-hangar/shared';

/**
 * 統括のパネルが読む状態（docs/design.md「統括」）。
 * events は統括の会話の末尾のページ（最新から）で、本文が伸びるたびに読み直して置き換える。
 * approvals は自動許可の記録（新しい順）で、本文が伸びたときと、パネルを開いたときに読み直す。
 * sending は、パネルの入力欄の文を送り終えるまで真。
 * keeper は状態（止まった理由、眠り、切り替え中、文脈の量）。パネルを開いて読むまでと、読めなかったときは null。
 * pending は送ったがまだ統括の会話に出ていない文（送った順）。眠っている統括は起動してから受け取るので、それまで吹き出しを先に出す。
 * waking は、眠っている統括へ送って起動を待っている間だけ真（keeper が running を配ったら偽）。
 */
export type OrchestratorSlice = { events: TranscriptEvent[]; approvals: AutoApprovalDto[]; loaded: boolean; sending: boolean; keeper: OrchestratorStateDto | null; pending?: string[]; waking?: boolean };

export const emptyOrchestrator = (): OrchestratorSlice => ({ events: [], approvals: [], loaded: false, sending: false, keeper: null, pending: [], waking: false });
