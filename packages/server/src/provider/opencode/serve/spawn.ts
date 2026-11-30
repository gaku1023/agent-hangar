import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { needsShell } from '../../../platform/exec.ts';
import { spawnRun, spawnRunAsync, type ProcRun, type ProcRunAsync } from '../../../platform/proc.ts';

/**
 * `opencode serve` を 1 本起動し、認証つきの GET が 200 を返すまで待つ。
 *
 * - 待ち受けは 127.0.0.1 だけにする。
 * - パスワードは起動ごとに 32 バイトの乱数を作り、環境変数 `OPENCODE_SERVER_PASSWORD` で渡す。
 *   argv に載せると `ps` で誰からも読めるので載せない。DB とログにも書かない（持つのはメモリだけ）。
 * - ポートは空きを取って渡し、取ってから渡すまでの間に塞がれて落ちたら取り直す。
 * - 作業フォルダ（spawn の cwd）は会話のフォルダにする。opencode 2.1.4 は場所の無い要求（TUI の一部の要求など）を serve の作業フォルダにとみなし、
 *   そこで初めて見る場所なら設定を読み、MCP をつなぎ、監視を始める。hangar の作業フォルダ（Windows のタスクスケジューラから起動すると system32）を継ぐと、
 *   会話と関わりの無い場所をもう 1 つ起動することになる。
 * - macOS と Linux は、プロセスのまとまりの頭として起動する（detached）。止めるときは、serve が起動した子（LSP など）ごとまとまりに信号を送る。
 * - Windows は detached にせず、windowsHide で起動する。標準入出力を 1 つも継がないので、libuv はこれを `CREATE_NO_WINDOW` にし、
 *   serve は見えないコンソールを持つ。serve の上で動くツール（シェル、git など）はそのコンソールを継ぐので、黒いウィンドウを開かない。
 *   detached（`DETACHED_PROCESS`）にするとコンソールが無くなり、ツールを起動するたびに新しいウィンドウが開く。
 *   止めるときは taskkill でプロセスの木ごと止める（killGroup）。Windows にはまとまりへの信号が無いからである。
 */

export const SERVE_HOST = '127.0.0.1';
/** basic 認証のユーザー名。opencode 2.x の既定である。 */
export const SERVE_USERNAME = 'opencode';
/** 応答の確かめに使う GET。認証が無ければ 401、あれば 200 を返す。 */
export const READY_PATH = '/api/session/active';

/** 起動に失敗した理由。locked は `database is locked`、port-in-use はポートが塞がっていた。 */
export type ServeStartReason = 'locked' | 'port-in-use' | 'exited' | 'timeout' | 'spawn';

export class ServeStartError extends Error {
  constructor(readonly reason: ServeStartReason, message: string) {
    super(message);
    this.name = 'ServeStartError';
  }
}

/** 起動ごとのパスワード。32 バイトの乱数を base64url で文字にする。 */
export function newServePassword(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function authHeader(password: string): string {
  return `Basic ${Buffer.from(`${SERVE_USERNAME}:${password}`).toString('base64')}`;
}

/** 場所を指す header の名前。opencode 2.1.4 は `location[directory]` の問いが無ければこれを読み、それも無ければ serve の作業フォルダにとみなす。 */
const DIRECTORY_HEADER = 'x-opencode-directory';

/**
 * serve への要求に付ける header。basic 認証と、場所があればそれを指す header（URL の符号にする。opencode が解く）。
 * 場所を問いで渡す要求でも付けてよい（問いが先に効く）。
 */
export function serveHeaders(serve: { password: string; directory?: string | null }): Record<string, string> {
  return { authorization: authHeader(serve.password), ...(serve.directory ? { [DIRECTORY_HEADER]: encodeURIComponent(serve.directory) } : {}) };
}

/** 127.0.0.1 の空きポートを 1 つ取る。閉じてから返すので、渡すまでの間に塞がれることはある（spawn の側で取り直す）。 */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, SERVE_HOST, () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

const treeKillRun = spawnRun(10_000);
const treeKillRunAsync = spawnRunAsync(10_000);

/**
 * serve をプロセスの木ごと止める。送れたら真。もう居なければ偽。
 * macOS と Linux はプロセスのまとまりへ信号を送り、まとまりに送れなければ（まとまりの頭でない）プロセスだけに送る。
 * Windows には SIGTERM もまとまりへの信号も無いので、信号に依らず `taskkill /T /F` で木ごと強制で止める。
 * 穏やかに止める段は、信号の前の interrupt（API）が受け持つ。
 * pid が正の整数でなければ何もしない。0 や負の数を process.kill に渡すと、hangar 自身のまとまりに信号が到達するからである。
 */
export function killGroup(pid: number, signal: NodeJS.Signals, platform: NodeJS.Platform = process.platform, run: ProcRun = treeKillRun): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform === 'win32') {
    if (run('taskkill.exe', ['/PID', String(pid), '/T', '/F']).status === 0) return true;
    // 木の一部を止められなくても、頭が居なくなっていれば止まっている。居続けていれば、呼び手が間をおいて重ねて止める。
    return isProcessAlive(pid);
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    // まとまりが無い。下でプロセスだけに送る。
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * killGroup の非同期版。Windows の taskkill を待つ間もイベントループを止めない（同期の taskkill は数百 ms 止める）。
 * 戻り値の意味は killGroup と同じ。macOS と Linux は信号を送るだけで速いので、killGroup にそのまま任せる。
 * 呼び手が await できる経路で使う。プロセスの終了処理のように同期でなければならない経路は killGroup を使う。
 */
export async function killGroupAsync(pid: number, signal: NodeJS.Signals, platform: NodeJS.Platform = process.platform, run: ProcRunAsync = treeKillRunAsync): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform !== 'win32') return killGroup(pid, signal, platform);
  if ((await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'])).status === 0) return true;
  return isProcessAlive(pid);
}

/**
 * 子として持っていないプロセス（画面の中の serve、引き継いだ serve）の終わりを、間をおいて生死を見て検知する。
 * 監視の間はサーバの終わりを引き止めない（unref）。
 */
export function watchExit(pid: number, everyMs = 1000, alive: (pid: number) => boolean = isProcessAlive): Promise<void> {
  return new Promise((resolve) => {
    const tick = (): void => {
      if (!alive(pid)) { resolve(); return; }
      setTimeout(tick, everyMs).unref?.();
    };
    tick();
  });
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export type ServeProcess = {
  pid: number;
  port: number;
  url: string;
  password: string;
  /** serve の作業フォルダ（会話のフォルダ）。渡されなければ null（hangar の作業フォルダを継いだ）。 */
  directory: string | null;
  /** 起動した時刻（エポックのミリ秒）。残った serve の掃除で、pid の使い回しを見分けるのに使う。 */
  startedAt: number;
  /** hangar が直に起動した子。tmux（Windows は psmux）の画面の中で起動した serve と、前の hangar から引き継いだ serve には無い。 */
  child?: ChildProcess;
  /** serve を包んで動かしている画面の名前（pane.ts）。直に起動した serve には無い。 */
  pane?: string;
  /** 合言葉の元（manager.ts の ServeSecrets）。これがある serve は、hangar を再起動た後も合言葉を作り直してつなぎ直せる。 */
  nonce?: string;
  /** プロセスが終わると解決する。 */
  exited: Promise<void>;
};

export type StartServeOptions = {
  bin: string;
  /** 空の環境（env.ts の serveEnv）。パスワードはここで足す。 */
  env: NodeJS.ProcessEnv;
  /** 作業フォルダ（会話のフォルダ）。応答の確かめの GET もここを指す。ServeManager は必ず渡す。 */
  directory?: string;
  /** 合言葉。省くと起動ごとに乱数で作る。 */
  password?: string;
  pickPort?: () => Promise<number>;
  /** ポートが塞がっていたときに取り直す上限（最初の 1 回を含む）。 */
  portAttempts?: number;
  /** 応答を待つ上限。過ぎたら止めて投げる。 */
  readyTimeoutMs?: number;
  pollMs?: number;
};

const LOCKED = /database is locked/i;
const PORT_IN_USE = /EADDRINUSE|address already in use|Is port \d+ in use/i;
/** 失敗の理由を読むために持つ出力の末尾の長さ。 */
const TAIL_BYTES = 8192;

/** serve を起動し、応答するまで待つ。ポートが塞がっていたら取り直す。ほかの失敗は ServeStartError で投げる。 */
export async function startServe(o: StartServeOptions): Promise<ServeProcess> {
  const password = o.password ?? newServePassword();
  const attempts = o.portAttempts ?? 5;
  for (let i = 0; ; i++) {
    const port = await (o.pickPort ?? pickFreePort)();
    try {
      return await launchOnce(o, port, password);
    } catch (e) {
      if (e instanceof ServeStartError && e.reason === 'port-in-use' && i + 1 < attempts) continue;
      throw e;
    }
  }
}

async function launchOnce(o: StartServeOptions, port: number, password: string): Promise<ServeProcess> {
  const url = `http://${SERVE_HOST}:${port}`;
  const startedAt = Date.now();
  // .cmd と .bat は cmd.exe 越しにしか起動できない。npm の包みは findOpencode が指す先の .exe に読み替えるので、ここに来るのはそれ以外の包みである。
  // cmd.exe には引数を引用せずにつないで渡すが、渡すのは決まった語とポートの数だけなので崩れない。場所は空白を含みうるので引用で包む。
  const viaShell = needsShell(o.bin);
  const directory = o.directory ?? null;
  const child = spawn(viaShell ? `"${o.bin}"` : o.bin, ['serve', '--hostname', SERVE_HOST, '--port', String(port)], {
    ...(directory ? { cwd: directory } : {}),
    env: { ...o.env, OPENCODE_SERVER_PASSWORD: password },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
    shell: viaShell,
  });
  // 出力は読み続ける（読まないとパイプが詰まって serve が止まる）。失敗の理由を見るために末尾だけ持つ。
  let tail = '';
  const keep = (b: Buffer): void => { tail = (tail + b.toString('utf8')).slice(-TAIL_BYTES); };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  let gone = false;
  let spawnError: Error | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => { gone = true; resolve(); });
    child.once('error', (e) => {
      spawnError = e;
      // 起動できなかったときは exit が来ないことがある。
      if (child.pid === undefined) { gone = true; resolve(); }
    });
  });
  // パスワードが出力に混じっていても、投げる文には載せない。
  const why = (): string => tail.split(password).join('***').trim().slice(-500);
  const pollMs = o.pollMs ?? 100;
  const deadline = Date.now() + (o.readyTimeoutMs ?? 20_000);
  for (;;) {
    if (gone) {
      if (spawnError) throw new ServeStartError('spawn', `opencode serve could not start: ${(spawnError as Error).message}`);
      const out = why();
      const reason: ServeStartReason = LOCKED.test(out) ? 'locked' : PORT_IN_USE.test(out) ? 'port-in-use' : 'exited';
      throw new ServeStartError(reason, `opencode serve exited before it answered (${reason}): ${out}`);
    }
    if (Date.now() > deadline) {
      if (child.pid !== undefined) killGroup(child.pid, 'SIGKILL');
      await exited;
      throw new ServeStartError('timeout', `opencode serve did not answer within the time limit: ${why()}`);
    }
    try {
      const r = await fetch(url + READY_PATH, { headers: serveHeaders({ password, directory }), signal: AbortSignal.timeout(1000) });
      await r.arrayBuffer().catch(() => undefined);
      if (r.status === 200 && child.pid !== undefined && !gone) return { pid: child.pid, port, url, password, directory, startedAt, child, exited };
    } catch {
      // まだ待ち受けていない。
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, pollMs))]);
  }
}
