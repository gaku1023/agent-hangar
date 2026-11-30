import { remoteShellRoutes } from './routes/remoteShell.ts';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { COMPAT_VERSION, t, type Language, type SettingsDto, type SyncSkippedDto, type SyncStatusBody } from '@agent-hangar/shared';
import { createMcpApp } from '../mcp/app.ts';
import { answerLaunchApproval } from '../mcp/launchApprovalTools.ts';
import { permissionPolicySaver } from '../mcp/orchestratorTools.ts';
import type { ToolDeps } from '../mcp/tools.ts';
import { accountsRoutes, type AccountsDeps } from './accounts.ts';
import { authMiddleware, tokenEquals, tokenFromRequest } from './auth.ts';
import type { AppDeps } from './deps.ts';
import { artifactRoutes } from './routes/artifacts.ts';
import { notifyRoutes } from './routes/notify.ts';
import { awayRoutes } from './routes/away.ts';
import { heldRoutes } from './routes/held.ts';
import { peerChatRoutes } from './routes/peerChat.ts';
import { sessionAskRoutes } from './routes/sessionAsk.ts';
import { peerLaunchRoutes } from './routes/peerLaunch.ts';
import { bootstrapRoutes } from './routes/bootstrap.ts';
import { limitResumeRoutes } from './routes/limitResumes.ts';
import { beforeLaunchOf } from './routes/common.ts';
import { instructionRoutes } from './routes/instructions.ts';
import { setupGuideRoutes } from './routes/setupGuide.ts';
import { shareRoutes } from './routes/share.ts';
import { orchestratorRoutes } from './routes/orchestrator.ts';
import { voiceRoutes } from './routes/voice.ts';
import { translateRoutes } from './routes/translate.ts';
import { ramRoutes } from './routes/ram.ts';
import { eventRoutes } from './routes/events.ts';
import { scheduleRoutes } from './routes/schedules.ts';
import { projectRoutes } from './routes/projects.ts';
import { promptRoutes } from './routes/prompt.ts';
import { retentionRoutes } from './routes/retention.ts';
import { runRoutes } from './routes/runs.ts';
import { sessionRoutes } from './routes/sessions.ts';
import { settingsRoutes, toSettingsDto } from './routes/settings.ts';
import { syncRoutes } from './routes/sync.ts';
import { systemRoutes } from './routes/system.ts';
import { opencodeProviderRoutes } from './routes/opencodeProviders.ts';
import { gitRoutes } from './routes/git.ts';
import { GitService } from '../git/service.ts';
import { gitPath } from '../git/find.ts';
import { spawnGit } from '../git/status.ts';
import { todoRoutes } from './routes/todos.ts';
import { usageRoutes } from './routes/usage.ts';
import { isUnderScratch } from '../projects/scratch.ts';

/**
 * HTTP の層の組み立て。
 * 経路の中身は資源ごとのファイル（routes/*.ts）にあり、ここは認証を当てて、それらを登録するだけである。
 * 依存の一覧（AppDeps）は deps.ts にある。
 * 下の再輸出は、これらを app.ts から引いている呼び手を切らないためである。
 */
export type { AppDeps, ExternalApi, RunsApi, SummaryApi, SummaryEnqueueOpts, SyncApi } from './deps.ts';
/**
 * 型は shared に移した。
 * 画面も同じ形を読むので、正本は 1 つにしてある。
 * ここから再輸出しておくのは、この 2 つを app.ts から引いている呼び手を切らないためである。
 */
export type { SyncSkippedDto, SyncStatusBody };

/**
 * トークンのクッキーの寿命。
 * 期限を書かないとブラウザを閉じたときに消え、そのたびにトークン付きの URL が要る。
 * ブックマークから開き直せるように 1 年残す。
 */
const ENTRY_COOKIE_MAX_AGE = 31536000;
/** UI の HTML と一緒に配るトークンのクッキー。 */
const entryCookie = (token: string) => `hangar_token=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ENTRY_COOKIE_MAX_AGE}`;
/**
 * 鍵を持たずに GET / を叩いたときに返す案内。
 * トークンは書かない。ここは認証の前なので、誰が見ているか分からない。
 * 文は辞書（http.entry.*）から引く。コマンドの名前は訳さないので、引数で渡す。
 */
const entryNoticeHtml = (language: Language) => `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agent-hangar</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; display: grid; place-items: center; min-height: 100vh; background: #f7f7f8; color: #1b1b1f; font-family: system-ui, sans-serif; line-height: 1.8; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.25rem; margin: 0 0 1rem; }
  p { margin: 0 0 0.75rem; color: #44454b; }
  code { background: #ececef; border-radius: 4px; padding: 0.1em 0.4em; font-family: ui-monospace, monospace; }
</style>
</head>
<body>
<main>
<h1>${t(language, 'http.entry.title')}</h1>
<p>${t(language, 'http.entry.openFromUrl', { command: '<code>hangar start</code>' })}</p>
<p>${t(language, 'http.entry.printUrl', { command: '<code>hangar url</code>' })}</p>
<p>${t(language, 'http.entry.cookieStays')}</p>
</main>
</body>
</html>
`;
/**
 * UI に付ける守りの見出し。
 * `SameSite=Strict` の「サイト」はポートを数えないので、ローカルの別のポートに置かれたページでもクッキーは載る。
 * 枠に嵌めて被せて押させる手を止めるため、frame-ancestors と X-Frame-Options の両方を返す。
 * ほかの指示は、配っている dist の作りに合わせて絞っている。
 * インライン script は無いので script-src は 'self' だけでよい。
 * style は React の style 属性と xterm が実行時に書くので 'unsafe-inline' が要る。
 * font は @fontsource が data: の woff を含むので data: を許す。favicon も data: の SVG である。
 * connect は同じ元と、ターミナルの WebSocket のためのループバックだけにする。
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.map': 'application/json' };

/** HTTP API を組み立てる。/api 配下は認証必須で、/health と UI 配信だけが素通しになる。 */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  // 言語の読み手は、組み立てる側が 1 つ作って渡す。経路と MCP のツールへ同じものを配る。
  const { language } = deps;
  const { db, deviceId } = deps;

  // 鍵の要らない経路なので、起動の進み具合は段階と件数だけを載せる。
  // compat は互換の版番号で、Rust 側は 4177 の既存のサーバを、自分と同じ版のときだけ採る（apps/desktop/src-tauri/src/health.rs の judge_existing）。
  app.get('/health', (c) => c.json({ ok: true, version: deps.version, compat: COMPAT_VERSION, ready: deps.ready(), index: deps.indexer.progress() }));

  const api = new Hono();
  api.use('*', authMiddleware(deps.token, deps.port, language));

  // 経路の登録。同じメソッドで同じパスに当たる経路の組は無いので、当たり方は登録の順に依らない。
  // 経路を足すときも、そうなるようにパスを決める。
  // アカウントの切り替えは、resume と同じく起動の前に同期の取り込みを待つ。
  const accountsDeps: AccountsDeps = { beforeLaunch: beforeLaunchOf(deps), language, ...deps.accounts };
  accountsRoutes(api, accountsDeps);
  bootstrapRoutes(api, deps);
  limitResumeRoutes(api, deps);
  projectRoutes(api, deps);
  promptRoutes(api, deps);
  // 起動の承認待ちへの答えは、MCP と同じ組み立て（下の mcpDeps）で起動し直す。経路は要求のたびに呼ぶので、mcpDeps はその時にはできている。
  sessionRoutes(api, { ...deps, launchAnswer: (id, answer) => answerLaunchApproval(mcpDeps, id, answer) });
  settingsRoutes(api, deps);
  retentionRoutes(api, deps);
  systemRoutes(api, deps);
  opencodeProviderRoutes(api, deps);
  syncRoutes(api, deps);
  runRoutes(api, deps);
  usageRoutes(api, deps);
  todoRoutes(api, deps);
  orchestratorRoutes(api, deps);
  voiceRoutes(api, deps);
  translateRoutes(api, deps);
  ramRoutes(api, deps);
  scheduleRoutes(api, deps);
  eventRoutes(api, deps);
  instructionRoutes(api, deps);
  shareRoutes(api, deps);
  setupGuideRoutes(api, deps);
  artifactRoutes(api, deps);
  notifyRoutes(api, deps);
  peerLaunchRoutes(api, { ...deps, language });
  peerChatRoutes(api, deps);
  sessionAskRoutes(api, deps);
  awayRoutes(api, { ...deps, language });
  heldRoutes(api, { ...deps, language });
  remoteShellRoutes(api, deps);
  gitRoutes(api, { ...deps, git: deps.git ?? new GitService({ db, deviceId, live: deps.live, broadcast: (git) => deps.hub.broadcast({ type: 'git.upsert', git }), exec: () => { const f = gitPath(); return f ? spawnGit(f) : null; } }) });

  app.route('/api', api);
  // MCP は自前の認証と Origin の検査を持つので、/api の認証を通さずに直接 mount する。
  const mcpDeps: Parameters<typeof createMcpApp>[0] = { db, deviceId, port: deps.port, token: deps.token, live: deps.live, runs: deps.runs, trash: deps.trash, usage: () => deps.usage.current(), accounts: deps.accounts, ...(deps.peerCall ? { peer: deps.peerCall } : {}), ...(deps.accounts.codex ? { codexAccounts: deps.accounts.codex.store } : {}), language, settings: deps.settings, openPrompt: (ev) => { deps.hub.broadcast(ev); }, saveNotifyPreference: (p) => { const s = deps.updateSettings({ notifyPreference: p }); deps.hub.broadcast({ type: 'settings.changed', settings: toSettingsDto(s), keys: ['notifyPreference'] }); }, settingsAccess: settingsAccessOf(deps), projectAccess: projectAccessOf(deps), savePermissionPolicy: permissionPolicySaver({ updateSettings: deps.updateSettings, broadcast: (ev) => { deps.hub.broadcast(ev); }, toDto: toSettingsDto }), ...(deps.askLocal ? { askLocal: deps.askLocal } : {}), ...(deps.peerChat ? { peerViewer: deps.peerChat } : {}), openUrl: (u) => deps.external.openUrl(u), ...(deps.permissionAsks ? { permissionAsks: deps.permissionAsks } : {}), ...(deps.hookDecisions ? { hookDecisions: deps.hookDecisions } : {}), ...(deps.held ? { held: deps.held } : {}), ...(deps.asksOf ? { asksOf: deps.asksOf } : {}), ...(deps.holdUnread ? { holdUnread: true } : {}), ...(deps.orchestratorKeeper ? { orchestratorHandoff: (id: string, text: string) => deps.orchestratorKeeper!.receiveHandoff(id, text) } : {}), ...(deps.callerText ? { callerText: deps.callerText } : {}), ...(deps.peerApproval ? { peerApproval: deps.peerApproval } : {}) };
  app.route('/mcp', createMcpApp(mcpDeps));

  if (deps.uiDist) {
    const dist = path.resolve(deps.uiDist);
    const assets = path.join(dist, 'assets');
    const index = () => fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
    app.get('/', (c) => {
      // トークン付きの URL で開かれたか、もうクッキーを持っているときだけ UI を配る。
      // 素の GET / にクッキーを配ると、curl 1 本で誰でもトークンを取れてしまう。
      const authed = tokenEquals(c.req.query('t'), deps.token) || tokenEquals(tokenFromRequest(c.req.raw.headers, c.req.header('cookie')), deps.token);
      c.header('Cache-Control', 'no-store');
      // 鍵の有無に関わらず付ける。枠に嵌められるのは、認証が通ったあとの姿である。
      c.header('X-Frame-Options', 'DENY');
      c.header('Content-Security-Policy', CSP);
      if (!authed) return c.html(entryNoticeHtml(language()), 401);
      // ここで鍵をクッキーに換える。URL に残った鍵は UI が history.replaceState で消す。
      c.header('Set-Cookie', entryCookie(deps.token));
      return c.html(index());
    });
    app.get('/assets/*', (c) => {
      // 壊れたパーセント符号化は decodeURIComponent が投げるので、そういう要求は素直に 404 にする。
      let decoded: string;
      try { decoded = decodeURIComponent(c.req.path); } catch { return c.notFound(); }
      const file = path.resolve(dist, decoded.replace(/^\//, ''));
      // assets の外へ抜ける経路と存在しないファイルは 404 にする。
      if (!file.startsWith(assets + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return c.notFound();
      c.header('Content-Type', MIME[path.extname(file)] ?? 'application/octet-stream');
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
      return c.body(fs.readFileSync(file));
    });
  }
  return app;
}

/**
 * MCP のプロジェクトを作るツール（mcp/projectTools.ts）の口。
 * 書くのは画面と同じ POST /api/projects と POST /api/sessions/:id/promote の処理で、認証の層を外したその経路だけの Hono に投げる。
 * 名前と場所の検査、未分類の会話の紐づけ、画面への配りは、画面から呼んだときと同じになる。
 */
function projectAccessOf(deps: AppDeps): NonNullable<ToolDeps['projectAccess']> {
  const routes = new Hono();
  projectRoutes(routes, deps);
  sessionRoutes(routes, deps);
  const post = async (url: string, body: Record<string, unknown>) => {
    const res = await routes.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const json = (await res.json()) as Record<string, unknown>;
    return res.ok ? { ok: true as const, status: res.status, body: json } : { ok: false as const, status: res.status, error: typeof json.error === 'string' ? json.error : `HTTP ${res.status}` };
  };
  return {
    workspaceRoot: () => deps.settings().workspaceRoot,
    quickDir: (sessionId) => {
      const r = deps.db.prepare('select cwd from sessions where id = ? and deleted_at is null').get(sessionId) as { cwd: string } | undefined;
      return r && isUnderScratch(deps.home, r.cwd) ? r.cwd : null;
    },
    createProject: (body) => post('/projects', body),
    promoteSession: (sessionId, body) => post(`/sessions/${encodeURIComponent(sessionId)}/promote`, body),
  };
}

/**
 * MCP の設定のツール（mcp/settingsTools.ts）の口。
 * 書くのは画面と同じ PATCH /api/settings の処理で、認証の層を外した設定の経路だけの Hono に投げる（値の検査、保存、画面への配りをそのまま使う）。
 */
function settingsAccessOf(deps: AppDeps): NonNullable<ToolDeps['settingsAccess']> {
  const routes = new Hono();
  settingsRoutes(routes, deps);
  return {
    settingsDto: () => toSettingsDto(deps.settings()),
    patchSettings: async (body) => {
      const res = await routes.request('/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const json = (await res.json()) as SettingsDto & { error?: string };
      return res.ok ? { ok: true, settings: json } : { ok: false, error: typeof json.error === 'string' ? json.error : `HTTP ${res.status}` };
    },
  };
}
