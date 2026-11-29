// 外部ターミナル（macOS は Terminal.app と iTerm2、Windows は Windows Terminal と既定のターミナル）とエディタへの受け渡し。
// macOS は AppleEvent を避けられる経路（.command ファイル）を既定にして、自動化の許可を要らなくする。
import { execFile as execFileCb, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { editorNameOf, type EditorId, type EditorSetting, type EditorVia, type KnownEditorId, type TerminalApp } from '@agent-hangar/shared';
import { customHead, defaultEditorHost, planEditorLaunch, type EditorHost, type EditorTarget } from './editors.ts';
import { needsShell } from '../platform/exec.ts';
import { MessageError, msg } from '../i18n/message.ts';

/**
 * verbatim は Windows で引数を引用せずそのまま渡す指定で、cmd.exe へ自前で組んだ 1 行を渡すときに使う。
 * untilExit は、子が終わったら返す指定である。子が起動して残すもの（start が開いたウィンドウなど）が出力の管を握っていても待たない。
 */
export type ExecOpts = { timeoutMs?: number; shell?: boolean; verbatim?: boolean; untilExit?: boolean };
/**
 * spawnError は、子を起動できなかったとき（無い、OS の方針に止められたなど）の理由（ENOENT、EACCES、UNKNOWN など）である。
 * 起きた子が 0 以外で終わっただけのときは付かない。
 */
export type ExecResult = { code: number; stdout: string; stderr: string; spawnError?: string };
export type Exec = (cmd: string, args: string[], opts?: ExecOpts) => Promise<ExecResult>;

/** 子を起動できなかった誤りなら、その理由を返す。Node は起動できなかった誤りに syscall（spawn …）と文字の code を付ける。 */
function spawnErrorOf(err: unknown): string | undefined {
  const e = err as { code?: unknown; syscall?: unknown } | null;
  if (!e || typeof e.code !== 'string' || typeof e.syscall !== 'string' || !e.syscall.startsWith('spawn')) return undefined;
  return e.code;
}

const EXEC_TIMEOUT_MS = 30_000;

/** child_process.execFile の Promise 版。失敗でも投げず code を返す。 */
export const execFile: Exec = (cmd, args, opts) => {
  if (opts?.untilExit) return execUntilExit(cmd, args, opts);
  return new Promise((resolve) => {
    execFileCb(cmd, args, { timeout: opts?.timeoutMs ?? EXEC_TIMEOUT_MS, encoding: 'utf8', shell: opts?.shell ?? false, windowsHide: true, windowsVerbatimArguments: opts?.verbatim ?? false }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      const spawnError = spawnErrorOf(err);
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ...(spawnError ? { spawnError } : {}) });
    });
  });
};

/** 子が終わってから、まだ管に残っている出力を読み切るのに待つ長さ。孫が管を握っていれば、ここで打ち切る。 */
const EXIT_DRAIN_MS = 100;

/**
 * 子が終わったら返す execFile。
 * execFile は、子の出力の管がどれも閉じるまで返らない。
 * Windows の cmd.exe の start は、開いたウィンドウの中のもの（psmux の attach、PowerShell）に子の管を受け継がせるので、
 * ウィンドウを閉じるか 30 秒のタイムアウトまで返らなかった。その間は HTTP の応答も返らず、落ちた知らせも出なかった。
 * ここでは子の終わり（exit）を見て返す。出力は、そこまでに読めた分と、短い間（EXIT_DRAIN_MS）に読めた分である。
 * 管を握る孫がいなければ close が先に来るので、出力は execFile と同じに読み切る。
 * 返したら管を閉じ、サーバの側に読み口を残さない。
 */
function execUntilExit(cmd: string, args: string[], opts: ExecOpts): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(cmd, args, { shell: opts.shell ?? false, windowsHide: true, windowsVerbatimArguments: opts.verbatim ?? false, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (code: number, spawnError?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drain);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code, stdout, stderr, ...(spawnError ? { spawnError } : {}) });
    };
    const timer = setTimeout(() => { child.kill(); finish(1); }, opts.timeoutMs ?? EXEC_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    child.on('error', (e) => finish(1, spawnErrorOf(e)));
    child.on('exit', (code) => { drain = setTimeout(() => finish(code ?? 1), EXIT_DRAIN_MS); });
    child.on('close', (code) => finish(code ?? 1));
  });
}

/** シェルの単一引用符で包む。 */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function cmdDir(home: string): string {
  const d = path.join(home, 'cmd');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** 末尾の exit は、detach した後にウィンドウが「[Process completed]」で残らないようにするため。 */
function writeCommand(file: string, line: string): string {
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${line}\nexit\n`, { mode: 0o755 });
  return file;
}

const hash8 = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 8);

/** ファイル名に使える形だけ通し、そうでなければハッシュにする。cmd/ の外に書かせない。 */
const fileSafe = (name: string) => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) ? name : hash8(name));

/**
 * tmux attach のコマンド行。
 * target は `=` を付けた完全一致にする。素の名前だと tmux が前方一致に落ちて、
 * 終了した run の `hangar-abc12` がそのシェルタブ `hangar-abc12-t1` に繋がってしまう。
 * socketArgs はつなぐサーバの指定で、hangar の専用のサーバなら `-L hangar` である（tmux/servers.ts）。
 * 前の版が既定のサーバに作ったセッションには、空で渡す。
 */
const attachLine = (tmuxPath: string, tmuxName: string, socketArgs: readonly string[]) => [tmuxPath, ...socketArgs].map(sq).join(' ') + ` attach -t ${sq(`=${tmuxName}`)}`;

/** tmux attach を書いた .command。AppleEvent を使わないので macOS の自動化の許可が要らない。 */
export function writeAttachCommand(home: string, tmuxPath: string, tmuxName: string, socketArgs: readonly string[] = []): string {
  return writeCommand(path.join(cmdDir(home), `attach-${fileSafe(tmuxName)}.command`), attachLine(tmuxPath, tmuxName, socketArgs));
}

/**
 * ディレクトリに cd するコマンド行。.command の中身にする。
 * iTerm2 の command は語に割って起動するだけでシェルを通さないので、この行は iTerm2 へ直には渡さず、.command を実行させる。
 * $SHELL が無い環境（launchd から起きた GUI など）では /bin/zsh に落とし、
 * パスに空白があっても割れないように引用符で包む。
 */
const cdLine = (dir: string) => `cd ${sq(dir)} && exec "\${SHELL:-/bin/zsh}" -l`;

/** ディレクトリに cd する .command。ファイル名はパスのハッシュにして、どんな文字でも安全に置ける。 */
export function writeCdCommand(home: string, dir: string): string {
  return writeCommand(path.join(cmdDir(home), `open-${hash8(dir)}.command`), cdLine(dir));
}

/** -g はウィンドウを前面に出さない指定で、利用者の作業を奪わないために要る。 */
async function openWithTerminalApp(file: string, exec: Exec): Promise<void> {
  const r = await exec('open', ['-g', '-a', 'Terminal', file]);
  if (r.code !== 0) throw new MessageError(msg('external.terminal.openFailed', { reason: r.stderr.trim() || `exit ${r.code}` }));
}

/**
 * iTerm2 は AppleScript でしか新規ウィンドウを開けない。初回は macOS の自動化の許可ダイアログが出る。
 * command は iTerm2 が語に割って起動する（シェルを通さない）ので、&& や cd のようなシェルの構文は渡せない。
 * 渡すとウィンドウが作れず、osascript は終了コード 0 のまま「missing value」を返す。成功は「window id N」。
 */
async function openWithIterm(command: string, exec: Exec): Promise<boolean> {
  const script = [
    'with timeout of 10 seconds',
    '  tell application "iTerm"',
    '    activate',
    `    create window with default profile command ${JSON.stringify(command)}`,
    '  end tell',
    'end timeout',
  ].join('\n');
  const r = await exec('osascript', ['-e', script], { timeoutMs: 12_000 });
  return r.code === 0 && !r.stdout.includes('missing value');
}

async function openCommand(o: { app: TerminalApp; command: string; file: () => string; exec: Exec }): Promise<{ app: TerminalApp; fellBack: boolean }> {
  if (o.app === 'iterm' && (await openWithIterm(o.command, o.exec))) return { app: 'iterm', fellBack: false };
  await openWithTerminalApp(o.file(), o.exec);
  return { app: 'terminal', fellBack: o.app === 'iterm' };
}

/**
 * Windows で何を開くか。
 * Windows Terminal には wt.exe へ渡す引数の並びを、既定のターミナルには start へ渡す 1 行（cmd.exe の引用済み）を持たせる。
 */
type WindowsTarget = { wt: string[]; start: string; title: string };

/** 題名の上限。タブやウィンドウの題名に長い文をそのまま入れない。 */
const TITLE_MAX = 80;

/**
 * Windows のタブやウィンドウの題名に使える形にする。
 * 題名は利用者の付けた名前が元なので、" や改行を含みうる。" は引用を破り、制御文字は題名を壊す。断らずに潰す。
 * wt は - で始まる値をオプションと読むことがあるので、先頭に空白を 1 つ置く。
 */
function windowsTitle(raw: string, fallback: string): string {
  const t = [...raw.replace(/"/g, "'").replace(/\s+/gu, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').trim()].slice(0, TITLE_MAX).join('').trim();
  const title = t || fallback;
  return title.startsWith('-') ? ` ${title}` : title;
}

/** " と改行は、どちらの経路でも引用を破る。" は Windows のファイル名にも使えない。開けるふりをして別のものを起動しないよう、断る。 */
function assertWindowsSafe(...values: string[]): void {
  for (const v of values) if (/["\r\n]/.test(v)) throw new MessageError(msg('external.terminal.badTarget', { target: v }));
}

/**
 * wt.exe の引数の 1 つ。wt は ; を「次のコマンド」の区切りに読むので、\; にして文字のまま通す。
 * 空白や日本語の引用は、Node が Windows の規則で付ける。
 */
const wtArg = (s: string) => s.replace(/;/g, '\\;');

/**
 * cmd.exe に読ませる 1 つの語を二重引用符で包む。
 * 引用符の中でも cmd.exe は %name% を環境変数に置き換えるので、% だけは引用の外へ出して ^ で文字にする。
 * 受け取る側の C の規則では "a"%"b" は a%b の 1 語になる。" を含む値は assertWindowsSafe が先に断る。
 */
export const cmdQuote = (s: string) => `"${s.replace(/%/g, '"^%"')}"`;

/** cmd.exe /s /c へ渡す 1 行。/s で外側の引用符だけを剥がさせ、/d で AutoRun を、/v:off で ! の置き換えを切る。 */
const cmdArgs = (line: string) => ['/d', '/v:off', '/s', '/c', `"${line}"`];

/**
 * Windows Terminal の新しいタブで開く。-w 0 は直近のウィンドウのタブにする指定で、ウィンドウが無ければ新しいウィンドウになる。
 * 題名を付けないと、タブの題名は起動した実行ファイルのフルパスになる。
 * --suppressApplicationTitle は、中のアプリが題名を書き替えるのを止める指定で、付けた題名を保つ。
 */
async function openWithWindowsTerminal(args: string[], title: string, exec: Exec): Promise<boolean> {
  // wt.exe が起動したウィンドウも管を受け継ぎうるので、wt.exe の終わりで返す（execUntilExit）。
  const r = await exec('wt.exe', ['-w', '0', 'new-tab', '--title', wtArg(title), '--suppressApplicationTitle', ...args], { untilExit: true });
  return r.code === 0;
}

/**
 * 既定のターミナル（Windows の設定の「既定のターミナル アプリ」）の新しいウィンドウで開く。
 * start の最初の引用はウィンドウの題名と読まれるので、そこに題名を置く（空にするとウィンドウの題名が実行ファイルのパスになる）。
 * 引数は Node に引用させない。Node は " を \" で逃がすが、cmd.exe はそれを知らない。
 */
async function openWithWindowsDefault(line: string, title: string, exec: Exec): Promise<void> {
  // start が開いたウィンドウは cmd.exe の管を受け継いで握り続けるので、cmd.exe の終わりで返す（execUntilExit）。
  const r = await exec('cmd.exe', cmdArgs(`start ${cmdQuote(title)} ${line}`), { verbatim: true, untilExit: true });
  if (r.code !== 0) throw new MessageError(msg('external.terminal.windowsOpenFailed', { reason: r.stderr.trim() || `exit ${r.code}` }));
}

async function openWindows(o: { app: TerminalApp; target: WindowsTarget; exec: Exec }): Promise<{ app: TerminalApp; fellBack: boolean }> {
  if (o.app === 'windowsTerminal' && (await openWithWindowsTerminal(o.target.wt, o.target.title, o.exec))) return { app: 'windowsTerminal', fellBack: false };
  await openWithWindowsDefault(o.target.start, o.target.title, o.exec);
  return { app: 'windowsDefault', fellBack: o.app === 'windowsTerminal' };
}

const isWindowsApp = (app: TerminalApp) => app === 'windowsTerminal' || app === 'windowsDefault';

/** Windows の tmux（psmux）の attach。target は macOS と同じく = を付けた完全一致にする。socketArgs も macOS と同じ。 */
function windowsAttach(tmuxPath: string, tmuxName: string, socketArgs: readonly string[], title: string | undefined): WindowsTarget {
  assertWindowsSafe(tmuxPath, tmuxName, ...socketArgs);
  const target = `=${tmuxName}`;
  const head = [tmuxPath, ...socketArgs];
  return { wt: ['--', ...head.map(wtArg), 'attach', '-t', wtArg(target)], start: `${head.map(cmdQuote).join(' ')} attach -t ${cmdQuote(target)}`, title: windowsTitle(title ?? '', tmuxName) };
}

/**
 * Windows でフォルダを開く。Windows Terminal は既定のプロファイルをそのフォルダで、既定のターミナルは PowerShell を開く。
 * 末尾の \ は取る（ドライブの直下は残す）。"…\" の \" を引用の終わりと読み違えるツールがある。
 */
function windowsDir(dir: string): WindowsTarget {
  assertWindowsSafe(dir);
  const d = /^[A-Za-z]:\\$/.test(dir) ? dir : dir.replace(/[\\/]+$/, '');
  // 題名はフォルダ名。ドライブの直下には名前が無いので、そのパスを使う。
  return { wt: ['-d', wtArg(d)], start: `/D ${cmdQuote(d)} powershell.exe -NoLogo`, title: windowsTitle(d.split(/[\\/]/).pop() ?? '', d) };
}

/**
 * title は Windows のタブやウィンドウの題名で、省くと tmux の名前になる。macOS では使わない。
 * socketArgs はつなぐサーバの指定（attachLine）。省くと既定のサーバへつなぐので、hangar の run には呼び手（api.ts）が必ず渡す。
 */
export function openInTerminalApp(o: { home: string; tmuxPath: string; tmuxName: string; socketArgs?: readonly string[]; title?: string; app: TerminalApp; exec?: Exec }): Promise<{ app: TerminalApp; fellBack: boolean }> {
  const exec = o.exec ?? execFile;
  const socketArgs = o.socketArgs ?? [];
  if (isWindowsApp(o.app)) return Promise.resolve().then(() => openWindows({ app: o.app, target: windowsAttach(o.tmuxPath, o.tmuxName, socketArgs, o.title), exec }));
  return openCommand({
    app: o.app,
    command: attachLine(o.tmuxPath, o.tmuxName, socketArgs),
    file: () => writeAttachCommand(o.home, o.tmuxPath, o.tmuxName, socketArgs),
    exec,
  });
}

export function openDirInTerminalApp(o: { home: string; dir: string; app: TerminalApp; exec?: Exec }): Promise<{ app: TerminalApp; fellBack: boolean }> {
  const exec = o.exec ?? execFile;
  if (isWindowsApp(o.app)) return Promise.resolve().then(() => openWindows({ app: o.app, target: windowsDir(o.dir), exec }));
  // cd は .command の中でする。iTerm2 にもその .command を実行させ、Terminal.app と同じ経路にそろえる。
  const file = writeCdCommand(o.home, o.dir);
  return openCommand({ app: o.app, command: sq(file), file: () => file, exec });
}

/** エディタが見つからない。画面は「<名前> が見つかりません」の面を出すので、名前と最後の場所を持たせる。 */
export class EditorMissingError extends MessageError {
  /** ほかに見つかっているエディタ。呼び手（api.ts）が埋める。 */
  others: KnownEditorId[] = [];
  constructor(readonly detail: { editor: EditorId; name: string | null; lastPath: string | null }) {
    super(detail.name === null ? msg('external.editor.customMissing', { command: detail.lastPath ?? '' }) : msg('external.editor.missing', { name: detail.name }));
    this.name = 'EditorMissingError';
  }
}

/** エディタの名前。任意のコマンドはコマンドの先頭の語で言う。 */
const editorLabel = (e: EditorSetting) => editorNameOf(e.id) ?? customHead(e) ?? msg('external.editor.generic');

/**
 * 設定のエディタでファイルかフォルダを開く。起動した経路を返す（テストの答えに使う）。
 * 見つからなければ EditorMissingError、任意のコマンドに {path} が無ければ断る。
 * Windows の .cmd と .bat は cmd.exe 越しに、語を cmdQuote で包んで渡す。" を含む語は引用を破るので、開かずに断る。
 * Windows では、起動したエディタのウィンドウが子（cmd.exe や code.exe）の出力の管を受け継ぎうるので、子の終わりで返す（execUntilExit）。
 */
export async function openInEditor(o: { editor: EditorSetting; target: EditorTarget; host?: EditorHost; exec?: Exec }): Promise<EditorVia> {
  const host = o.host ?? defaultEditorHost();
  const exec = o.exec ?? execFile;
  const plan = planEditorLaunch(o.editor, o.target, host);
  if (plan.kind === 'badCommand') throw new MessageError(msg('external.editor.badCommand', { token: '{path}' }));
  if (plan.kind === 'missing') throw new EditorMissingError({ editor: o.editor.id, name: editorNameOf(o.editor.id), lastPath: plan.lastPath });
  const win = host.platform === 'win32';
  let r: { code: number; stdout: string; stderr: string };
  if (needsShell(plan.file, host.platform)) {
    if ([plan.file, ...plan.args].some((a) => a.includes('"'))) throw new MessageError(msg('external.editor.badPath', { name: editorLabel(o.editor), target: o.target.path }));
    r = await exec(`"${plan.file}"`, plan.args.map(cmdQuote), { shell: true, ...(win ? { untilExit: true } : {}) });
  } else {
    r = await exec(plan.file, plan.args, win ? { untilExit: true } : undefined);
  }
  if (r.code !== 0) throw new MessageError(msg('external.editor.launchFailed', { name: editorLabel(o.editor), reason: r.stderr.trim() || `exit ${r.code}` }));
  return plan.via;
}

/**
 * 任意のコマンドを、ターミナルの中で動くエディタとして外部ターミナルの新しいウィンドウで起動する（設定の「外部ターミナルで開く」）。
 * macOS は .command に書いて開き、Windows は Windows Terminal の新しいタブか既定のターミナルで起動する。
 */
export function openArgvInTerminalApp(o: { home: string; argv: string[]; title: string; app: TerminalApp; exec?: Exec }): Promise<{ app: TerminalApp; fellBack: boolean }> {
  const exec = o.exec ?? execFile;
  if (isWindowsApp(o.app)) {
    return Promise.resolve().then(() => {
      assertWindowsSafe(...o.argv);
      const target: WindowsTarget = { wt: ['--', ...o.argv.map(wtArg)], start: o.argv.map(cmdQuote).join(' '), title: windowsTitle(o.title, o.argv[0] ?? '') };
      return openWindows({ app: o.app, target, exec });
    });
  }
  const line = o.argv.map(sq).join(' ');
  const file = writeCommand(path.join(cmdDir(o.home), `edit-${hash8(line)}.command`), line);
  return openCommand({ app: o.app, command: sq(file), file: () => file, exec });
}
