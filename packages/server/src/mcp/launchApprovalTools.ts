import { LAUNCH_PREP_ASK_CODE, prepChoiceOf, type LaunchApprovalAnswer, type LaunchPrepAsk, type LaunchedBy } from '@agent-hangar/shared';
import { errorText, msg, render } from '../i18n/message.ts';
import { RunError } from '../runs/errors.ts';
import { type LaunchAnswerOutcome, expireLaunchApprovals, getLaunchApproval, markLaunching, recoverLaunchingApprovals, removeLaunchApproval, replaceLaunchApprovalAsk, requestLaunchApproval, revertStaleMirrorLaunching } from '../sessions/launchApprovals.ts';
import { createSessionTool, languageOf, noticeLaunchApproval, ToolError, type ToolContext, type ToolDeps } from './tools.ts';

/**
 * create_session が準備の問いで止まったときの承認待ち（#882、docs/design.md「起動前の準備」）。
 * 止まった起動は、引数と呼び出し元を表（sessions/launchApprovals.ts）に保存して、MCP には pending_approval を返す。
 * 利用者が画面かスマホで答えたら（answerLaunchApproval）、保存した引数に答えを添えて同じ経路（createSessionTool）で起動し直し、結果を呼び出し元の会話に文で送る。
 * 答える口は画面の HTTP とスマホの問い合わせだけで、MCP のツールには出さない（mcp/toolClasses.ts）。
 */

/** 起動が準備の問いで止まり、承認待ちにしたこと。created は行を新しく作ったか（既存の行にまとめたときは偽）。 */
export class LaunchPendingApproval extends Error {
  constructor(readonly id: string, readonly created: boolean, readonly ask: LaunchPrepAsk) {
    super('the launch is waiting for the user to answer');
    this.name = 'LaunchPendingApproval';
  }
}

export type { LaunchAnswerOutcome } from '../sessions/launchApprovals.ts';

/** 起動の失敗が準備の問い（409 の prep-ask）か。 */
const askOf = (e: unknown): LaunchPrepAsk | null => (e instanceof RunError && e.status === 409 && e.body?.code === LAUNCH_PREP_ASK_CODE && e.ask ? e.ask : null);

/** 会話の名前。name が無ければエージェントの名前。呼び出し元への文に入れる。 */
const nameOf = (args: Record<string, unknown>): string => {
  const n = typeof args.name === 'string' && args.name.trim() ? args.name : typeof args.agent === 'string' ? args.agent : '';
  return [...n.replace(/\s+/g, ' ').trim()].slice(0, 60).join('');
};

/**
 * 起動の失敗 e が準備の問いなら承認待ちにして、返すべき投げ物を返す（LaunchPendingApproval、上限なら ToolError）。問いでなければ e をそのまま返す。
 * approvalId は答えを受けて起動し直したときの行の ID で、あればその行の問いを新しくする（行が消えていたら新しく作る）。
 */
export function holdLaunchApproval(deps: ToolDeps, ctx: ToolContext, launchedBy: LaunchedBy | undefined, args: Record<string, unknown>, e: unknown, approvalId?: string): unknown {
  const ask = askOf(e);
  if (!ask) return e;
  const now = Date.now();
  if (approvalId && replaceLaunchApprovalAsk(deps.db, approvalId, ask)) {
    noticeLaunchApproval(deps, ctx.sessionId, now);
    return new LaunchPendingApproval(approvalId, false, ask);
  }
  const r = requestLaunchApproval(deps.db, { fromSessionId: ctx.sessionId, launchedBy: launchedBy ?? null, args, ask, now });
  if (r.outcome === 'too_many') return new ToolError(msg('mcp.launchApproval.tooMany'));
  if (r.created) noticeLaunchApproval(deps, ctx.sessionId, now);
  return new LaunchPendingApproval(r.id, r.created, ask);
}

/** 問いの要旨 1 文。MCP の応答の question に入れる。 */
export function questionTextOf(deps: ToolDeps, ask: LaunchPrepAsk): string {
  const lang = languageOf(deps);
  return ask.kind === 'unload-manual' ? render(lang, msg('mcp.launchApproval.questionUnload', { model: ask.model })) : render(lang, msg('mcp.launchApproval.questionMemory', { model: ask.suggest }));
}

/** 呼び出し元の会話へ文を送る。呼び出し元が無い起動（予定など）と、送る口が無い組み立てでは何もしない。 */
export function sendToCaller(deps: ToolDeps, row: { id: string; fromSessionId: string | null; args: Record<string, unknown> }, text: string): void {
  if (!row.fromSessionId || !deps.callerText) return;
  const lang = languageOf(deps);
  const name = nameOf(row.args);
  deps.callerText(row.fromSessionId, `launch-approval:${row.id}`, text, { held: render(lang, msg('mcp.launchApproval.noticeHeld', { name })), gone: render(lang, msg('mcp.launchApproval.noticeGone', { name })) });
}

/** 呼び出しがすでに返った後で、準備の途中で問いが出たことを、呼び出し元の会話に文で知らせる。 */
export function sendLatePending(deps: ToolDeps, ctx: ToolContext, args: Record<string, unknown>, p: LaunchPendingApproval): void {
  if (!p.created) return;
  sendToCaller(deps, { id: p.id, fromSessionId: ctx.sessionId, args }, render(languageOf(deps), msg('mcp.launchApproval.pendingLate', { name: nameOf(args) })));
}

/**
 * 承認待ちに答える。答え待ちの行だけを受ける。
 * choice なら答えを添えて起動し直し（起動中の行にする）、結果を呼び出し元に文で送って行を消す。別の問いが出たら、同じ行の問いを新しくして答え待ちに戻す。
 * cancel なら起動せずに、中止を呼び出し元に文で送って行を消す。
 */
export async function answerLaunchApproval(deps: ToolDeps, id: string, answer: LaunchApprovalAnswer): Promise<LaunchAnswerOutcome> {
  // 期限を過ぎた行には答えさせない（掃除の周期より先に答えが来ても、期限切れを先に呼び出し元へ送る）。
  sweepLaunchApprovals(deps);
  const row = getLaunchApproval(deps.db, id);
  if (!row || row.state !== 'pending') return 'missing';
  // 別の PC を指定した起動の行は、起動も結果の文も別の PC の頼みの経路で扱う（peer/launchInbox.ts、peer/launchPrep.ts）。
  if (row.peerRequestId) return deps.peerApproval ? deps.peerApproval.answer(row, answer) : 'missing';
  const lang = languageOf(deps);
  const name = nameOf(row.args);
  if ('cancel' in answer) {
    removeLaunchApproval(deps.db, id);
    sendToCaller(deps, row, render(lang, msg('mcp.launchApproval.cancelled', { name })));
    return 'cancelled';
  }
  if (!markLaunching(deps.db, id)) return 'missing';
  const ctx: ToolContext = { sessionId: row.fromSessionId, ...(row.launchedBy ? { launchedBy: row.launchedBy } : {}) };
  try {
    // 起動の成否を決める区間。ここで投げたら失敗である。
    const r = await createSessionTool(deps, ctx, row.args, { prepChoice: prepChoiceOf(answer.choice), approvalId: id });
    removeLaunchApproval(deps.db, id);
    // 起動はもう済んだ。呼び出し元への知らせが投げても、成否は変えずに log に留める。
    try {
      const sessionId = String(r.session_id ?? '');
      const url = String(r.url ?? '');
      sendToCaller(deps, row, render(lang, msg(r.preparing === true ? 'mcp.launchApproval.launchedPreparing' : 'mcp.launchApproval.launched', { name, sessionId, url })));
    } catch (e) {
      console.error('[launch-approvals] could not tell the caller about a launched session', e instanceof Error ? e.constructor.name : typeof e);
    }
    return 'launched';
  } catch (e) {
    if (e instanceof LaunchPendingApproval) return 'asked';
    removeLaunchApproval(deps.db, id);
    sendToCaller(deps, row, render(lang, msg('mcp.launchApproval.failed', { name, reason: errorText(lang, e) })));
    return 'failed';
  }
}

/** 期限（24 時間）を過ぎた承認待ちを消し、呼び出し元に期限切れを文で送る。 */
export function sweepLaunchApprovals(deps: ToolDeps, now = Date.now()): number {
  // 起動中のまま固まった送った側の写しは、期限の掃除と同じ周期で答え待ちに戻す。
  revertStaleMirrorLaunching(deps.db, now);
  const gone = expireLaunchApprovals(deps.db, now);
  for (const row of gone) {
    // 別の PC を指定した起動の行は、起動先が元の頼みに expired と答え、送った側には頼みの経路で到着する。ここでは文を送らない。
    if (row.peerRequestId) {
      try { deps.peerApproval?.expired(row); } catch (e) { console.error('[launch-approvals] could not expire a peer launch', e instanceof Error ? e.constructor.name : typeof e); }
      continue;
    }
    sendToCaller(deps, row, render(languageOf(deps), msg('mcp.launchApproval.expired', { name: nameOf(row.args) })));
  }
  return gone.length;
}

/**
 * サーバの起動時の回復（#882）。答えを受けて起動中にした後にアプリが止まった行を、答え待ちに戻す。
 * 起動先として保留した行は、頼んだ PC の写しが起動中のまま残っていることがあるので、問いを送り直す（peerApproval.resend）。
 */
export function recoverLaunchApprovals(deps: ToolDeps): number {
  const rows = recoverLaunchingApprovals(deps.db);
  for (const row of rows) {
    if (!row.peerRequestId || row.deviceId !== null) continue;
    try { deps.peerApproval?.resend?.(row); } catch (e) { console.error('[launch-approvals] could not resend a launch question', e instanceof Error ? e.constructor.name : typeof e); }
  }
  return rows.length;
}
