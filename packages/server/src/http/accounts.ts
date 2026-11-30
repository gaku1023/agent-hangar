import type { Context, Hono } from 'hono';
import type { AccountDirPreviewDto, AccountsDto, PeerLoginDto, UsageDto } from '@agent-hangar/shared';
import type { AccountAuth } from '../provider/claude-code/config/accountAuth.ts';
import { ensureAccountLinks, inspectAccountLinks, LINKED_ENTRIES, linkProblemMessage } from '../provider/claude-code/config/accountLinks.ts';
import { AccountError, PRIMARY_ACCOUNT_ID, type Account, type AccountStore } from '../config/accounts.ts';
import type { Db } from '../db/open.ts';
import { peerLoginsOf, type LoginShare } from '../config/loginShare.ts';
import { readPeerStatuses } from '../config/deviceStatus.ts';
import { isOnline } from '../peer/caller.ts';
import { defaultLanguage, type GetLanguage } from '../i18n/language.ts';
import { causeOf, errorText, msg, render, translatorOf, type Message } from '../i18n/message.ts';
import { sessionAccounts } from '../db/queries.ts';
import { RunError, type RunManager } from '../runs/manager.ts';
import type { AgentUsageTracker } from '../usage/agentUsage.ts';
import { sharedUsagesOf } from '../usage/share.ts';
import type { UsageTracker } from '../usage/statusline.ts';
import { fixableConflicts } from '../platform/links.ts';
import { linkConflictsOf, parseRepair, repairLinks, type LinkRepairTarget } from './linkRepair.ts';
import { buildCodexAccountsDto, codexAccountsRoutes, type CodexAccountsDeps } from './codexAccounts.ts';

export type AccountsDeps = { db: Db; store: AccountStore; auth: AccountAuth; usage: UsageTracker;
  /** Claude 以外のエージェントの枠。渡せば AccountsDto.agents に載せる（無ければ載せない）。 */
  agentUsage?: AgentUsageTracker;
  /** Codex のアカウント（/api/codex/accounts と AccountsDto.codex）。渡さない、または enabled が偽なら、Codex のアカウントは出さない。 */
  codex?: CodexAccountsDeps; runs: Pick<RunManager, 'switchAccount'>; primaryDir: string; broadcast: (accounts: AccountsDto) => void;
  /** この PC。渡せば、セッションのアカウントをこの PC の run だけから引く（db/queries.ts の sessionAccounts）。 */
  deviceId?: string;
  /** 共有表 account_logins の書き手。渡せば、アカウントを外したときにこの PC の行を消す。 */
  loginShare?: Pick<LoginShare, 'remove'>;
  /** 起動の前に待つこと（他端末の変更の取り込み）。resume と同じ扱いにするため、app.ts が渡す。 */
  beforeLaunch?: () => Promise<unknown>;
  /** 応答の文の言語。app.ts が渡す。渡さなければ日本語で出す。 */
  language?: GetLanguage };

/** リンクの問題。辞書の文か、OS が返した失敗の文である。 */
type LinkProblem = Message | string | null;

/** 点検の結果。fixable は、そのうち選んで直せるファイルの名前（AccountDto.linkConflicts）。 */
type LinkState = { problem: LinkProblem; fixable: string[] };
const NO_PROBLEM: LinkState = { problem: null, fixable: [] };

/** ディレクトリのリンクの具合。欠けているリンクや中身が同じ実ファイルはここで張り直し、別のものが置かれている項目だけを問題として返す。 */
function problemOf(primaryDir: string, a: Account): LinkState {
  if (a.id === PRIMARY_ACCOUNT_ID) return NO_PROBLEM;
  try {
    const r = ensureAccountLinks(primaryDir, a.dir);
    const fixable = fixableConflicts(primaryDir, a.dir, r.conflicts);
    return { problem: linkProblemMessage(r.conflicts, r.unlinked, fixable), fixable };
  } catch (e) { return { problem: causeOf(e), fixable: [] }; }
}

/** アカウントの id ごとの、最後に点検したリンクの結果。AccountsDeps は app.ts で写されるので、共有の AccountStore に結ぶ。文にするのは配るときなので、言語を変えたあとも点検し直さずに済む。 */
const linkProblems = new WeakMap<AccountStore, Map<string, LinkState>>();
const memoOf = (store: AccountStore): Map<string, LinkState> => {
  let m = linkProblems.get(store);
  if (!m) { m = new Map(); linkProblems.set(store, m); }
  return m;
};
/** 全アカウントのリンクを点検して張り直し、結果を覚える。 */
const checkLinks = (deps: AccountsDeps): void => { for (const a of deps.store.list()) memoOf(deps.store).set(a.id, problemOf(deps.primaryDir, a)); };

/**
 * checkLinks が真のときだけ、リンクを点検して張り直す（fs を読み書きする）。
 * statusline・認証の変化・起動からの配信は偽のまま、最後に点検した結果を使い回す。点検していないアカウントは null。
 */
export function buildAccountsDto(deps: AccountsDeps, opts: { checkLinks?: boolean } = {}): AccountsDto {
  const list = deps.store.list();
  const known = new Set(list.map((a) => a.id));
  const memo = memoOf(deps.store);
  for (const id of [...memo.keys()]) if (!known.has(id)) memo.delete(id);
  if (opts.checkLinks) checkLinks(deps);
  const language = (deps.language ?? defaultLanguage)();
  const problemText = (p: LinkProblem): string | null => (p !== null && typeof p === 'object' ? render(language, p) : p);
  const sessions: Record<string, string> = {};
  for (const [sid, aid] of Object.entries(sessionAccounts(deps.db, deps.deviceId))) if (known.has(aid)) sessions[sid] = aid;
  const codex = buildCodexAccountsDto(deps, opts);
  const agents = deps.agentUsage?.all(codex?.currentId);
  const peerUsage = peerUsageOf(deps.db, new Set(list.map((a) => a.name)));
  const peerLogins = deps.deviceId ? peerLoginsDtoOf(deps.db, deps.deviceId) : [];
  return {
    currentId: deps.store.current().id,
    accounts: list.map((a) => {
      const login = deps.auth.loginOf(a.id);
      return {
      ...a, primary: a.id === PRIMARY_ACCOUNT_ID, auth: deps.auth.get(a.id), usage: deps.usage.of(a.id), loginRunning: deps.auth.loginRunning(a.id), linkProblem: problemText((memo.get(a.id) ?? NO_PROBLEM).problem), linkConflicts: (memo.get(a.id) ?? NO_PROBLEM).fixable,
      ...(login ? { login } : {}),
      };
    }),
    sessions,
    ...(codex ? { codex } : {}),
    ...(agents ? { agents } : {}),
    ...(peerUsage ? { peerUsage } : {}),
    ...(peerLogins.length > 0 ? { peerLogins } : {}),
  };
}

/** 共有表の Claude の行のうち、この PC に無い名前のものだけを UsageDto にする。1 件も無ければ null。 */
function peerUsageOf(db: Db, localNames: Set<string>): Record<string, UsageDto> | null {
  const out: Record<string, UsageDto> = {};
  for (const [name, u] of sharedUsagesOf(db, 'claude')) if (!localNames.has(name)) out[name] = { fiveHour: u.fiveHour, sevenDay: u.sevenDay, updatedAt: u.observedAt };
  return Object.keys(out).length === 0 ? null : out;
}

/**
 * ほかの PC の Claude のアカウントのうち、未ログインかログインの途中の行（共有表 account_logins）。
 * 手元に無い名前の行も出す（別の PC にだけあるアカウントにも、この画面からログインを頼めるように）。
 * devices に無い PC の行は、名前を出せないので出さない。reachable は、相手が online で、起動を受け（accepts_launch が false でない）、版が足りる（様子の欄がある）とき。
 */
function peerLoginsDtoOf(db: Db, selfId: string): PeerLoginDto[] {
  const rows = peerLoginsOf(db, selfId, 'claude').filter((r) => !r.loggedIn || r.running);
  if (rows.length === 0) return [];
  const now = Date.now();
  const peers = new Map(readPeerStatuses(db, selfId).map((p) => [p.device_id, p]));
  const out: PeerLoginDto[] = [];
  for (const r of rows) {
    const p = peers.get(r.deviceId);
    if (!p) continue;
    out.push({ deviceId: r.deviceId, deviceName: p.name, accountName: r.accountName, loggedIn: r.loggedIn, email: r.email, plan: r.plan, running: r.running, url: r.url, rejected: r.rejected,
      reachable: isOnline(p, now) && !p.outdated && p.status?.accepts_launch !== false });
  }
  return out;
}

/** セッションが起動したとき（新規・再開・フォーク・ターミナルから）に accounts.update を配る。新しい run のアカウントが sessions に載るため。リンクは点検しない。 */
export function announceAccountsOnRunStarted(runs: Pick<RunManager, 'on'>, deps: AccountsDeps): () => void {
  return runs.on({ runStarted: () => deps.broadcast(buildAccountsDto(deps)) });
}

const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
  try {
    const v: unknown = await c.req.json();
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch { return {}; }
};

export function accountsRoutes(api: Hono, deps: AccountsDeps): void {
  const language = deps.language ?? defaultLanguage;
  const tr = translatorOf(language);
  const changed = (checkLinks = false) => { const d = buildAccountsDto(deps, { checkLinks }); deps.broadcast(d); return d; };
  /** AccountError と RunError を、その状態の JSON にして返す。 */
  const guard = async (c: Context, fn: () => Promise<Response> | Response): Promise<Response> => {
    try { return await fn(); } catch (e) {
      if (e instanceof AccountError || e instanceof RunError) return c.json({ error: errorText(language(), e) }, e.status);
      throw e;
    }
  };
  const must = (id: string): Account => {
    const a = deps.store.get(id);
    if (!a) throw new AccountError(404, msg('account.error.notFound'));
    return a;
  };

  codexAccountsRoutes(api, deps, changed);

  const target: LinkRepairTarget = { agent: 'claude-code', primaryDir: deps.primaryDir, names: LINKED_ENTRIES };
  // 中身が違うファイルの衝突の修復。GET は両側の中身、POST は選んで直し、点検の覚えを更新して AccountsDto を返す。
  api.get('/accounts/:id/link-conflicts', (c) => guard(c, () => c.json(linkConflictsOf(target, must(c.req.param('id'))))));
  api.post('/accounts/:id/link-conflicts', (c) => guard(c, async () => {
    const a = must(c.req.param('id'));
    const entries = parseRepair(target, await bodyOf(c));
    try { repairLinks(target, a, entries); } catch (e) { changed(true); throw e; }
    return c.json(changed(true) as object);
  }));

  api.get('/accounts', (c) => {
    // まだ読んでいない認証は裏で読み、終わったら accounts.update で到着する。応答は待たない。
    for (const a of deps.store.list()) deps.auth.ensureChecked(a);
    if (deps.codex?.enabled()) for (const a of deps.codex.store.list()) deps.codex.auth.ensureChecked(a);
    return c.json(buildAccountsDto(deps, { checkLinks: true }));
  });

  // 足す前の確かめ。画面の「アカウントを足す」が、名前と場所を打つたびに読む。何も作らず、何も書かない。
  api.get('/accounts/preview', (c) => guard(c, () => {
    const name = c.req.query('name') ?? '';
    const input = c.req.query('dir') ?? '';
    const suggested = input.trim() === '';
    const dir = suggested ? deps.store.suggestDir(name) : deps.store.resolveDir(input);
    const { exists, conflicts } = inspectAccountLinks(deps.primaryDir, dir);
    const body: AccountDirPreviewDto = { name, input, dir, suggested, exists, conflicts, registeredAs: deps.store.byDir(dir)?.name ?? null };
    return c.json(body);
  }));

  api.post('/accounts', (c) => guard(c, async () => {
    const b = await bodyOf(c);
    if (typeof b.name !== 'string' || (b.dir !== undefined && typeof b.dir !== 'string')) throw new AccountError(400, msg('account.request.nameAndDir'));
    // 場所は画面で打ったままの形（~/.claude-x）でも受ける。
    const a = deps.store.add({ name: b.name, dir: typeof b.dir === 'string' ? deps.store.resolveDir(b.dir) : undefined });
    // ディレクトリとリンクはここで作る（点検と同じ）。リンクの場所に別のものがあっても、作れなくても、登録は通し、linkProblem として見せる。
    checkLinks(deps);
    await deps.auth.refresh(a);
    return c.json(changed(), 201);
  }));

  api.put('/accounts/current', (c) => guard(c, async () => {
    const b = await bodyOf(c);
    if (typeof b.id !== 'string') throw new AccountError(400, msg('common.field.send', { field: 'id' }));
    deps.store.setCurrent(b.id);
    return c.json(changed());
  }));

  api.patch('/accounts/:id', (c) => guard(c, async () => {
    const b = await bodyOf(c);
    const patch: { name?: string; color?: string } = {};
    if (b.name !== undefined) { if (typeof b.name !== 'string') throw new AccountError(400, msg('common.field.sendString', { field: 'name' })); patch.name = b.name; }
    if (b.color !== undefined) { if (typeof b.color !== 'string') throw new AccountError(400, msg('common.field.sendString', { field: 'color' })); patch.color = b.color; }
    deps.store.update(c.req.param('id'), patch);
    return c.json(changed());
  }));

  api.delete('/accounts/:id', (c) => guard(c, () => {
    const id = c.req.param('id');
    // ログインの途中なら、外す前に子プロセスを止める（外したあとも claude が待ち続けないように）。最初のアカウントは外せないので触らない。
    if (id !== PRIMARY_ACCOUNT_ID) deps.auth.cancelLogin(id);
    const name = deps.store.get(id)?.name;
    deps.store.remove(id);
    if (name !== undefined) deps.loginShare?.remove('claude', name);
    deps.auth.forget(id);
    return c.json(changed());
  }));

  api.post('/accounts/:id/login', (c) => guard(c, () => {
    const a = must(c.req.param('id'));
    try { ensureAccountLinks(deps.primaryDir, a.dir); } catch (e) { throw new AccountError(400, causeOf(e)); }
    const started = deps.auth.login(a);
    if (started === 'no-claude') throw new AccountError(400, msg('run.launch.claudeMissing', { label: msg('settings.label.claudePath') }));
    if (started === 'running') return c.json({ error: tr('account.login.alreadyRunning') }, 409);
    return c.json(changed(true), 202);
  }));

  api.post('/accounts/:id/login/cancel', (c) => guard(c, () => {
    deps.auth.cancelLogin(must(c.req.param('id')).id);
    return c.json(changed());
  }));

  // ログインの画面に、利用者が貼った認証コードを打つ。コードはログに残さない。
  // 打った（ok）か、断られて新しいログインを始めた（rejected。断りの数が login.rejected に載る）なら AccountsDto を返す。
  // 画面が送った URL のコード入力の画面でない、ログインが走っていないときは、何も打たずに 409。
  api.post('/accounts/:id/login/code', (c) => guard(c, async () => {
    const a = must(c.req.param('id'));
    const b = await bodyOf(c);
    if (typeof b.code !== 'string' || (b.url !== undefined && typeof b.url !== 'string')) throw new AccountError(400, msg('common.field.sendString', { field: 'code' }));
    const r = await deps.auth.submitCode(a.id, b.code, typeof b.url === 'string' ? b.url : undefined);
    if (r === 'mismatch' || r === 'not-running') return c.json({ error: tr('peerChat.refusal.askMismatch') }, 409);
    return c.json(changed());
  }));

  api.post('/accounts/:id/refresh', (c) => guard(c, async () => {
    await deps.auth.refresh(must(c.req.param('id')));
    return c.json(changed());
  }));

  api.post('/sessions/:id/switch-account', (c) => guard(c, async () => {
    const b = await bodyOf(c);
    if (typeof b.account !== 'string') throw new AccountError(400, msg('common.field.send', { field: 'account' }));
    await deps.beforeLaunch?.();
    const result = await deps.runs.switchAccount(c.req.param('id'), b.account);
    // セッション画面で選んだら、新しいセッションの既定もそのアカウントにする（設計書の決定）。
    // Codex の会話は、switchAccount が Codex のいまのアカウントを変え済みである。Claude 側は変えない。
    const provider = (deps.db.prepare('select provider from sessions where id = ?').get(c.req.param('id')) as { provider: string } | undefined)?.provider;
    if (provider !== 'codex') deps.store.setCurrent(b.account);
    changed();
    return c.json(result as object, 201);
  }));
}
