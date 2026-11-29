import { execFile } from 'node:child_process';
import type { AccountAuthDto } from '@agent-hangar/shared';
import { authStatusDrifts } from '../compat/cli.ts';
import { NO_COMPAT, type CompatSink } from '../compat/types.ts';
import { PRIMARY_ACCOUNT_ID, type Account } from '../../../config/accounts.ts';
import { needsShell } from '../../../platform/exec.ts';

export type RunClaude = (bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal) => Promise<{ code: number | null; stdout: string }>;

const STATUS_TIMEOUT_MS = 10_000;
/** ブラウザでの承認を待つ上限。過ぎたら claude を終わらせ、未ログインのままにする。 */
const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** ディレクトリのログインより優先される認証の変数。渡すと、選んだアカウントではないもので動く。 */
const AUTH_OVERRIDES = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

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
 * ログインも claude 自身の流れ（ブラウザでの承認）に任せ、hangar は子プロセスを起動して終わるのを待つだけである。
 */
export class AccountAuth {
  private readonly cache = new Map<string, AccountAuthDto>();
  /** 走っているログイン。中止の口（AbortController）を持つ。 */
  private readonly logins = new Map<string, AbortController>();
  /** 一度でも読み終えたアカウント。読めなかった（claude が無い、失敗）ものも数える。 */
  private readonly checked = new Set<string>();
  private readonly refreshing = new Set<string>();
  private onChange: (() => void) | undefined;
  private readonly run: RunClaude;
  private readonly now: () => number;
  private readonly compat: CompatSink;

  constructor(private readonly o: { claudeBin: () => string | null; run?: RunClaude; now?: () => number; onChange?: () => void; compat?: CompatSink }) {
    this.onChange = o.onChange;
    this.run = o.run ?? realRun;
    this.now = o.now ?? (() => Date.now());
    this.compat = o.compat ?? NO_COMPAT;
  }

  /** 通知先が投げても、状態の更新は済んでいる。未処理の rejection にしない。 */
  private notify(): void {
    try { this.onChange?.(); } catch (e) { console.error('[accounts] 配信に失敗しました', e instanceof Error ? e.message : e); }
  }

  get(id: string): AccountAuthDto | null { return this.cache.get(id) ?? null; }
  loginRunning(id: string): boolean { return this.logins.has(id); }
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
    const ctl = new AbortController();
    this.logins.set(account.id, ctl);
    this.notify();
    void this.run(bin, ['auth', 'login'], accountEnv(account), LOGIN_TIMEOUT_MS, ctl.signal)
      .catch(() => null)
      .then(() => {
        // 中止されたもの（Map から外れた、あるいは別のログインに替わった）は読み直さない。
        if (this.logins.get(account.id) !== ctl) return;
        this.logins.delete(account.id);
        return this.refresh(account);
      })
      .catch(() => {});
    return 'started';
  }

  /** 走っているログインを止める。止めたら true。認証は読み直さない（ブラウザで承認していないため）。 */
  cancelLogin(id: string): boolean {
    const ctl = this.logins.get(id);
    if (!ctl) return false;
    this.logins.delete(id);
    ctl.abort();
    this.notify();
    return true;
  }
}
