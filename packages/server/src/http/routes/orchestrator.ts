import { isOrchestratorOrigin, markOrchestratorText, VOICE_WINDOW_MARK, type OrchestratorOrigin } from '@agent-hangar/shared';
import type { Hono } from 'hono';
import { noteWeakTurn } from '../../orchestrator/turnMark.ts';
import { translatorOf } from '../../i18n/message.ts';
import { sanitizeInput } from '../../mcp/screenTools.ts';
import { noteTurnStart } from '../../mcp/waitTool.ts';
import { listAutoApprovals } from '../../orchestrator/autoApprovals.ts';
import type { AppDeps, LanguageDeps } from '../deps.ts';
import { BODY_LIMITS, readJson, tooLargeResult } from './common.ts';

/** 統括のパネルが使う経路の依存。 */
export type OrchestratorRouteDeps = Pick<AppDeps, 'db' | 'settings' | 'runs' | 'orchestratorKeeper'> & LanguageDeps;

/** queued は、統括が眠っていたので起こしてから渡すこと（呼び手は待たない。結果は統括の返事として届く）。 */
export type SendToOrchestratorResult = { ok: true; queued?: true } | { ok: false; status: 400 | 409 | 500; error: string };

/**
 * 統括の会話へ 1 本の文を送る。パネルの入力欄の経路と、声のサービスが同じ道を通る。
 * 頭の印は由来からここで付け直し（端末や声の補助からは受けない）、弱い声は索引が読む前から弱いターンと残す。
 * 統括が眠っていれば（常駐しない、docs/design.md「統括」の起動の時機）、keeper に起こさせ、手すきになってから渡す。ここでは待たない。
 */
export async function sendToOrchestrator(deps: OrchestratorRouteDeps, text: string, origin: OrchestratorOrigin): Promise<SendToOrchestratorResult> {
  const tr = translatorOf(deps.language);
  // 頭の印は端末から受けず、由来からサーバが付け直す。出来事や強い声を名乗らせないためである。
  const marked = markOrchestratorText(text, origin);
  if (marked === '') return { ok: false, status: 400, error: tr('common.field.required', { field: 'text' }) };
  const runOf = (id: string) => deps.runs.listAlive().runs.find((r) => r.sessionId === id);
  const put = async (sessionId: string, tmuxName: string): Promise<void> => {
    // 送信する前に残す。mcp の send_to_session と同じで、wait_for_session が前のターンの idle を終わりと読まないためである。
    noteTurnStart(deps.db, sessionId, { at: Date.now() });
    // 弱い声は、索引がこの文を読む前から弱いターンと読ませる（orchestrator/turnMark.ts）。
    if (marked.startsWith(VOICE_WINDOW_MARK)) noteWeakTurn(deps.db, sessionId);
    await deps.runs.sendInput(tmuxName, sanitizeInput(marked), true);
  };
  const sessionId = deps.settings().orchestrator?.sessionId ?? null;
  const run = sessionId ? runOf(sessionId) : undefined;
  if (sessionId && run) {
    try {
      await put(sessionId, run.tmuxName);
    } catch (e) {
      return { ok: false, status: 500, error: tr('orchestratorPane.error.sendFailed', { reason: e instanceof Error ? e.message : String(e) }) };
    }
    return { ok: true };
  }
  // 眠っている。起こしてから渡す（渡すときの統括の会話は、太って切り替わった新しい会話のこともある）。
  const r = deps.orchestratorKeeper?.deliver(async (id) => {
    const now = runOf(id);
    if (!now) throw new Error('the orchestrator is not running');
    await put(id, now.tmuxName);
  });
  if (!r?.ok) return { ok: false, status: 409, error: tr(r?.error === 'switching' ? 'orchestratorPane.error.switching' : 'orchestratorPane.error.notRunning') };
  return { ok: true, queued: true };
}

/**
 * 統括のパネルの口。
 * GET /orchestrator/approvals は自動許可の記録（新しい順）、POST /orchestrator/send はパネルの入力欄の文を統括の会話へ送る。
 * GET /orchestrator/state と POST /orchestrator/fresh、/stop、/wake はkeeper（orchestrator/keeper.ts）の口。
 * 送るのは統括の会話だけで、ほかの会話へは送れない（宛先は設定の orchestrator.sessionId で、本文からは受けない）。
 */
export function orchestratorRoutes(api: Hono, deps: OrchestratorRouteDeps): void {
  const tr = translatorOf(deps.language);

  api.get('/orchestrator/approvals', (c) => {
    const limit = Number(c.req.query('limit'));
    const since = Number(c.req.query('since'));
    return c.json({ approvals: listAutoApprovals(deps.db, { ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}), ...(Number.isFinite(since) && since > 0 ? { since } : {}) }) });
  });

  api.post('/orchestrator/send', async (c) => {
    const b = await readJson(c, BODY_LIMITS.memo);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.memo, tr);
    const body = b.value as { text?: unknown; origin?: unknown } | null | undefined;
    const text = body?.text;
    if (typeof text !== 'string') return c.json({ error: tr('common.field.mustBeString', { field: 'text' }) }, 400);
    // 由来（docs/design.md「統括」の安全の境界）。省けば打鍵とみなし、知らない値は断る。
    const origin = body?.origin === undefined ? 'typed' : body.origin;
    if (!isOrchestratorOrigin(origin)) return c.json({ error: tr('settings.error.badValue', { label: 'origin' }) }, 400);
    const r = await sendToOrchestrator(deps, text, origin);
    if (!r.ok) return c.json({ error: r.error }, r.status);
    // 眠っていた統括を起こしてから渡す。待たずに 202 を返し、結果は統括の返事として届く。
    if (r.queued) return c.json({ ok: true, queued: true }, 202);
    return c.json({ ok: true });
  });

  // 監視の状態（動いている、止まった理由、切り替え中、文脈の量）。監視が無ければ切。
  api.get('/orchestrator/state', (c) => c.json(deps.orchestratorKeeper?.state() ?? { status: 'off' }));

  const refused = (error: 'off' | 'switching') => ({ error: tr(error === 'off' ? 'orchestratorPane.error.off' : 'orchestratorPane.error.switching'), code: error });

  // 新しい会話で始め直す（docs/design.md「統括」の切り替えの手順）。申し送りの待ちが長いので、受けたら待たずに 202 を返す。
  api.post('/orchestrator/fresh', (c) => {
    const r = deps.orchestratorKeeper?.fresh('fresh') ?? { ok: false as const, error: 'off' as const };
    if (!r.ok) return c.json(refused(r.error), 409);
    return c.json({ ok: true }, 202);
  });

  // 止める（enabled は切らず、眠らせる）と、止まった状態や眠りを捨てて起動する。
  for (const [path, act] of [['/orchestrator/stop', 'stopByUser'], ['/orchestrator/wake', 'wake']] as const) {
    api.post(path, (c) => {
      const r = deps.orchestratorKeeper?.[act]() ?? { ok: false as const, error: 'off' as const };
      if (!r.ok) return c.json(refused(r.error), 409);
      return c.json({ ok: true });
    });
  }
}
