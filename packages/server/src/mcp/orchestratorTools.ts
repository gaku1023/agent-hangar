import { isAutoToolName, orchestratorOf, PERMISSION_POLICY_TEXT_MAX, PERMISSION_POLICY_TOOLS_MAX, type PermissionPolicy, type ServerEvent, type SettingsDto } from '@agent-hangar/shared';
import type { Settings } from '../config/paths.ts';
import { msg } from '../i18n/message.ts';
import { listAutoApprovals, AUTO_APPROVAL_LIST_MAX } from '../orchestrator/autoApprovals.ts';
import { HANDOFF_MEMO_MAX } from '../orchestrator/handoff.ts';
import { turnStrengthOf } from '../orchestrator/turnMark.ts';
import { TOOL_CLASSES } from './toolClasses.ts';
import { ToolError, type ToolContext, type ToolDeps } from './tools.ts';

/**
 * 統括（docs/design.md「統括」）だけが使う許可のツール。
 * 統括のセッション別 URL（ctx.sessionId が設定の orchestrator.sessionId で、統括が入り）からだけ通す。
 * ほかの URL ではツールの一覧に出さず（mcp/app.ts）、呼ばれても「知らないツール」と同じ断りを返す（ここ）。
 */
export const ORCHESTRATOR_TOOL_NAMES = ['list_pending_asks', 'answer_ask', 'set_permission_policy', 'list_auto_approvals', 'write_handoff'] as const;
export type OrchestratorToolName = (typeof ORCHESTRATOR_TOOL_NAMES)[number];

export const isOrchestratorToolName = (name: string): name is OrchestratorToolName => (ORCHESTRATOR_TOOL_NAMES as readonly string[]).includes(name);

/**
 * この呼び出しが統括のセッション別 URL からか。共通 URL（sessionId が null）は統括とみなさない。
 * 統括の会話の秘密で開けたときだけ通す。本体のトークン（hangar mcp install が user スコープに配る）を持つほかのエージェントが、統括の URL を名乗ってツールを使えないようにする。
 */
export function isOrchestratorCtx(deps: Pick<ToolDeps, 'settings'>, ctx: ToolContext): boolean {
  if (ctx.sessionId === null || ctx.sessionSecret !== true) return false;
  const o = orchestratorOf(deps.settings?.().orchestrator);
  return o.enabled && o.sessionId === ctx.sessionId;
}

/** 弱い声のターンでも通す、自分の記録のツール（kind が write のうち、自分の会話のことだけを書くもの）。 */
const SELF_RECORD_TOOLS: ReadonlySet<string> = new Set(['set_session_summary', 'set_turn_intent', 'notify_user', 'propose_session_status']);

/**
 * 弱い声のターンの縛り（docs/design.md「統括」の安全の境界）。ツールの振り分け（tools.ts の callTool）の入口で、どのツールより先に呼ぶ。
 * 統括の会話からの呼び出しで、今のターンが弱い声で始まっていれば（orchestrator/turnMark.ts）、
 * kind が read のツール、自分の記録のツール、answer_ask の by: 'policy' だけを通し、ほかは断る。
 * 出来事のターン（fed）と利用者のターン（user）には掛けない。
 */
export function guardWeakTurn(deps: Pick<ToolDeps, 'settings' | 'db'>, ctx: ToolContext, name: string, args: Record<string, unknown>): void {
  if (!isOrchestratorCtx(deps, ctx)) return;
  // propose_session_status はほかの会話も指せるので、自分を指すときだけ記録のツールとして通す。
  const self = name !== 'propose_session_status' || args.session_id === undefined || args.session_id === ctx.sessionId;
  if (TOOL_CLASSES[name as keyof typeof TOOL_CLASSES]?.kind === 'read' || (SELF_RECORD_TOOLS.has(name) && self)) return;
  if (name === 'answer_ask' && args.by === 'policy') return;
  if (turnStrengthOf(deps.db, ctx.sessionId!) !== 'weak') return;
  throw new ToolError(msg('mcp.orchestrator.weakTurn'));
}

/** by: 'policy' の理由の 1 行の上限（文字）。 */
const REASON_MAX = 300;

const unknown = (name: string): ToolError => new ToolError(msg('mcp.error.unknownTool', { name }));
const bad = (field: string): ToolError => new ToolError(msg('mcp.orchestrator.badField', { field }));

export function callOrchestratorTool(deps: ToolDeps, ctx: ToolContext, name: OrchestratorToolName, args: Record<string, unknown>): unknown {
  if (!isOrchestratorCtx(deps, ctx)) throw unknown(name);
  const self = ctx.sessionId!;
  if (name === 'write_handoff') {
    // 切り替えのときに keeper が頼んだ申し送り（orchestrator/keeper.ts の receiveHandoff）。頼んでいなければ断る。
    if (!deps.orchestratorHandoff) throw unknown(name);
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (text === '' || text.length > HANDOFF_MEMO_MAX) throw bad('text');
    if (!deps.orchestratorHandoff(self, text)) throw new ToolError(msg('mcp.orchestrator.handoffNotAsked'));
    return { ok: true };
  }
  if (!deps.orchestratorAsks) throw unknown(name);
  const asks = deps.orchestratorAsks;
  switch (name) {
    case 'list_pending_asks': {
      const local = asks.list(self);
      const peer = deps.orchestratorPeerAsks;
      if (!peer) return local;
      // 別の PC の会話の確認は、呼ばれたときだけ元の PC から読む（orchestrator/peerAsks.ts）。
      return peer.list().then((remote) => ({ ...local, asks: [...local.asks, ...remote] }));
    }
    case 'answer_ask': {
      const askId = typeof args.ask_id === 'string' ? args.ask_id.trim() : '';
      if (askId === '') throw bad('ask_id');
      const option = args.option;
      const okOption = (typeof option === 'string' && option !== '') || (Array.isArray(option) && option.length > 0 && option.every((o) => typeof o === 'string' && o !== ''));
      if (!okOption) throw bad('option');
      if (args.by !== 'policy' && args.by !== 'user') throw bad('by');
      if (args.text !== undefined && typeof args.text !== 'string') throw bad('text');
      const peer = deps.orchestratorPeerAsks;
      if (peer?.owns(askId)) {
        return peer.answer({ askId, option: option as string | string[], by: args.by, ...(args.text !== undefined ? { text: args.text as string } : {}) }, asks.userTurn(self));
      }
      if (args.by === 'policy') {
        const reason = typeof args.reason === 'string' ? args.reason.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX) : '';
        if (reason === '') throw bad('reason');
        return asks.answer(self, { askId, option: option as string | string[], by: 'policy', reason, ...(args.text !== undefined ? { text: args.text as string } : {}) });
      }
      return asks.answer(self, { askId, option: option as string | string[], by: 'user', ...(args.text !== undefined ? { text: args.text as string } : {}) });
    }
    case 'set_permission_policy': {
      if (!deps.savePermissionPolicy) throw unknown(name);
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (text === '' || text.length > PERMISSION_POLICY_TEXT_MAX) throw bad('text');
      const tools = args.auto_tools;
      if (!Array.isArray(tools) || tools.length > PERMISSION_POLICY_TOOLS_MAX || !tools.every(isAutoToolName)) throw bad('auto_tools');
      // 方針を変えられるのは利用者の言葉だけ。出来事で始まったターンでは断る。
      if (!asks.userTurn(self)) throw new ToolError(msg('mcp.orchestrator.userOnly'));
      const saved: PermissionPolicy = { text, autoTools: [...new Set(tools as string[])], updatedAt: Date.now() };
      deps.savePermissionPolicy(saved);
      return { text: saved.text, auto_tools: saved.autoTools, updated_at: saved.updatedAt };
    }
    case 'list_auto_approvals': {
      for (const f of ['limit', 'since'] as const) if (args[f] !== undefined && (typeof args[f] !== 'number' || !Number.isFinite(args[f]))) throw bad(f);
      const limit = typeof args.limit === 'number' ? Math.min(Math.max(Math.floor(args.limit), 1), AUTO_APPROVAL_LIST_MAX) : undefined;
      const since = typeof args.since === 'number' ? args.since : undefined;
      return { approvals: listAutoApprovals(deps.db, { ...(limit !== undefined ? { limit } : {}), ...(since !== undefined ? { since } : {}) }) };
    }
  }
}

/** 方針の保存の道。設定に書き、変えた欄を全部の画面へ配る（set_notify_preference と同じ形）。 */
export function permissionPolicySaver(o: {
  updateSettings(patch: Partial<SettingsDto>): Settings;
  broadcast(ev: Extract<ServerEvent, { type: 'settings.changed' }>): void;
  toDto(s: Settings): SettingsDto;
}): (p: PermissionPolicy) => void {
  return (p) => {
    const s = o.updateSettings({ permissionPolicy: p });
    o.broadcast({ type: 'settings.changed', settings: o.toDto(s), keys: ['permissionPolicy'] });
  };
}
