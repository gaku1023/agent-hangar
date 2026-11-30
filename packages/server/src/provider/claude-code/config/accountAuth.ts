import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import type { AccountAuthDto, AccountDto } from '@agent-hangar/shared';
import { authStatusDrifts } from '../compat/cli.ts';
import { NO_COMPAT, type CompatSink } from '../compat/types.ts';
import { PRIMARY_ACCOUNT_ID, type Account } from '../../../config/accounts.ts';
import { needsShell } from '../../../platform/exec.ts';
import { stripControl, type PaneOps } from '../../../tmux/pane.ts';
import { parseLoginCode, typeLoginCode } from '../screen/loginCode.ts';

export type RunClaude = (bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal) => Promise<{ code: number | null; stdout: string }>;

const STATUS_TIMEOUT_MS = 10_000;
/** ブラウザでの承認を待つ上限。過ぎたら claude を終わらせ、未ログインのままにする。 */
const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** ディレクトリのログインより優先される認証の変数。渡すと、選んだアカウントではないもので動く。 */
const AUTH_OVERRIDES = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
/** ログインのペインの画面を読む間隔。 */
const LOGIN_POLL_MS = 1000;
/** コードを打ってから画面が変わる（受け付けられるか、誤りが出る）のを待つ長さと間隔。サーバとのやり取りがあるので長めにする。 */
const CODE_WAIT_MS = 15_000;
const CODE_STEP_MS = 100;

/**
 * 標準出力はパイプで読む。claude はパイプへ書き切る前に終わることがあり、パイプの容量（8KB〜16KB）を越える出力は切れうるが、
 * ここで読むのは `auth status --json`（1 つのログインを表す数項目の JSON、1KB に満たない）だけで、`auth login` の出力は読まない。
 */
/**
 * claude の起動し方。Windows の .cmd と .bat（npm で入れた claude）は cmd.exe を通さないと起動できない（execFile が EINVAL で投げる）。
 * そのときはパスを引用符で包み、引数と 1 本の命令にして cmd.exe に渡す。
 * 引数を別に渡すと、Node が shell と引数の組み合わせに DEP0190 の警告を出すためである。
 * 引数は hangar が決めた固定の語（auth status --json、auth login）だけなので、引用の心配は無い。
 */
export function claudeExecOf(bin: string, args: string[], platform: NodeJS.Platform = process.platform): { file: string; args: string[]; shell: boolean } {
  return needsShell(bin, platform) ? { file: [`"${bin}"`, ...args].join(' '), args: [], shell: true } : { file: bin, args, shell: false };
}

const realRun: RunClaude = (bin, argv, env, timeoutMs, signal) => new Promise((resolve, reject) => {
  const { file, args, shell } = claudeExecOf(bin, argv);
  execFile(file, args, { env, shell, windowsHide: true, timeout: timeoutMs, signal, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 1024 * 1024 }, (err, stdout) => {
    // 終了コードが 0 でないだけなら、標準出力を読む側に任せる。起動できない、時間切れは失敗にする。
    if (err) {
      const code: unknown = (err as { code?: unknown }).code;
      if (typeof code !== 'number' || (err as { killed?: boolean }).killed) return reject(err);
      return resolve({ code, stdout });
    }
    resolve({ code: 0, stdout });
  });
});

/** アカウントのディレクトリで claude を起動するときの環境。最初のアカウントは CLAUDE_CONFIG_DIR を付けない。 */
export function accountEnv(account: Account, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!AUTH_OVERRIDES.includes(k) && v !== undefined) env[k] = v;
  if (account.id !== PRIMARY_ACCOUNT_ID) env.CLAUDE_CONFIG_DIR = account.dir;
  return env;
}

/** PowerShell の単一引用。中の ' は 2 つ重ねる。 */
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * ログインのペインで起動するコマンド。環境は accountEnv と同じにする。
 * tmux の新しいセッションは tmux サーバの環境を継ぐので、足さないだけでは認証の変数が外れない。
 * macOS と Linux は env -u で外し、Windows は PowerShell で外してから claude を起動する（.cmd の claude も & で起動できる）。
 */
export function loginPaneCommand(bin: string, account: Account, platform: NodeJS.Platform = process.platform): string[] {
  const dir = account.id !== PRIMARY_ACCOUNT_ID ? account.dir : null;
  if (platform === 'win32') {
    const set = dir !== null ? `$env:CLAUDE_CONFIG_DIR = ${psQuote(dir)}; ` : '';
    return ['powershell.exe', '-NoLogo', '-NoProfile', '-Command', `Remove-Item -ErrorAction SilentlyContinue ${AUTH_OVERRIDES.map((k) => `Env:${k}`).join(',')}; ${set}& ${psQuote(bin)} auth login`];
  }
  return ['env', ...AUTH_OVERRIDES.flatMap((k) => ['-u', k]), ...(dir !== null ? [`CLAUDE_CONFIG_DIR=${dir}`] : []), bin, 'auth', 'login'];
}

/** 設定のログインの状態（AccountDto.login のうち Claude の分）。 */
export type ClaudeLoginState = NonNullable<AccountDto['login']>;
/** コードを送った結果。not-running はペインのログインが走っていないこと、mismatch は画面が送った URL のコード入力の画面でなかったこと。 */
export type SubmitCodeResult = 'ok' | 'rejected' | 'mismatch' | 'not-running';

/** 子プロセスで走るログイン（tmux が使えないとき）。 */
type ExecLogin = { kind: 'exec'; ctl: AbortController };
/** ペインで走るログイン。url は画面から読んだ URL、rejected は断られたコードの数（やり直しのたびに引き継ぐ）。 */
type PaneLogin = { kind: 'pane'; account: Account; panes: PaneOps; name: string; url: string | null; rejected: number; submitting: boolean; poll: ReturnType<typeof setInterval>; limit: ReturnType<typeof setTimeout> };
type Login = ExecLogin | PaneLogin;

/** ログインのペインの名前。hangar が決める固有のもので、会話の画面の名前と重ならない。 */
const loginPaneName = (account: Account): string => `hangar-login-${account.id.replace(/[^A-Za-z0-9_-]/g, '_')}-${randomBytes(4).toString('hex')}`;

const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** `claude auth status --json` の出力から、画面に出す 4 つだけを取り出す。 */
export function parseAuthStatus(stdout: string, now: number): AccountAuthDto | null {
  let raw: unknown;
  try { raw = JSON.parse(stdout); } catch { return null; }
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.loggedIn !== 'boolean') return null;
  return { loggedIn: r.loggedIn, email: text(r.email), plan: text(r.subscriptionType), orgName: text(r.orgName), checkedAt: now };
}

/**
 * アカウントごとの認証の状態。claude 自身に聞くだけで、トークンは読まない。
 * ログインも claude 自身の流れ（ブラウザでの承認）に任せる。
 * tmux（Windows は psmux）が使えるときは、claude auth login を hangar の専用のペインで動かし、画面の URL を状態に載せ、利用者が貼ったコードを打つ。
 * 使えないときは、子プロセスを起動して終わるのを待つだけである。
 */
export class AccountAuth {
  private readonly cache = new Map<string, AccountAuthDto>();
  /** 走っているログイン。 */
  private readonly logins = new Map<string, Login>();
  /** 一度でも読み終えたアカウント。読めなかった（claude が無い、失敗）ものも数える。 */
  private readonly checked = new Set<string>();
  private readonly refreshing = new Set<string>();
  private onChange: (() => void) | undefined;
  private readonly run: RunClaude;
  private readonly now: () => number;
  private readonly compat: CompatSink;
  private readonly sleep: (ms: number) => Promise<void>;

  /**
   * panes はログインのペインを作る口で、tmux の設定が変わると替わるので都度引く。null なら子プロセスで起動する。
   * home はペインの作業の場所。onAuth は読み直した認証（読めたものだけ）を受ける口で、ログインの状態の共有表に書くのに使う。
   */
  constructor(private readonly o: { claudeBin: () => string | null; run?: RunClaude; now?: () => number; onChange?: () => void; compat?: CompatSink;
    panes?: () => PaneOps | null; home?: string; platform?: NodeJS.Platform; sleep?: (ms: number) => Promise<void>;
    onAuth?: (account: Account, auth: AccountAuthDto) => void }) {
    this.onChange = o.onChange;
    this.run = o.run ?? realRun;
    this.now = o.now ?? (() => Date.now());
    this.compat = o.compat ?? NO_COMPAT;
    this.sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /** 通知先が投げても、状態の更新は済んでいる。未処理の rejection にしない。 */
  private notify(): void {
    try { this.onChange?.(); } catch (e) { console.error('[accounts] 配信に失敗しました', e instanceof Error ? e.message : e); }
  }

  get(id: string): AccountAuthDto | null { return this.cache.get(id) ?? null; }
  loginRunning(id: string): boolean { return this.logins.has(id); }
  /** ペインのログインの状態。子プロセスのログインと、走っていないときは null。 */
  loginOf(id: string): ClaudeLoginState | null {
    const l = this.logins.get(id);
    if (l?.kind !== 'pane') return null;
    return { method: 'code', ...(l.url !== null ? { verificationUrl: l.url } : {}), ...(l.rejected > 0 ? { rejected: l.rejected } : {}) };
  }
  forget(id: string): void { this.cache.delete(id); this.checked.delete(id); }
  /** 通知先をあとから結ぶ（AccountAuth を先に作り、通知の組み立てを後にできるように）。 */
  setOnChange(fn: (() => void) | undefined): void { this.onChange = fn; }

  /**
   * まだ一度も読んでいないアカウントを、待たずに裏で 1 回だけ読む。
   * 読み込みやログインが走っている間は起動しない。読めなかったときも読んだと数え、呼ぶたびに claude を起動しない。
   */
  ensureChecked(account: Account): void {
    if (this.checked.has(account.id) || this.refreshing.has(account.id) || this.logins.has(account.id)) return;
    void this.refresh(account).catch(() => {});
  }

  async refresh(account: Account): Promise<AccountAuthDto | null> {
    const bin = this.o.claudeBin();
    let next: AccountAuthDto | null = null;
    this.refreshing.add(account.id);
    if (bin) {
      try {
        const out = await this.run(bin, ['auth', 'status', '--json'], accountEnv(account), STATUS_TIMEOUT_MS);
        // 形が違えば、Claude Code との互換のずれとして記録する。読み方（parseAuthStatus）はいまのまま。
        for (const d of authStatusDrifts(out.stdout)) this.compat.note(d);
        next = parseAuthStatus(out.stdout, this.now());
      } catch { next = null; }
    }
    this.refreshing.delete(account.id);
    this.checked.add(account.id);
    if (next) this.cache.set(account.id, next); else this.cache.delete(account.id);
    if (next) {
      try { this.o.onAuth?.(account, next); } catch (e) { console.error('[accounts] ログインの状態を共有できませんでした', e instanceof Error ? e.message : e); }
    }
    this.notify();
    return next;
  }

  /**
   * claude auth login を起動する。ブラウザは claude が開く。終わったら状態を読み直す。
   * 起動できなかった理由を返す：claude が無い（no-claude）、もう走っている（running）。
   */
  login(account: Account): 'started' | 'running' | 'no-claude' {
    const bin = this.o.claudeBin();
    if (!bin) return 'no-claude';
    if (this.logins.has(account.id)) return 'running';
    const panes = this.o.panes?.() ?? null;
    if (panes) this.startPane(account, bin, panes, 0, null);
    else this.startExec(account, bin);
    this.notify();
    return 'started';
  }

  private startExec(account: Account, bin: string): void {
    const ctl = new AbortController();
    const login: ExecLogin = { kind: 'exec', ctl };
    this.logins.set(account.id, login);
    void this.run(bin, ['auth', 'login'], accountEnv(account), LOGIN_TIMEOUT_MS, ctl.signal)
      .catch(() => null)
      .then(() => {
        // 中止されたもの（Map から外れた、あるいは別のログインに替わった）は読み直さない。
        if (this.logins.get(account.id) !== login) return;
        this.logins.delete(account.id);
        return this.refresh(account);
      })
      .catch(() => {});
  }

  /**
   * 専用のペインで claude auth login を起動し、画面を定期的に読む。
   * URL が読めたら状態に載せる。ペインが閉じたら（claude が終わったら）状態を読み直す。10 分を過ぎたらペインを閉じて読み直す。
   * rejected と url は、コードが断られてやり直すときに前のログインから引き継ぐ（URL は次が読めるまで前のものを出す）。
   */
  private startPane(account: Account, bin: string, panes: PaneOps, rejected: number, url: string | null): void {
    const name = loginPaneName(account);
    const login: PaneLogin = {
      kind: 'pane', account, panes, name, url, rejected, submitting: false,
      poll: setInterval(() => this.pollPane(login), LOGIN_POLL_MS),
      limit: setTimeout(() => this.endPane(login, { close: true }), LOGIN_TIMEOUT_MS),
    };
    this.logins.set(account.id, login);
    try {
      panes.open({ name, cwd: this.o.home ?? os.homedir(), command: loginPaneCommand(bin, account, this.o.platform) });
    } catch (e) {
      console.error('[accounts] ログインの画面を作れませんでした', e instanceof Error ? e.message : e);
      queueMicrotask(() => this.endPane(login, { close: false }));
    }
  }

  /** ペインが閉じたか。一覧が読めなければ閉じていないとみなす。 */
  private paneGone(l: PaneLogin): boolean {
    let names: string[] | null = null;
    try { names = l.panes.list(); } catch { names = null; }
    return names !== null && !names.includes(l.name);
  }

  private capturePane(l: PaneLogin): string {
    try { return l.panes.capture(l.name); } catch { return ''; }
  }

  private pollPane(l: PaneLogin): void {
    if (this.logins.get(l.account.id) !== l || l.submitting) return;
    if (this.paneGone(l)) { this.endPane(l, { close: false }); return; }
    const d = parseLoginCode(this.capturePane(l));
    if (d && d.url !== l.url) { l.url = d.url; this.notify(); }
  }

  /** ペインの監視をやめて Map から外す。いまのログインでなければ何もせず false。 */
  private dropPane(l: PaneLogin, close: boolean): boolean {
    if (this.logins.get(l.account.id) !== l) return false;
    clearInterval(l.poll);
    clearTimeout(l.limit);
    this.logins.delete(l.account.id);
    if (close) { try { l.panes.close(l.name); } catch { /* もう無い */ } }
    return true;
  }

  /** ログインを終えて状態を読み直す。 */
  private endPane(l: PaneLogin, o: { close: boolean }): void {
    if (!this.dropPane(l, o.close)) return;
    void this.refresh(l.account).catch(() => {});
  }

  /**
   * 利用者が貼ったコードを、ログインのペインに打つ。
   * 打つ前に、画面が同じ URL のコード入力の画面かを確かめる（url を渡せば、それとも突き合わせる）。コードはログに残さない。
   * 誤りの画面が出たら、そのペインは閉じ、新しいログインを始めて rejected を返す（auth login の誤りのあとの画面に頼らない）。
   * 打ったあとペインが閉じたら、状態を読み直し、ログイン済みなら ok、そうでなければ断られたものとして同じくやり直す。
   */
  async submitCode(id: string, rawCode: string, url?: string): Promise<SubmitCodeResult> {
    const l = this.logins.get(id);
    if (l?.kind !== 'pane') return 'not-running';
    const code = stripControl(rawCode).trim();
    if (code === '' || l.url === null || l.submitting || (url !== undefined && url !== l.url)) return 'mismatch';
    l.submitting = true;
    let outcome;
    try {
      outcome = await typeLoginCode({
        capture: () => this.capturePane(l),
        sendText: (t) => l.panes.sendText(l.name, t),
        sendKey: (k) => l.panes.sendKey(l.name, k),
        gone: () => this.paneGone(l),
      }, l.url, code, { waitMs: CODE_WAIT_MS, stepMs: CODE_STEP_MS, sleep: this.sleep });
    } finally { l.submitting = false; }
    if (this.logins.get(id) !== l) return 'not-running';
    if (outcome === 'mismatch' || outcome === 'timeout') return 'mismatch';
    if (outcome === 'accepted') return 'ok';
    if (outcome === 'gone') {
      this.dropPane(l, false);
      const auth = await this.refresh(l.account);
      if (auth?.loggedIn) return 'ok';
    } else {
      this.dropPane(l, true);
    }
    const bin = this.o.claudeBin();
    if (bin && !this.logins.has(id)) this.startPane(l.account, bin, l.panes, l.rejected + 1, l.url);
    this.notify();
    return 'rejected';
  }

  /** 走っているログインを止める。止めたら true。認証は読み直さない（ブラウザで承認していないため）。 */
  cancelLogin(id: string): boolean {
    const l = this.logins.get(id);
    if (!l) return false;
    if (l.kind === 'pane') this.dropPane(l, true);
    else { this.logins.delete(id); l.ctl.abort(); }
    this.notify();
    return true;
  }
}
