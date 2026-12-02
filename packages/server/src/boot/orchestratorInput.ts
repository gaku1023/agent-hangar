import { orchestratorLineage, orchestratorOf } from '@agent-hangar/shared';
import type { LiveHub } from '../agent/liveHub.ts';
import { isSessionMuted } from '../sessions/states.ts';
import { sanitizeInput } from '../mcp/screenTools.ts';
import { sessionTitleOf } from '../mobile/feed.ts';
import { lineageInvolvement } from '../orchestrator/involved.ts';
import { noteFedTurn } from '../orchestrator/turnMark.ts';
import { inputEmptyFor } from '../peer/chat/inputBox.ts';
import type { RunManager } from '../runs/manager.ts';
import { aliveRunForSession } from '../runs/queries.ts';
import type { HomeParts } from './home.ts';
import { panesOf, type RunsParts } from './runs.ts';

export type OrchestratorInputParts = {
  /** 統括の入力欄が空か（画面を取り込んで見る）。run が無ければ偽。 */
  inputEmpty(sessionId: string): Promise<boolean>;
  /** `[hangar]` の文を統括へ渡し、出来事のターンと印を残す（切り替えの申し送りの頼みと引き継ぎ、使用制限の続き）。入力欄が空でなければ渡さず偽。 */
  sendEvent(sessionId: string, text: string): Promise<boolean>;
  /** 引き継ぎに載せる事実：統括の系譜が起動した・送った会話のうち動いているものと、許可か質問を待っている会話。 */
  handoffFacts(): { active: { id: string; title: string }[]; asks: { kind: string; id: string; title: string }[] };
};

/**
 * 統括の入力欄への口を、この PC の DB、実行中の一覧、統括の画面につなぐ。
 * 会話の質問や終わりを統括へ送り込むことはしない（docs/design.md「統括」）。ここから渡すのは、hangar の手続き（切り替え、使用制限の続き）の文だけである。
 */
export function bootOrchestratorInput(p: {
  home: Pick<HomeParts, 'db' | 'device' | 'settings'>;
  delivery: { live: Pick<LiveHub, 'current'> };
  runs: Pick<RunsParts, 'mux'> & { runs: Pick<RunManager, 'sendInput'> };
}): OrchestratorInputParts {
  const { db } = p.home;
  const deviceId = p.home.device.id;
  const idOf = db.prepare('select id from sessions where provider = ? and provider_session_id = ? and deleted_at is null');
  const providerOf = db.prepare('select provider from sessions where id = ?');
  /**
   * 統括の画面。この PC で生きている run が無ければ null。
   * 入力欄の空の判定は、統括のエージェント（Claude Code の ❯ の箱、Codex の › の行）で選ぶ。
   */
  const paneOf = (sessionId: string) => {
    const run = aliveRunForSession(db, sessionId, deviceId, Date.now());
    const panes = panesOf(p.runs.mux());
    if (!run || run.deviceId !== deviceId || !panes?.captureStyled) return null;
    const captureStyled = panes.captureStyled.bind(panes);
    const agent = (providerOf.get(sessionId) as { provider: string } | undefined)?.provider ?? 'claude-code';
    return { tmuxName: run.tmuxName, empty: async () => { const cap = await captureStyled(run.tmuxName); return cap != null && inputEmptyFor(agent, cap); } };
  };

  const lineage = lineageInvolvement(db, deviceId, () => orchestratorOf(p.home.settings.current.orchestrator));
  // 貼る直前にもう一度、入力欄が空であることを確かめる（利用者が打ち始めたら渡さない）。
  const deliver = async (id: string, text: string): Promise<boolean> => {
    const pane = paneOf(id);
    if (!pane || !(await pane.empty())) return false;
    await p.runs.runs.sendInput(pane.tmuxName, sanitizeInput(text), true);
    return true;
  };
  return {
    inputEmpty: async (id) => (await paneOf(id)?.empty()) === true,
    async sendEvent(id, text) {
      // 渡せたら印を残す。索引が [hangar] の文を読む前から、出来事のターンとして扱う（orchestrator/turnMark.ts）。
      const ok = await deliver(id, text);
      if (ok) noteFedTurn(db, id);
      return ok;
    },
    handoffFacts() {
      const o = orchestratorOf(p.home.settings.current.orchestrator);
      const selves = orchestratorLineage(o);
      const active: { id: string; title: string }[] = [];
      const asks: { kind: string; id: string; title: string }[] = [];
      for (const l of p.delivery.live.current()) {
        const r = idOf.get(l.agent ?? 'claude-code', l.sessionId) as { id: string } | undefined;
        if (!r || selves.includes(r.id)) continue;
        const title = sessionTitleOf(db, r.id) ?? '';
        if (l.status === 'waiting' && (l.waitingFor === 'permission' || l.waitingFor === 'question') && !isSessionMuted(db, r.id)) {
          asks.push({ kind: l.waitingFor === 'permission' ? 'ask.permission' : 'ask.question', id: r.id, title });
        }
        if (lineage.involved(o.sessionId ?? '', r.id)) active.push({ id: r.id, title });
      }
      return { active, asks };
    },
  };
}
