import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { isOnReminder, isReturnOn, isReturnTime, localDate, returnAtMs, liveFilterOf, liveWithLimit, prepChoiceOf, quietLive, splitFtsTokens, type LaunchApprovalAnswer, type OnReminder, type PromoteResultDto, type SearchParamsDto, type SessionStateDto, type SessionStatus, type WakeOn, type LocalPathDto, type OpenPathResultDto, type OpenTargetsDto, extOfPath, openWithFor, openWithOf } from '@agent-hangar/shared';
import { touchRow } from '../../db/notify.ts';
import { countHeadless, getProject, isHeadlessSql, listSessions } from '../../db/queries.ts';
import { EDIT_TOOLS } from '../../indexer/write.ts';
import { LiveDigester } from '../../live/digest.ts';
import { PromoteError } from '../../projects/promote.ts';
import { searchSessions } from '../../search/search.ts';
import { sessionCounts } from '../../sessions/counts.ts';
import { sessionListPage } from '../../sessions/listPage.ts';
import { approveDeleteApproval, dismissDeleteApproval, rejectDeleteApproval } from '../../sessions/deleteApprovals.ts';
import { MoveError, moveSession } from '../../sessions/move.ts';
import { forgetSpawn } from '../../sessions/spawns.ts';
import { dismissOverlap } from '../../sessions/overlap.ts';
import { markSeen, markUnread } from '../../live/unread.ts';
import { noteViewing } from '../../live/viewing.ts';
import { resumeCwd } from '../../runs/handover.ts';
import { launchSettingsOf } from '../../runs/launchSettings.ts';
import { parkedSessionIds } from '../../sessions/park.ts';
import { stopReasonsOf } from '../../sessions/stopReasons.ts';
import { changedFilesOf } from '../../sessions/files.ts';
import { expandLocalPath, LOCAL_PATH_LEN_MAX, LOCAL_PATHS_MAX, resolveLocalPath } from '../../sessions/localPaths.ts';
import { DeleteError } from '../../sessions/trash.ts';
import { confirmSessionState, getSessionState, rejectSessionState, setSessionMuted, setSessionHidden, setSessionPinned, setSessionSnoozed, setSessionState, StateInputError } from '../../sessions/states.ts';
import { parseWakeOn } from '../../event/validate.ts';
import { readEvents, subagentIds } from '../../transcript/read.ts';
import { errorText, MessageError, render, translatorOf } from '../../i18n/message.ts';
import type { LaunchAnswerOutcome } from '../../mcp/launchApprovalTools.ts';
import type { AppDeps, LanguageDeps } from '../deps.ts';
import { BODY_LIMITS, editorOptsOf, externalOf, isEnoent, numberOr, readJson, sessionOf, tooLargeResult } from './common.ts';
import { wokeSince } from '../../sessions/wake.ts';
import { wakePaused } from '../../sessions/wakePaused.ts';

/** セッションの経路が使う依存。 */
export type SessionRouteDeps = Pick<AppDeps, 'db' | 'deviceId' | 'live' | 'runs' | 'summary' | 'promote' | 'external' | 'token' | 'digester' | 'overlapRefresh' | 'trash' | 'schedules' | 'events' | 'retention' | 'wakeOwner' | 'askLocal' | 'settings'> & LanguageDeps & {
  /** 起動の承認待ちに答える（mcp/launchApprovalTools.ts の answerLaunchApproval）。MCP と同じ組み立て（http/app.ts）が渡す。無ければ答えを断る。 */
  launchAnswer?: (id: string, answer: LaunchApprovalAnswer) => Promise<LaunchAnswerOutcome>;
};

/** セッションの状態として受け付ける値。Active は null で表す。 */
const SESSION_STATUSES = new Set(['paused', 'done', 'archived']);

/**
 * セッションの経路。
 * 一覧と 1 件、本文、サブエージェント、変更したファイル、実行中の要約、検索、エディタで開く、状態、昇格、事後要約を持つ。
 * 起動（resume、fork など）は run を作るので runs.ts にある。
 */
export function sessionRoutes(api: Hono, deps: SessionRouteDeps): void {
  const language = deps.language;
  const tr = translatorOf(deps.language);
  const { db, deviceId } = deps;
  const session = sessionOf(deps);
  const sessions = (opts: { projectId?: string; includeHeadless?: boolean } = {}) => listSessions(db, deps.live(), { ...opts, deviceId });
  const digester = deps.digester ?? new LiveDigester(db);
  const external = externalOf(deps);
  const liveSessionRow = (id: string) => db.prepare('select 1 from sessions where id = ? and deleted_at is null').get(id) !== undefined;
  const deletedSessionRow = (id: string) => db.prepare('select 1 from sessions where id = ? and deleted_at is not null').get(id) !== undefined;

  // headless=1 で、既定では外す非対話の会話（claude -p などのバッチ）も返す。プロジェクトの画面の絞り込みが使う。
  /** 数として読めない値（NaN）は渡されなかったものとする。 */
  const finite = (v: string | undefined): number | undefined => { const n = numberOr(v); return n !== undefined && Number.isFinite(n) ? n : undefined; };
  /** ids で一度に取れる会話の数の上限。 */
  const IDS_LIMIT = 500;
  // ids（カンマ区切り）で行をまとめて取る。開いたペイン、URL で開いた会話、起動元、知らせから跳んだ先がこの PC に無いときに画面が使う。
  // spawnedBy で、その会話を起動元に持つ子を取る。どちらも無ければ今までどおり全件（projectId で絞れる）を返す。
  api.get('/sessions', (c) => {
    const includeHeadless = c.req.query('headless') === '1';
    const ids = c.req.query('ids');
    const spawnedBy = c.req.query('spawnedBy');
    if (ids !== undefined) {
      const list = [...new Set(ids.split(',').map((x) => x.trim()).filter((x) => x !== ''))];
      if (list.length > IDS_LIMIT) return c.json({ error: `too many ids (max ${IDS_LIMIT})` }, 400);
      return c.json(listSessions(db, deps.live(), { deviceId, ids: list, ...(spawnedBy ? { spawnedBy } : {}) }));
    }
    if (spawnedBy) return c.json(listSessions(db, deps.live(), { deviceId, spawnedBy, includeHeadless }));
    return c.json(sessions({ projectId: c.req.query('projectId'), includeHeadless }));
  });
  // 会話の件数の集計。days を渡すと、その保存期間で消える数を数える（保存期間を変える確認が使う）。省けば今の保存期間で数える。
  api.get('/session-counts', (c) => {
    const days = finite(c.req.query('days'));
    return c.json(sessionCounts(db, { retentionDays: days ?? deps.retention.current().days, now: Date.now() }));
  });
  // 非対話の会話だけを、新しい順のページで返す（プロジェクトの画面の末尾に折りたたんだまとまりが使う）。limit を渡さなければ件数だけ。
  // :id より先に置く（headless が id として読まれないように）。
  api.get('/sessions/headless', (c) => {
    const projectId = c.req.query('projectId') || undefined;
    const limit = Math.min(200, Math.max(0, Math.floor(Number(c.req.query('limit')) || 0)));
    const offset = Math.max(0, Math.floor(Number(c.req.query('offset')) || 0));
    const total = countHeadless(db, projectId);
    return c.json({ sessions: limit === 0 ? [] : listSessions(db, deps.live(), { projectId, onlyHeadless: true, limit, offset, deviceId }), total });
  });
  api.get('/sessions/:id', (c) => {
    const s = session(c.req.param('id'));
    return s ? c.json(s) : c.json({ error: tr('session.error.notFound') }, 404);
  });
  api.get('/sessions/:id/events', (c) => {
    const q = c.req.query();
    const id = c.req.param('id');
    // 削除したセッションの本文は読ませない（本文はゴミ箱にあり、索引も片付けてある）。
    if (deletedSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    // 画面を開くと最新の側を求めてくる。そこが「セッションを開いたとき（主線）」なので、事後要約の契機はここに付ける。
    // 遡るとき（before）と追記を取り込むとき（fromSeq）は契機にしない。受け付けの可否は応答に影響しない。
    if (q.latest === '1' && !q.agentId) {
      try { deps.summary.enqueue(id); } catch { /* 要約の失敗で本文の読み出しを止めない */ }
    }
    // before は 0 を渡せなければならないので、numberOr（空文字と 0 を undefined にする）は使わない。
    const before = q.before === undefined || q.before === '' || !Number.isFinite(Number(q.before)) ? undefined : Number(q.before);
    try {
      return c.json(readEvents(db, id, { fromSeq: numberOr(q.fromSeq), limit: numberOr(q.limit), agentId: q.agentId || null, latest: q.latest === '1', beforeSeq: before }));
    } catch (e) {
      // 索引はあるのに本文ファイルが消えている場合だけ 404 にし、他は 500 に任せる。
      if (isEnoent(e)) return c.json({ error: tr('session.transcript.notOnThisComputer') }, 404);
      throw e;
    }
  });
  api.get('/sessions/:id/subagents', (c) => c.json(subagentIds(db, c.req.param('id'))));
  // そのセッションが編集系のツールで変えたファイル。索引だけから引くので、読み込んだ本文の取得範囲には依らず、本文のファイルが無くても返せる。
  api.get('/sessions/:id/files', (c) => {
    const id = c.req.param('id');
    if (!session(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    return c.json(changedFilesOf(db, id));
  });
  // 実行中のセッションの右ペイン。UI は追記のたびに取り直すが、索引が変わっていなければ覚えた要約を返す。
  api.get('/sessions/:id/live', (c) => {
    const id = c.req.param('id');
    if (!session(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    try {
      return c.json(digester.digest(id));
    } catch (e) {
      if (isEnoent(e)) return c.json({ error: tr('session.transcript.notOnThisComputer') }, 404);
      throw e;
    }
  });

  /** /api/search の status として受ける値。知らない値は絞り込みなしとして扱う。 */
  const STATUS_FILTERS: ReadonlySet<string> = new Set(['paused', 'done', 'archived', 'active', 'proposed']);
  api.get('/search', (c) => {
    const q = c.req.query();
    const live = q.live === 'running' || q.live === 'waiting' || q.live === 'ended' ? q.live : undefined;
    const stop = q.stop === 'permission' || q.stop === 'limited' ? q.stop : undefined;
    const status = q.status && STATUS_FILTERS.has(q.status) ? (q.status as NonNullable<SearchParamsDto['status']>) : undefined;
    const hideArchived = q.hideArchived === 'true' || q.hideArchived === '1';
    const sort = q.sort === 'recent' ? ('recent' as const) : undefined;
    const withRows = q.rows === '1';
    const tokens = splitFtsTokens(q.q ?? '');
    if (tokens.long.length === 0 && tokens.short.length === 0 && !q.file) {
      // 語も触ったファイルも無ければ、一覧の形にする。並び、絞り込み、入れ子は画面のローカルの一覧と同じ（shared の listPageOf）。
      // 「すべて」（status なし）はいつも Archived を除くので、hideArchived は見ない。
      const limit = Math.min(Math.max(finite(q.limit) ?? 50, 1), 200);
      const offset = Math.max(finite(q.offset) ?? 0, 0);
      const { page, sessions: rows } = sessionListPage(db, { live: deps.live(), runs: deps.runs.listAlive().runs, deviceId, filter: { projectId: q.projectId || undefined, since: finite(q.since), until: finite(q.until), live, stop, status }, offset, limit });
      const hits = page.rows.filter((r) => r.depth === 0).map((r) => ({ sessionId: r.id, matchCount: 0, snippets: [] }));
      return c.json({ hits, total: page.total, rows: page.rows, roots: page.roots, ...(withRows ? { sessions: rows } : {}) });
    }
    // 数え方は UI と同じ liveFilterOf に任せる。
    // Claude の一覧に載る前の run も実行中に入れる。
    const liveStatus = new Map(deps.live().map((l) => [l.sessionId, l.status]));
    const alive = new Set(deps.runs.listAlive().runs.filter((r) => r.endedAt === null).map((r) => r.sessionId));
    // 区切りを付けて休みのまま残っているものは、画面と同じく終了に数える。
    const parked = new Set(parkedSessionIds(db, deps.live(), deviceId));
    // 問いで待っている最中に Done、Archived、Paused にしたものは、付けた後に動き出すまで入力待ちに数えない（shared の quietLive。UI の数え方と同じ）。
    const settled = new Map((db.prepare("select session_id id, status, set_at at from session_states where status in ('done', 'archived', 'paused') and deleted_at is null").all() as { id: string; status: SessionStatus; at: number | null }[]).map((r) => [r.id, r]));
    // 自動で続かずにリセットを過ぎたもの（リセット済み）は、入力待ちに数える（shared の liveWithLimit。UI の数え方と同じ）。
    const stops = stopReasonsOf(db, deps.live(), Date.now());
    const liveOf = (sid: string, psid: string) => liveFilterOf(quietLive(liveWithLimit(liveStatus.get(psid) ?? null, stops.limit(psid)), settled.get(sid)?.status, wokeSince(db, sid, settled.get(sid)?.at ?? null)), alive.has(sid), parked.has(sid));
    const result = searchSessions(db, { q: q.q ?? '', projectId: q.projectId || undefined, since: numberOr(q.since), until: numberOr(q.until), live, stop, file: q.file || undefined, limit: numberOr(q.limit), offset: numberOr(q.offset), status, hideArchived, sort }, liveOf, (_sid, psid) => stops.reason(psid));
    // rows=1 なら当たった会話の行を添える。この PC に無い会話の行も、非対話の会話も出せる（ids で名指しするので外されない）。
    if (withRows) {
    const byId = new Map(listSessions(db, deps.live(), { deviceId, ids: result.hits.map((h) => h.sessionId) }).map((s) => [s.id, s]));
    return c.json({ ...result, sessions: result.hits.map((h) => byId.get(h.sessionId)).filter((s) => s !== undefined) });
    }
    // 一覧（bootstrap）に載らない非対話の会話は、画面が行を組めるように DTO を添える。当たりが無ければ鍵ごと送らない。
    const hitIds = result.hits.map((h) => h.sessionId);
    const ids = hitIds.length === 0 ? [] : (db.prepare(`select s.id from sessions s where s.id in (${hitIds.map(() => '?').join(',')}) and ${isHeadlessSql('s')}`).all(...hitIds) as { id: string }[]).map((r) => r.id);
    const extra = ids.length === 0 ? [] : listSessions(db, deps.live(), { ids, deviceId });
    return c.json(extra.length > 0 ? { ...result, sessions: extra } : result);
  });

  // 本文を送らなければ作業ディレクトリを開く。ほかの PC で作った会話は、再開と同じく、この PC の場所に読み替える。
  // file を送ると、そのセッションが編集系のツールで変えたファイル（event_index に残る綴りそのまま）だけを開く。
  // 画面の右欄の「変更したファイル」から来る道で、任意のパスを code に渡させないために、索引に無いパスは断る。
  api.post('/sessions/:id/open-editor', async (c) => {
    const s = session(c.req.param('id'));
    if (!s) return c.json({ error: tr('session.error.notFound') }, 404);
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const file = (b.value as { file?: unknown } | undefined)?.file;
    const opts = editorOptsOf(b.value, file !== undefined);
    if (opts === null) return c.json({ error: tr('session.file.badOptions') }, 400);
    if (file === undefined) return external(c, () => deps.external.openEditor({ target: resumeCwd(db, deviceId, { id: s.id, cwd: s.cwd, project_id: s.projectId }) ?? s.cwd, sessionId: s.id, ...opts }), true);
    if (typeof file !== 'string' || !path.isAbsolute(file)) return c.json({ error: tr('session.file.mustBeAbsolute') }, 400);
    const marks = EDIT_TOOLS.map(() => '?').join(',');
    const known = db.prepare(`select 1 from event_index where session_id = ? and tool_name in (${marks}) and file_path = ? limit 1`).get(s.id, ...EDIT_TOOLS, file);
    if (!known) return c.json({ error: tr('session.file.notChanged') }, 404);
    // 変えた後に消えたり、ディレクトリに替わったりしていたら開かない。
    // ディレクトリを渡すと、code はファイルではなくその中身を開いてしまう。
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return c.json({ error: tr('common.file.sourceMissing') }, 404);
    return external(c, () => deps.external.openEditor({ target: file, sessionId: s.id, ...opts }), true);
  });

  // 返答の本文に出たローカルのパス。画面が形で拾った候補を、この PC で確かめる（sessions/localPaths.ts）。
  // 別の PC の会話（記録がこの PC に無い）は、パスもその PC のものなので確かめない。
  api.post('/sessions/:id/local-paths', async (c) => {
    const s = session(c.req.param('id'));
    if (!s) return c.json({ error: tr('session.error.notFound') }, 404);
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const raw = (b.value as { paths?: unknown } | undefined)?.paths;
    if (!Array.isArray(raw)) return c.json({ error: tr('common.field.required', { field: 'paths' }) }, 400);
    if (s.remoteOnly) return c.json({ paths: [] satisfies LocalPathDto[] });
    const paths: LocalPathDto[] = [];
    for (const p of raw.slice(0, LOCAL_PATHS_MAX)) {
      if (typeof p !== 'string' || p.length > LOCAL_PATH_LEN_MAX) continue;
      const r = resolveLocalPath(p, { home: os.homedir() });
      if (r) paths.push({ path: p, ...r });
    }
    return c.json({ paths });
  });
  // 本文のパスを開く。確かめ直してから開き、プログラムを実行するファイルは mode が run のときだけ開く（画面が確かめた後）。
  api.post('/sessions/:id/open-path', async (c) => {
    const s = session(c.req.param('id'));
    if (!s) return c.json({ error: tr('session.error.notFound') }, 404);
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const v = (b.value ?? {}) as { path?: unknown; mode?: unknown; with?: unknown };
    const mode = v.mode === 'reveal' || v.mode === 'run' ? v.mode : v.mode === 'open' ? 'open' : null;
    if (typeof v.path !== 'string' || mode === null) return c.json({ error: tr('common.field.required', { field: 'path' }) }, 400);
    if (v.with !== undefined && v.with !== 'os' && v.with !== 'browser') return c.json({ error: tr('common.field.required', { field: 'with' }) }, 400);
    const r = s.remoteOnly ? null : resolveLocalPath(v.path, { home: os.homedir() });
    const target = r && r.length === v.path.length ? expandLocalPath(v.path, os.homedir()) : null;
    if (!r || target === null) return c.json({ error: tr('session.localPath.missing') }, 404);
    if (r.kind === 'exec' && mode === 'open') return c.json({ error: tr('session.localPath.needsRun') }, 409);
    // 開き先を選べるのは、ふつうのファイルを open で開くときだけ。拡張子は確かめ直したパスから取る（画面の言う拡張子は信じない）。
    const choosable = mode === 'open' && (r.kind === 'file' || r.kind === 'page');
    const to: 'os' | 'browser' = choosable ? (v.with ?? openWithFor(openWithOf(deps.settings().openWith), target) ?? 'os') : 'os';
    return external(c, async (): Promise<OpenPathResultDto> => {
      const o = await deps.external.openPath({ target, reveal: mode === 'reveal', with: to });
      return { ok: true, opened: o.opened, ...(o.fellBack ? { fellBack: true as const } : {}) };
    });
  });
  // 右クリックのメニュー用。そのファイルの今の開き先と、選べるアプリの表示名を返す。フォルダと実行ファイルには選ばせない。
  api.post('/sessions/:id/open-targets', async (c) => {
    const s = session(c.req.param('id'));
    if (!s) return c.json({ error: tr('session.error.notFound') }, 404);
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const v = (b.value ?? {}) as { path?: unknown };
    if (typeof v.path !== 'string') return c.json({ error: tr('common.field.required', { field: 'path' }) }, 400);
    const r = s.remoteOnly ? null : resolveLocalPath(v.path, { home: os.homedir() });
    const target = r && r.length === v.path.length ? expandLocalPath(v.path, os.homedir()) : null;
    if (!r || target === null) return c.json({ error: tr('session.localPath.missing') }, 404);
    if (r.kind !== 'file' && r.kind !== 'page') return c.json({ ext: null, current: 'os', osDefault: null, browser: null } satisfies OpenTargetsDto);
    return external(c, async (): Promise<OpenTargetsDto> => {
      const t = await deps.external.openTargets(target);
      return { ext: extOfPath(target), current: openWithFor(openWithOf(deps.settings().openWith), target) ?? 'os', osDefault: t.osDefault, browser: t.browser };
    });
  });

  // セッションのノート（PATCH /sessions/:id の memo）は 0.4.0 で外した。書く口は無い。
  // セッションの状態（Paused・Done・Archived）と Claude の提案の確定・却下。どれも利用者の操作で、MCP からは呼べない。
  // run に配る MCP の秘密は /api を開けない（authMiddleware は本体のトークンしか見ない）。
  // 成功したら、書いた行（session_states）から配る層が session.upsert を配る。画面の正はその配信である。
  const noStateCandidate = () => tr('session.status.noSuggestion');
  const stateResult = (c: Context, fn: () => { state: SessionStateDto; result?: string }) => {
    try {
      const r = fn();
      if (r.result === 'not_candidate') return c.json({ error: noStateCandidate() }, 409);
      return c.json({ state: r.state });
    } catch (e) {
      if (e instanceof StateInputError) return c.json({ error: errorText(language(), e) }, 400);
      throw e;
    }
  };
  /**
   * 状態を書いたあとで、Paused を再開させる結び付けを作る（#563）。
   * wakeOn は画面が持つ、再開の条件（外されていれば null）。
   * Paused は確定したままで、結び付けを作れなかったときは wake にその理由を載せる。
   */
  const settled = async (c: Context, fn: () => { state: SessionStateDto; result?: string }, wakeOn: WakeOn | null, id: string) => {
    let r: { state: SessionStateDto; result?: string };
    try {
      r = fn();
    } catch (e) {
      if (e instanceof StateInputError) return c.json({ error: errorText(language(), e) }, 400);
      throw e;
    }
    if (r.result === 'not_candidate') return c.json({ error: noStateCandidate() }, 409);
    if (!wakeOn) return c.json({ state: r.state });
    try {
      return c.json({ state: r.state, wake: await deps.events.bindings.createWake(id, wakeOn) });
    } catch (e) {
      if (e instanceof MessageError) return c.json({ state: r.state, wake: { status: 'failed', message: errorText(language(), e) } });
      throw e;
    }
  };
  /**
   * 本文の wakeOn。
   * 無ければ undefined、外したなら null、形が違えば MessageError。
   * 結び付けを作るのは object のときだけ。
   */
  const wakeOnOf = (v: unknown): WakeOn | null | undefined => (v === undefined ? undefined : v === null ? null : parseWakeOn(v));
  /**
   * Paused のリマインダーの時点が過去か。時刻があれば時点で、無ければ日で比べる（今日の日付は「その日のうち」なので通す）。
   * 形の違う日付と時刻はここでは断らない（書く側の検査が断る）。
   */
  const returnInPast = (returnOn: unknown, returnTime: unknown, now: number): boolean => {
    if (typeof returnOn !== 'string' || !isReturnOn(returnOn)) return false;
    if (typeof returnTime === 'string' && isReturnTime(returnTime)) return returnAtMs(returnOn, returnTime) <= now;
    return returnOn < localDate(now);
  };
  const pastReturnError = (c: Context, returnOn: string, returnTime: unknown) => c.json({ error: tr('session.status.returnInPast', { at: typeof returnTime === 'string' ? `${returnOn} ${returnTime}` : returnOn }) }, 400);
  const putSessionState = async (c: Context, id: string) => {
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    const b = await readJson(c, BODY_LIMITS.todo);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.todo, tr);
    const body = (b.value ?? {}) as { status?: unknown; note?: unknown; returnOn?: unknown; returnTime?: unknown; onReminder?: unknown; wakeOn?: unknown };
    if (body.status !== null && !(typeof body.status === 'string' && SESSION_STATUSES.has(body.status))) return c.json({ error: tr('session.status.invalid') }, 400);
    if (body.note !== undefined && typeof body.note !== 'string') return c.json({ error: tr('session.status.reasonMustBeString') }, 400);
    if (body.returnOn !== undefined && typeof body.returnOn !== 'string') return c.json({ error: tr('session.status.returnOnMustBeString') }, 400);
    if (body.returnTime !== undefined && typeof body.returnTime !== 'string') return c.json({ error: tr('session.status.returnTimeMustBeString') }, 400);
    if (body.onReminder !== undefined && !isOnReminder(body.onReminder)) return c.json({ error: tr('session.status.onReminderInvalid') }, 400);
    const status = body.status as SessionStatus | null;
    // Paused は、リマインダーの日付と時刻を両方持つ（2026-12-01）。日付だけ、日付なしの Paused は、画面とスマホからはもう作れない。
    if (status === 'paused' && !(body.returnTime && !body.returnOn) && (!body.returnOn || !body.returnTime)) return c.json({ error: tr('session.status.returnTimeRequired') }, 400);
    // 過去の時点の Paused は作れない。時刻が来たときの自動再開が、保存の直後に動くためである（2026-12-01）。
    if (status === 'paused' && returnInPast(body.returnOn, body.returnTime, Date.now())) return pastReturnError(c, body.returnOn as string, body.returnTime);
    let wakeOn: WakeOn | null | undefined;
    try { wakeOn = wakeOnOf(body.wakeOn); } catch (e) { if (e instanceof MessageError) return c.json({ error: errorText(language(), e) }, 400); throw e; }
    // 手で Paused にするときに、利用者が自分で選んだ条件。
    // Paused のときだけ結び付けにする。
    // Paused のまま書き直したときの前の結び付けは、wakeOn が object でなければそのまま残る（Paused を離れたときに消えるのは event/wakeScope.ts）。
    return settled(c, () => ({ state: setSessionState(db, deviceId, id, { status, note: body.note as string | undefined, returnOn: body.returnOn as string | undefined, returnTime: body.returnTime as string | undefined, onReminder: body.onReminder as OnReminder | undefined, setBy: 'user' }) }), status === 'paused' ? wakeOn ?? null : null, id);
  };
  api.put('/sessions/:id/state', (c) => putSessionState(c, c.req.param('id')));
  api.post('/sessions/:id/state/confirm', async (c) => {
    const id = c.req.param('id');
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const body = (b.value ?? {}) as { returnOn?: unknown; returnTime?: unknown; onReminder?: unknown; wakeOn?: unknown };
    if (body.onReminder !== undefined && !isOnReminder(body.onReminder)) return c.json({ error: tr('session.status.onReminderInvalid') }, 400);
    if (body.returnOn !== undefined && typeof body.returnOn !== 'string') return c.json({ error: tr('session.status.returnOnMustBeString') }, 400);
    if (body.returnTime !== undefined && typeof body.returnTime !== 'string') return c.json({ error: tr('session.status.returnTimeMustBeString') }, 400);
    let given: WakeOn | null | undefined;
    try { given = wakeOnOf(body.wakeOn); } catch (e) { if (e instanceof MessageError) return c.json({ error: errorText(language(), e) }, 400); throw e; }
    // 結び付けを作るのは、画面が wakeOn の object を送ったときだけ。
    // 送らない（今の画面、スマホ、古い画面）と null は、どちらも作らない。
    // 利用者が見ていない webhook を、確定のたびに付けないためである。
    // 提案の wake_on は、画面が見せて、利用者が外さなければこの本文で送り返す。
    const cand = getSessionState(db, id)?.candidate;
    const wakeOn = cand?.status === 'paused' ? given ?? null : null;
    // 確定する Paused の時点が過去なら断る。提案は残すので、利用者は日時を直して確定するか、却下できる。
    if (cand?.status === 'paused') {
      const on = body.returnOn !== undefined ? body.returnOn : cand.returnOn;
      const at = body.returnOn !== undefined ? body.returnTime : cand.returnTime;
      if (returnInPast(on, at, Date.now())) return pastReturnError(c, on as string, at);
    }
    const reminder = body.onReminder as OnReminder | undefined;
    return settled(c, () => confirmSessionState(db, deviceId, id, { ...(body.returnOn === undefined ? {} : { returnOn: body.returnOn as string, ...(body.returnTime !== undefined ? { returnTime: body.returnTime as string } : {}) }), ...(reminder ? { onReminder: reminder } : {}) }), wakeOn, id);
  });
  api.delete('/sessions/:id/spawn', (c) => {
    const id = c.req.param('id');
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    forgetSpawn(db, deviceId, id);
    return c.json({ ok: true });
  });
  api.post('/sessions/:id/state/reject', (c) => {
    const id = c.req.param('id');
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    return stateResult(c, () => rejectSessionState(db, deviceId, id));
  });
  // セッションを別のプロジェクトへ移す（sessions/move.ts）。動くのは hangar 上の所属だけで、本文と cwd は元のまま。
  // 利用者の操作なので、MCP の秘密では開けない（状態と同じ）。成功したら移した後の SessionDto を返す。画面の正は配る層の session.upsert である。
  api.put('/sessions/:id/project', async (c) => {
    const id = c.req.param('id');
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const projectId = (b.value as { projectId?: unknown } | undefined)?.projectId;
    if (typeof projectId !== 'string' || projectId === '') return c.json({ error: tr('common.field.required', { field: 'projectId' }) }, 400);
    try {
      moveSession(db, deviceId, id, projectId);
    } catch (e) {
      if (e instanceof MoveError) return c.json({ error: errorText(language(), e) }, e.status);
      throw e;
    }
    return c.json(session(id));
  });
  // セッションを消す（sessions/trash.ts）。本文を OS のゴミ箱へ移し、削除の印を書いて行を論理削除する。同期でほかの PC からも消える。
  // 実行中は 409、ゴミ箱へ移せなければ 500 で断り、何も変えない。利用者の操作なので、MCP の秘密では開けない（状態と同じ）。
  // 画面の正は、配る層の session.removed である。
  api.delete('/sessions/:id', async (c) => {
    try {
      await deps.trash.deleteSession(c.req.param('id'));
    } catch (e) {
      if (e instanceof DeleteError) return c.json({ error: errorText(language(), e) }, e.status);
      throw e;
    }
    return c.json({ ok: true });
  });
  // 同じファイルの編集の警告の「このファイルでは表示しない」。他の会話（with）とパスの組で覚え、向きによらず効く。
  api.post('/sessions/:id/overlap/dismiss', async (c) => {
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const body = (b.value ?? {}) as { with?: unknown; paths?: unknown };
    const paths = body.paths;
    if (typeof body.with !== 'string' || body.with === '' || !Array.isArray(paths) || paths.length === 0 || !paths.every((x): x is string => typeof x === 'string')) {
      return c.json({ error: tr('http.request.badShape') }, 400);
    }
    dismissOverlap(db, c.req.param('id'), body.with, paths, Date.now());
    deps.overlapRefresh?.();
    return c.body(null, 204);
  });
  // Paused の会話を今すぐ再開する（#549）。渡せてから Active にする。渡せなければ Paused のまま残し、理由を返す。
  api.post('/sessions/:id/try-now', async (c) => {
    const id = c.req.param('id');
    // 最後に動いた PC が別なら、そこで起動するよう頼む。到達しなければこの PC で起動する（今までの動き）。この PC が Paused でなければ頼まない。
    const owner = deps.wakeOwner && getSessionState(db, id)?.status === 'paused' ? deps.wakeOwner.ownerOf(id) : null;
    if (owner && (await deps.wakeOwner!.wake(id)) === 'woken-remote') return c.json({ ok: true, device: owner.name });
    try {
      const got = await wakePaused({ db, deviceId, deliver: deps.schedules.deliver }, id, (state) => (state.note ? tr('home.tryNow.prompt', { note: state.note }) : tr('home.tryNow.promptNoReason')));
      if (got === 'not_paused') return c.json({ error: tr('home.tryNow.notPaused') }, 409);
      if (got === 'busy') return c.json({ error: tr('home.tryNow.busy') }, 409);
    } catch (e) {
      return c.json({ error: errorText(deps.language(), e) }, 400);
    }
    return c.json({ ok: true });
  });
  // MCP の削除の依頼への答え（#547）。答えられるのは画面（とスマホの問い合わせ）だけで、MCP のツールには出さない。
  api.post('/delete-approvals/:id/approve', async (c) => c.json({ outcome: await approveDeleteApproval(db, deps.trash, c.req.param('id')) }));
  api.post('/delete-approvals/:id/reject', (c) => c.json({ ok: rejectDeleteApproval(db, c.req.param('id'), Date.now()) }));
  api.post('/delete-approvals/:id/dismiss', (c) => c.json({ ok: dismissDeleteApproval(db, c.req.param('id')) }));
  // MCP の起動の承認待ち（#882）への答え。body は { choice } か { cancel: true }。答えられるのは画面とスマホだけで、MCP のツールには出さない。
  api.post('/launch-approvals/:id/answer', async (c) => {
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const v = b.value as { choice?: unknown; cancel?: unknown } | null;
    const answer: LaunchApprovalAnswer | null = v?.cancel === true ? { cancel: true } : v && typeof v.choice === 'object' && v.choice !== null && !Array.isArray(v.choice) ? { choice: prepChoiceOf(v.choice) } : null;
    if (!answer || !deps.launchAnswer) return c.json({ error: tr('http.request.badShape') }, 400);
    return c.json({ outcome: await deps.launchAnswer(c.req.param('id'), answer) });
  });
  // 開いたら既読。未読の行を消して画面へ配る。行が無ければ何もしない。
  api.post('/sessions/:id/seen', (c) => {
    markSeen(db, c.req.param('id'));
    return c.body(null, 204);
  });
  // 画面がいま前に出して見ている会話（live/viewing.ts）。client は画面ごとの鍵で、sessionId が null なら見ていない。
  api.post('/viewing', async (c) => {
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const v = b.value as { client?: unknown; sessionId?: unknown } | null;
    const client = v?.client;
    const sessionId = v?.sessionId;
    if (typeof client !== 'string' || client.length === 0 || client.length > 100) return c.json({ error: tr('http.request.badShape') }, 400);
    if (sessionId !== null && (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 100)) return c.json({ error: tr('http.request.badShape') }, 400);
    noteViewing(client, sessionId);
    return c.body(null, 204);
  });
  // 未読に戻す。既存の未読の表に積むだけで、OS とスマホへは知らせない。
  api.post('/sessions/:id/unread', (c) => {
    const id = c.req.param('id');
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    markUnread(db, id, Date.now());
    return c.body(null, 204);
  });
  // ピン留め。状態と同じ行に置くので、同期で 2 台の PC にそろう。
  api.post('/sessions/:id/pin', async (c) => {
    const id = c.req.param('id');
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    const pinned = (b.value as { pinned?: unknown } | null)?.pinned;
    if (typeof pinned !== 'boolean') return c.json({ error: tr('http.request.badShape') }, 400);
    setSessionPinned(db, deviceId, id, pinned);
    return c.body(null, 204);
  });
  // ミュート（静かな会話）。ピン留めと同じ行に置くので、同期で 2 台の PC にそろう。
  api.post('/sessions/:id/mute', async (c) => {
    const id = c.req.param('id');
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    const muted = (b.value as { muted?: unknown } | null)?.muted;
    if (typeof muted !== 'boolean') return c.json({ error: tr('http.request.badShape') }, 400);
    setSessionMuted(db, deviceId, id, muted);
    return c.body(null, 204);
  });
  // 完了までスヌーズ。ミュートと同じ行に置くので、同期で 2 台の PC にそろう。戻す判定は、動かしている PC の live/snoozeWake.ts が行う。
  api.post('/sessions/:id/snooze', async (c) => {
    const id = c.req.param('id');
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    const snoozed = (b.value as { snoozed?: unknown } | null)?.snoozed;
    if (typeof snoozed !== 'boolean') return c.json({ error: tr('http.request.badShape') }, 400);
    setSessionSnoozed(db, deviceId, id, snoozed);
    return c.body(null, 204);
  });
  // サイドバーから会話を非表示にする。ピン留めと同じ行に置くので、同期で 2 台の PC にそろう。通知と未読には影響しない。
  api.post('/sessions/:id/hide', async (c) => {
    const id = c.req.param('id');
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    if (!liveSessionRow(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    const hidden = (b.value as { hidden?: unknown } | null)?.hidden;
    if (typeof hidden !== 'boolean') return c.json({ error: tr('http.request.badShape') }, 400);
    setSessionHidden(db, deviceId, id, hidden);
    return c.body(null, 204);
  });
  // 複製の新規ダイアログに入れる値。
  api.get('/sessions/:id/launch-settings', (c) => {
    const settings = launchSettingsOf(db, deviceId, c.req.param('id'));
    return settings ? c.json(settings) : c.json({ error: tr('session.error.notFound') }, 404);
  });
  api.post('/sessions/:id/promote', async (c) => {
    const id = c.req.param('id');
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const body = (b.value ?? {}) as { name?: unknown; gitInit?: unknown; moveFiles?: unknown; parent?: unknown };
    if (typeof body.name !== 'string') return c.json({ error: tr('common.field.required', { field: 'name' }) }, 400);
    // parent は作る場所。作成場所（設定）が空のとき、画面が Finder で選ばせて渡す。
    const parent = typeof body.parent === 'string' ? { parent: body.parent } : {};
    const before = session(id);
    if (!before) return c.json({ error: tr('session.error.notFound') }, 404);
    try {
      const r = deps.promote({ sessionId: id, name: body.name, gitInit: body.gitInit === true, moveFiles: body.moveFiles === true, ...parent });
      const project = getProject(db, deviceId, deps.live(), r.projectId)!;
      const updated = session(id)!;
      // 新しいプロジェクトとセッションは、書いた行から配る層が配る。
      // 昇格元のクイックセッションは、行は変わらないがセッションが 1 件減るので、名指しして配り直してもらう。
      if (before.projectId && before.projectId !== r.projectId) touchRow(db, 'projects', before.projectId);
      const out: PromoteResultDto = { project, session: updated, moved: r.moved, reason: r.reasonMessage ? render(language(), r.reasonMessage) : r.reason };
      return c.json(out, 201);
    } catch (e) {
      if (e instanceof PromoteError) return c.json({ error: errorText(language(), e) }, e.status);
      throw e;
    }
  });
  api.post('/sessions/:id/summarize', (c) => {
    const id = c.req.param('id');
    if (!session(id)) return c.json({ error: tr('session.error.notFound') }, 404);
    // 受け付けられなくても 202 を返す。UI は accepted を見て「作成中」を出すかどうかだけを決める。
    // 要約は補助の機能なので、受け付けが投げても 500 にせず accepted: false で返す（GET /events と同じ扱い）。
    let accepted = false;
    try { accepted = deps.summary.enqueue(id, { force: true }); } catch { accepted = false; }
    return c.json({ accepted }, 202);
  });
}
