import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';

export type TmuxResult = { code: number; stdout: string; stderr: string; failed: boolean };

/** tmux を起動する口。試験では差し替える。 */
export type TmuxExec = (file: string, args: string[]) => { status: number | null; stdout: string; stderr: string; error?: Error };

const realExec = (env: NodeJS.ProcessEnv | undefined): TmuxExec => (file, args) => {
  const r = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, env: env ? { ...process.env, ...env } : process.env });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
};

/** 待たずに tmux を起動する口。周期の処理が使う。試験では差し替える。 */
export type TmuxExecAsync = (file: string, args: string[]) => Promise<ReturnType<TmuxExec>>;

/** 待たずに起動した tmux が返らないときの締め切り。返らないままだと見回りが止まる。 */
const ASYNC_TIMEOUT_MS = 30_000;

const realExecAsync = (env: NodeJS.ProcessEnv | undefined): TmuxExecAsync => (file, args) => new Promise((resolve) => {
  execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: ASYNC_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env }, (e, stdout, stderr) => {
    // 数値の code は tmux の終了コードで、それ以外（ENOENT、締め切り、大きすぎる出力）は起動できなかった、または読めなかったである。
    if (!e) resolve({ status: 0, stdout, stderr });
    else if (typeof e.code === 'number' && !e.killed) resolve({ status: e.code, stdout, stderr });
    else resolve({ status: null, stdout, stderr, error: e });
  });
});

/**
 * Windows（psmux）で、hangar が起動する psmux に足す環境変数。
 * psmux はセッションのサーバを起動すると、次の new-session を速めるための控えのサーバ（`__warm__`）と予備のシェルを、
 * そのセッションの cwd のまま起動する。控えは最後のセッションを止めた後も残り、そのフォルダを掴み続ける（消せなくなる）。
 * hangar の new-session は -c、-x、-y、-e とコマンドを渡すので、psmux が控えを引き取る条件に当たらず、控えは一度も使われない。
 * 予備のシェルも、コマンドを渡すウィンドウには使われない。
 * PSMUX_NO_WARM=1 は、控えのサーバと予備のシェルの両方を止める（psmux の help には出ないが、原典の types.rs と main.rs が読む）。
 * サーバは起動した psmux の環境を継ぐので、new-session を起動するときに渡せば、そのサーバが控えを起動しなくなる。
 */
const PSMUX_ENV: Readonly<Record<string, string>> = { PSMUX_NO_WARM: '1' };

/** tmux を起動するときに足す環境。Windows は psmux なので PSMUX_ENV を足し、macOS と Linux の tmux には何も足さない。 */
function muxEnv(platform: NodeJS.Platform, env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  return platform === 'win32' ? { ...PSMUX_ENV, ...env } : env;
}

/** 外の端末が拡張キーを送れることを tmux に知らせる terminal-features の項目。 */
const EXTKEYS_FEATURE = 'xterm*:extkeys';

/** 外の端末が OSC 8 のハイパーリンクを描けることを tmux に知らせる terminal-features の項目。hangar の画面の端末（xterm.js）は描ける。 */
const HYPERLINKS_FEATURE = 'xterm*:hyperlinks';

/** マウスで選んだ範囲を渡すコマンド。tmux は copy-command をシェルで走らせるので、ロケールを前に置ける。 */
const COPY_COMMAND = 'LC_CTYPE=UTF-8 pbcopy';

/** hangar の run のセッション名（hangar-<id>）に当たる書式。シェルタブ（hangar-<id>-t<n>）は外れる。 */
const RUN_SESSION_FORMAT = '#{m/r:^hangar-[0-9a-f]+$,#{session_name}}';

/**
 * tmux サーバが無いときの list-sessions の言い分。これは「動いていない」であって失敗ではない。
 * ソケットのファイルはあるがサーバが居ないときは「no server running」と言う。
 * OS を再起動した後はソケットのディレクトリ（/tmp/tmux-<uid>/）ごと消えているので、「error connecting to <パス> (No such file or directory)」と言う（2026-10-12 実測、tmux 3.6a）。
 * つなぎ先が応えない（Connection refused）のも、サーバが居ないことである。権限など、ほかの理由のつなぎ損ないは観測できないとして扱う。
 * psmux は、サーバが無いときに何も出さず exit 0 で終わるので、ここには当たらない。
 */
const NO_SERVER = /no server running|error connecting to .*\((?:No such file or directory|Connection refused)\)/i;

function sessionNames(r: TmuxResult): string[] | null {
  if (r.failed) return null;
  if (r.code !== 0) return NO_SERVER.test(r.stderr) ? [] : null;
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

function isDirectory(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * tmux を絶対パスで呼ぶ薄い層。socketName（-L）か socketPath（-S）を付けると、そのサーバだけを対象にする。
 * hangar は socketName に `hangar` を付けた専用のサーバを使う（servers.ts）。試験は一時の socketPath を使う。
 */
export class Tmux {
  readonly tmuxPath: string;
  private readonly socketName: string | undefined;
  private readonly socketPath: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly exec: TmuxExec;
  private readonly execAsync: TmuxExecAsync;
  /** tmux を起動するときに足す環境（試験のディレクトリ、Windows の PSMUX_NO_WARM）。コントロールモードの子（control.ts）にも渡す。 */
  readonly env: NodeJS.ProcessEnv | undefined;
  /** この裏が capture-pane の -J を断ったか（captureUnwrapped）。 */
  private joinRefused = false;

  /**
   * env は tmux を起動するときの環境に足す変数である。
   * psmux は PSMUX_DATA_DIR でディレクトリごと分けられるので、試験が利用者のセッションに触れないために使う。
   * Windows では、これに PSMUX_NO_WARM=1 を足す（PSMUX_ENV）。
   */
  constructor(opts: { tmuxPath: string; socketName?: string; socketPath?: string; platform?: NodeJS.Platform; exec?: TmuxExec; execAsync?: TmuxExecAsync; env?: NodeJS.ProcessEnv }) {
    this.tmuxPath = opts.tmuxPath;
    this.socketName = opts.socketName;
    this.socketPath = opts.socketPath;
    this.platform = opts.platform ?? process.platform;
    this.env = muxEnv(this.platform, opts.env);
    this.exec = opts.exec ?? realExec(this.env);
    // exec だけ差し替えた試験では、待たない口も同じ偽物を通す。
    const exec = opts.exec;
    this.execAsync = opts.execAsync ?? (exec ? async (f, a) => exec(f, a) : realExecAsync(this.env));
  }

  args(...a: string[]): string[] {
    if (this.socketPath) return ['-S', this.socketPath, ...a];
    return this.socketName ? ['-L', this.socketName, ...a] : a;
  }

  /**
   * 同期で tmux を呼ぶ。終了コードが 0 でなくても投げず、呼び手が判断する。
   * tmux を起動できなかったとき（パスが消えた、実行できない）は failed が真になる。
   * spawnSync はこの場合も status を null にするだけなので、終了コードでは区別できない。
   */
  run(...a: string[]): TmuxResult {
    const r = this.exec(this.tmuxPath, this.args(...a));
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr, failed: r.error != null };
  }

  /** run と同じ結果を、イベントループを止めずに返す。周期の処理が使う。 */
  async runAsync(...a: string[]): Promise<TmuxResult> {
    const r = await this.execAsync(this.tmuxPath, this.args(...a));
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr, failed: r.error != null };
  }

  /**
   * 切り離した状態でセッションを作る。command は `--` の後ろにそのまま並べる。
   * tmux は `-c` のディレクトリが無くても黙ってホームに落ちて成功するため、先に自分で確かめて投げる。
   */
  /**
   * env は新しいセッションの環境に足す変数である。
   * tmux の新しいセッションは、起動したプロセスではなくサーバの環境を継ぐので、シェルの変数を渡すにはここで -e を付ける。
   */
  newSession(opts: { name: string; cwd: string; command: string[]; width?: number; height?: number; env?: Record<string, string> }): void {
    if (!isDirectory(opts.cwd)) throw new Error(`tmux new-session failed: cwd not found: ${opts.cwd}`);
    const r = this.run(
      'new-session',
      '-d',
      '-s',
      opts.name,
      '-c',
      opts.cwd,
      '-x',
      String(opts.width ?? 120),
      '-y',
      String(opts.height ?? 40),
      ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      '--',
      ...opts.command,
    );
    if (r.code !== 0) throw new Error(`tmux new-session failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
  }

  hasSession(name: string): boolean {
    return this.run('has-session', '-t', `=${name}`).code === 0;
  }

  /**
   * セッション名の一覧。観測できなかったときは null を返す。
   * tmux のバイナリが一瞬でも消えれば呼び出しは失敗するので、これを空の一覧と同じに扱うと、
   * 動いている run を全部「終了した」と見なして閉じてしまう。
   * サーバがまだ起きていないだけのときは、本当に 1 つも無いので空配列を返す。
   */
  listSessions(): string[] | null {
    return sessionNames(this.run('list-sessions', '-F', '#{session_name}'));
  }

  /** listSessions の、イベントループを止めない版。 */
  async listSessionsAsync(): Promise<string[] | null> {
    return sessionNames(await this.runAsync('list-sessions', '-F', '#{session_name}'));
  }

  killSession(name: string): void {
    this.run('kill-session', '-t', `=${name}`);
  }

  setOption(name: string, key: string, value: string): void {
    this.run('set-option', '-t', `=${name}:`, key, value);
  }

  /**
   * 中のアプリが OSC 52 でコピーしたものを、attach している端末（UI の xterm）へ通す。
   * 既定の external では tmux のコピーモードのコピーだけが外へ出て、アプリの OSC 52 は捨てられる。
   * set-clipboard はサーバ全体の設定なので、hangar の専用のサーバにだけ呼ぶ（呼び手が選ぶ。servers.ts）。
   * 利用者が off にしているときは覆さない。
   * サーバが動いていなければ show-options が失敗するので、何もしない。set-option だけではサーバを起動しない。
   */
  enableClipboard(): void {
    const cur = this.run('show-options', '-s', '-v', 'set-clipboard');
    if (cur.code !== 0) return;
    const v = cur.stdout.trim();
    if (v === 'on' || v === 'off') return;
    this.run('set-option', '-s', 'set-clipboard', 'on');
  }

  /**
   * 外の端末（iTerm2 など）からつなぐための設定を入れる。どれもサーバ全体の設定なので、利用者の値は覆さない。
   * copy-command：iTerm2 は既定で OSC 52 の書き込みを許さないので、マウスで選んだ範囲を pbcopy で直接クリップボードへ渡す。
   * pbcopy はロケールで文字コードを決める。tmux サーバの環境には LANG が無いことが多く、そのままでは日本語を写すとクリップボードが空になる。
   * extended-keys と terminal-features：外の端末から Shift+Enter を区別して受ける。
   * terminal-features の hyperlinks：中の Claude Code が出す OSC 8 のリンクを外の端末へ通す。
   * focus-events：中の Claude Code に、端末が前に来たか後ろへ回ったかを渡す。off のままだと Claude Code は画面の下に「tmux focus-events off」の注意を出す。
   * S-Enter：tmux は CSI u の Shift+Enter を素の CR に潰すので、hangar の run でだけ、Claude Code が改行と読む ESC CR に変える。
   * シェルタブ（hangar-<id>-t<n>）と利用者自身のセッションには Shift+Enter のまま送る。
   * サーバが動いていなければ何もしない。set-option だけではサーバを起動しない。
   */
  ensureTerminalOptions(): void {
    // ここから下は、macOS の外の端末（iTerm2 など）から tmux へつなぐための調整である。
    // Windows の psmux には入れない。pbcopy は無く、Shift+Enter は Windows Terminal からそのまま通る。
    if (this.platform === 'win32') return;
    const show = (key: string) => this.run('show-options', '-s', '-v', key);
    const copy = show('copy-command');
    if (copy.code !== 0) return;
    const cur = copy.stdout.trim();
    // 素の pbcopy は前の版が入れた値なので、hangar のものとして置き換える。
    if ((cur === '' || cur === 'pbcopy') && this.platform === 'darwin') this.run('set-option', '-s', 'copy-command', COPY_COMMAND);
    // focus-events の既定は off なので、extended-keys と同じく off のときだけ入れる。利用者が on にしていればそのままである。
    if (show('focus-events').stdout.trim() === 'off') this.run('set-option', '-s', 'focus-events', 'on');
    // extended-keys-format は tmux 3.5 から在る。3.4 までは invalid option で断られるので、在るときだけ入れる。
    const modern = show('extended-keys-format').code === 0;
    if (show('extended-keys').stdout.trim() === 'off') {
      this.run('set-option', '-s', 'extended-keys', 'on');
      if (modern) this.run('set-option', '-s', 'extended-keys-format', 'csi-u');
    }
    const features = show('terminal-features').stdout;
    if (!features.includes(EXTKEYS_FEATURE)) this.run('set-option', '-as', 'terminal-features', EXTKEYS_FEATURE);
    // 外の端末が OSC 8 を描けると知らせないと、tmux は中のプログラムのハイパーリンクを捨てる（tmux 3.4 から）。
    // 利用者がどこかの項目に入れていれば足さない。
    if (!features.includes('hyperlinks')) this.run('set-option', '-as', 'terminal-features', HYPERLINKS_FEATURE);
    const bound = this.run('list-keys', '-T', 'root', 'S-Enter');
    if (bound.code === 0 && bound.stdout.trim() !== '' && !bound.stdout.includes(RUN_SESSION_FORMAT)) return;
    // 3.4 までの send-keys S-Enter は、中のプログラムが拡張キーを求めていないと「S-Enter」という文字をそのまま打ち込む
    // （3.3a と 3.4 で実測。3.5 からは CR になる）。そこでは Enter を送る。
    // 拡張キーを求めたプログラムにも Shift 抜きで到着するが、文字が入るよりよい。
    const passThrough = modern ? 'send-keys S-Enter' : 'send-keys Enter';
    this.run('bind-key', '-n', 'S-Enter', 'if-shell', '-F', RUN_SESSION_FORMAT, 'send-keys Escape Enter', passThrough);
  }

  sendKeys(name: string, ...keys: string[]): void {
    this.run('send-keys', '-t', `=${name}:`, ...keys);
  }

  /**
   * text を 1 回の貼り付け（bracketed paste）としてペインに送信する。複数行でも 1 つの入力になり、途中の改行で確定されない。
   * send-keys は 1 行ごとに Enter を送るのと変わらないので、複数行にはこちらを使う。
   * 中のプログラムが貼り付けのモードを求めていれば括弧（ESC[200~ と ESC[201~）で囲んで到着し、求めていなければ素の文字として到着する。
   * バッファは貼ったら消す（-d）。貼れなかったときも、残らないように消す。
   * 貼れなかったら投げる。
   * psmux はセッションごとに別のサーバを立て、宛先の無い set-buffer は最後に作ったセッションのサーバに入る。
   * それより前のセッションへ貼ると「no buffer」で断られるので、psmux ではバッファの出し入れも宛先のセッションに向ける（-t）。
   * tmux の set-buffer の -t はクライアントの指定なので付けない（サーバは 1 つでバッファも共通）。
   */
  pasteText(name: string, text: string): void {
    const buf = `hangar-paste-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const at = this.platform === 'win32' ? ['-t', `=${name}:`] : [];
    const set = this.run('set-buffer', ...at, '-b', buf, '--', text);
    if (set.code !== 0 || set.failed) throw new Error(`tmux set-buffer failed: ${set.stderr.trim() || set.stdout.trim() || `exit ${set.code}`}`);
    const paste = this.run('paste-buffer', '-p', '-d', '-b', buf, '-t', `=${name}:`);
    if (paste.code !== 0 || paste.failed) {
      this.run('delete-buffer', ...at, '-b', buf);
      throw new Error(`tmux paste-buffer failed: ${paste.stderr.trim() || paste.stdout.trim() || `exit ${paste.code}`}`);
    }
  }

  /** ペインにいま見えている文字だけを返す。色や属性は落とす。 */
  capturePane(name: string): string {
    return this.run('capture-pane', '-p', '-t', `=${name}:`).stdout.replace(/\r\n/g, '\n');
  }

  /**
   * ペインにいま見えている文字を、色と属性（SGR）つきで返す（-e）。読めなかったら null。
   * Claude Code の入力欄の薄字の提案と、打った字を見分けるのに使う（peer/chat/inputBox.ts）。
   */
  async captureStyled(name: string): Promise<string | null> {
    const r = await this.runAsync('capture-pane', '-p', '-e', '-t', `=${name}:`);
    return r.code === 0 ? r.stdout.replace(/\r\n/g, '\n') : null;
  }

  /**
   * 端末の幅で折り返した行をつないだ画面（-J）。width は null を返す。
   * Windows（psmux）では -J を付けず、まだ折り返したままの画面とペインの幅を返す（つなぐのは呼び手）。
   * psmux 3.3.8 は -J を受けて 0 で終わるが、行の末尾の空白を落とすだけで折り返しをつながない。
   * 0 で終わるので、断られたかどうかでは見分けられない。
   * ほかの裏で -J を断られたら、付けずに読み直して同じ形で返す。
   * 断られたことはこの Tmux に覚え、次からは -J を試さない。画面そのものが読めなかった（名前が無いなど）ときは覚えない。
   * 幅を読めなければ width は null である。
   */
  async captureUnwrapped(name: string): Promise<{ text: string; width: number | null }> {
    const norm = (t: string): string => t.replace(/\r\n/g, '\n');
    if (this.platform !== 'win32' && !this.joinRefused) {
      const r = await this.runAsync('capture-pane', '-p', '-J', '-t', `=${name}:`);
      if (r.code === 0) return { text: norm(r.stdout), width: null };
    }
    const plain = await this.runAsync('capture-pane', '-p', '-t', `=${name}:`);
    if (plain.code !== 0) return { text: '', width: null };
    this.joinRefused = true;
    return { text: norm(plain.stdout), width: await this.paneWidth(name) };
  }

  /** ペインの幅（桁）。読めなければ null。 */
  async paneWidth(name: string): Promise<number | null> {
    const r = await this.runAsync('display-message', '-p', '-t', `=${name}:`, '#{pane_width}');
    const n = r.code === 0 ? Number(r.stdout.trim()) : NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  /**
   * node-pty に渡す引数。target は他のメソッドと同じく完全一致にする。
   * 素の名前だと tmux が前方一致に落ちるので、終了した run の `hangar-abc12` が
   * そのシェルタブ `hangar-abc12-t1` に当たり、利用者が Claude のつもりで自分のシェルに打鍵してしまう。
   */
  attachArgs(name: string): string[] {
    return this.args('attach', '-t', `=${name}`);
  }

  /** コントロールモードで attach する引数（tmux/control.ts）。target は attachArgs と同じく完全一致にする。 */
  controlAttachArgs(name: string): string[] {
    return this.args('-C', 'attach', '-t', `=${name}`);
  }

  /**
   * コントロールモードでつないでよいか。Windows では擬似端末の attach のままにする。
   * psmux 3.4.0 の -C は描画と打鍵は通るが、離れている間の出力を後でまとめて流し直すので、コピーの後に履歴が重なる（issue #534）。
   */
  get supportsControl(): boolean {
    return this.platform !== 'win32';
  }

  /**
   * サーバごと落とす。試験の後始末にだけ使う。
   * Windows の psmux では呼ばない。psmux の kill-server は名前空間を越えて全部のセッションを落とすからである。
   */
  killServer(): void {
    if (this.platform === 'win32') throw new Error('kill-server は Windows では呼ばない。kill-session で名指しして止める');
    this.run('kill-server');
  }
}
