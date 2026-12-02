import type { AutoApprovalDto, EventsPageDto, OrchestratorOrigin, OrchestratorStateDto, TranscriptEvent } from '@agent-hangar/shared';
import { userTextOfOrchestrator } from '../presenters/orchestrator.ts';
import type { OrchestratorSlice } from '../store/orchestrator.ts';
import type { EventsQuery } from './api.ts';

/** パネルのメニューの操作。fresh は会話を新しくする、stop は停止、wake は再開。 */
export type OrchestratorControlOp = 'fresh' | 'stop' | 'wake';

/** 画面からの操作。Mediator が orchestrator の効果にして渡す（mediator/orchestrator.ts）。 */
export type OrchestratorCommand = { op: 'load' } | { op: 'send'; text: string; origin?: OrchestratorOrigin } | { op: OrchestratorControlOp };

export type OrchestratorRunnerDeps = {
  /** 統括の会話の id（設定の orchestrator.sessionId）。無ければ読まない。 */
  sessionId: () => string | null;
  events: (sessionId: string, q: EventsQuery) => Promise<EventsPageDto>;
  approvals: () => Promise<{ approvals: AutoApprovalDto[] }>;
  send: (text: string, origin?: OrchestratorOrigin) => Promise<unknown>;
  /** 監視の状態（GET /api/orchestrator/state）。 */
  state: () => Promise<OrchestratorStateDto>;
  /** パネルのメニューの操作（POST /api/orchestrator/fresh・stop・wake）。 */
  control: (op: OrchestratorControlOp) => Promise<unknown>;
  get: () => OrchestratorSlice;
  set: (next: OrchestratorSlice) => void;
  fail: (e: unknown) => void;
};

/**
 * 統括のパネルの読み込みと送信と、メニューの操作。
 * 会話は最新のページを読み直して置き換える（パネルは末尾だけを見せる）。本文が伸びたことは Runtime が WebSocket の transcript.appended で知り、load を呼ぶ。
 * 監視の状態は load のたびに読み（文脈の量は本文が伸びるたびに変わる）、止まった・切り替え中の変化は WebSocket の orchestrator.state でも到着する。
 * 読みが重なったときは、最後に始めた読みの答えだけを入れる。
 */
export function createOrchestratorRunner(deps: OrchestratorRunnerDeps) {
  let generation = 0;
  let stateGeneration = 0;
  /** 監視の状態を読み直す。読めなくてもパネルの会話は出せるので、失敗は知らせない。 */
  async function readState(): Promise<void> {
    const mine = ++stateGeneration;
    try {
      const keeper = await deps.state();
      if (mine === stateGeneration) deps.set({ ...deps.get(), keeper, ...(keeper.status !== 'asleep' ? { waking: false } : {}) });
    } catch { /* 状態が読めなくても会話は出す */ }
  }
  async function load(): Promise<void> {
    const id = deps.sessionId();
    if (!id) return;
    const mine = ++generation;
    void readState();
    try {
      const [page, rec] = await Promise.all([deps.events(id, { agentId: null, latest: true }), deps.approvals()]);
      if (mine !== generation) return;
      const cur = deps.get();
      deps.set({ ...cur, events: page.events, approvals: rec.approvals, loaded: true, pending: unseen(cur.pending ?? [], page.events) });
    } catch (e) {
      if (mine === generation) deps.fail(e);
    }
  }
  /** 送った文の吹き出しを先に出し、統括の会話に出たら外す。眠っている統括へ送ったら（202 の queued）、起動を待つ印を立てる。 */
  async function send(text: string, origin?: OrchestratorOrigin): Promise<void> {
    deps.set({ ...deps.get(), sending: true, pending: [...(deps.get().pending ?? []), text] });
    try {
      const r = await deps.send(text, origin);
      if ((r as { queued?: unknown } | null)?.queued === true) deps.set({ ...deps.get(), waking: true });
    } catch (e) {
      const p = [...(deps.get().pending ?? [])];
      const i = p.lastIndexOf(text);
      if (i >= 0) p.splice(i, 1);
      deps.set({ ...deps.get(), pending: p });
      deps.fail(e);
    } finally {
      deps.set({ ...deps.get(), sending: false });
    }
  }
  /** 断られたら（切、切り替え中）サーバの文を知らせる。どちらでも状態は読み直す（画面の見立てが古かったかもしれない）。 */
  async function control(op: OrchestratorControlOp): Promise<void> {
    try {
      await deps.control(op);
    } catch (e) {
      deps.fail(e);
    }
    await readState();
  }
  return {
    run(cmd: OrchestratorCommand): Promise<void> {
      switch (cmd.op) {
        case 'load': return load();
        case 'send': return send(cmd.text, cmd.origin);
        default: return control(cmd.op);
      }
    },
  };
}
export type OrchestratorRunner = ReturnType<typeof createOrchestratorRunner>;

/** まだ統括の会話に出ていない送った文。会話の利用者の入力（印を剥がした文）に同じ文が出た数だけ、古い方から外す。 */
export function unseen(pending: readonly string[], events: readonly TranscriptEvent[]): string[] {
  if (pending.length === 0) return [];
  const seen = new Map<string, number>();
  for (const e of events) if (e.kind === 'user') { const t = userTextOfOrchestrator(e.text); if (t !== null) seen.set(t, (seen.get(t) ?? 0) + 1); }
  const out: string[] = [];
  for (const p of pending) {
    const n = seen.get(p.trim()) ?? 0;
    if (n > 0) seen.set(p.trim(), n - 1);
    else out.push(p);
  }
  return out;
}
