import path from 'node:path';
import {
  cachedShellProfiles,
  ensureHome,
  ensureShellScript,
  hangarHome,
  installShellHook,
  profileBlocked,
  shellHookInstalled,
  shellHookLine,
  shellHookUpToDate,
  shellKindFor,
  shellWrapSupported,
  uninstallShellHook,
  zshrcPath,
  type ShellProfile,
} from '@agent-hangar/server/src/cliEntry.ts';
import { promptYesNo, type Ask } from './statusline.ts';

type ShellOpts = {
  /** hangar 自身のディレクトリ。テストは一時ディレクトリを渡す。 */
  home?: string;
  /** 書き換える ~/.zshrc。テストは一時ファイルを渡す。 */
  zshrc?: string;
  /** Windows の PowerShell の profile と実行ポリシー。テストが渡す。渡さなければ PowerShell に聞く。 */
  profiles?: ShellProfile[];
  /** hangar が使う tmux（Windows は psmux）。無ければ入れない。 */
  tmuxPath: string | null;
  /** hangar のポート。本体に埋め込み、サーバは起動のたびに実際のポートで書き直す。 */
  port?: number;
  /** 利用者のログインシェル。macOS と Linux では zsh でなければ入れない。Windows では見ない。 */
  loginShell?: string;
  /** 動いている OS。試験が差し替える。 */
  platform?: NodeJS.Platform;
  yes?: boolean;
  ask?: Ask;
  log?: (s: string) => void;
};

const POLICY_NOTE = 'PowerShell の実行ポリシーが Restricted か AllSigned のため、profile を読めません。PowerShell で Set-ExecutionPolicy -Scope CurrentUser RemoteSigned を実行してから、もう一度試してください。';

/**
 * 外のターミナルで起動した claude を hangar で開けるようにする。
 * zsh は、包み方の本体を ~/.agent-hangar/shell/claude.zsh に置き、~/.zshrc の末尾に読み込む 1 行を足す。
 * Windows は、本体を ~/.agent-hangar/shell/hangar.ps1 に置き、PowerShell（5.1 と 7）の profile の末尾に 1 行を足す。
 * 足す前に行を見せて承認を得て、設定ファイルの控えを取る。
 * tmux（Windows は psmux）が無い PC では入れない。包み方は hangar の tmux の中で claude を起動するので、入れても素の claude に戻るだけで、効き目が無い。
 */
export async function runShellInstall(o: ShellOpts): Promise<{ installed: boolean }> {
  const log = o.log ?? ((s: string) => console.log(s));
  const ask = o.ask ?? promptYesNo;
  const home = o.home ?? hangarHome();
  const platform = o.platform ?? process.platform;
  const kind = shellKindFor(platform);
  let targets: string[];
  if (kind === 'powershell') {
    const profiles = o.profiles ?? cachedShellProfiles();
    if (profiles.length === 0) {
      log('PowerShell が見つかりません。シェル連携は PowerShell の profile に 1 行を追加します。');
      return { installed: false };
    }
    if (profiles.every(profileBlocked)) {
      log(POLICY_NOTE);
      return { installed: false };
    }
    targets = profiles.filter((p) => !profileBlocked(p)).map((p) => p.file);
  } else {
    targets = [o.zshrc ?? zshrcPath()];
    const loginShell = o.loginShell ?? process.env.SHELL ?? '';
    if (!/(^|\/)zsh$/.test(loginShell)) {
      log(`ログインシェルが zsh ではありません（${loginShell || '不明'}）。現在は zsh だけに対応しています。`);
      return { installed: false };
    }
  }
  if (!shellWrapSupported(o.tmuxPath, platform)) {
    if (kind === 'powershell') {
      log('この PC では psmux が見つかりません。シェル連携は hangar の tmux（psmux）の中で claude を起動するため、psmux が必要です。');
    } else {
      log('この PC では tmux が見つかりません。シェル連携は hangar の tmux の中で claude を起動するため、tmux が必要です。');
      log('brew install tmux でインストールするか、hangar の設定の「tmux のパス」を入力してください。');
    }
    return { installed: false };
  }
  ensureHome(home);
  ensureShellScript(home, { url: `http://127.0.0.1:${o.port ?? 4177}`, tokenFile: path.join(home, 'token'), tmuxPath: o.tmuxPath, kind });
  const line = shellHookLine(home, undefined, kind);
  const pending = targets.filter((f) => !shellHookUpToDate(f, line));
  if (pending.length === 0) {
    log('すでにインストールされています');
    return { installed: true };
  }
  for (const f of pending) log(`${f} の末尾に次の 1 行を追加します。`);
  log('');
  log(`  ${line}`);
  log('');
  log('追加すると、ターミナルで起動した claude は hangar の tmux の中で動作し、hangar からも同じセッションを開けるようになります。');
  log('hangar が起動していないときは、通常の claude を起動します。');
  log(kind === 'powershell' ? '1 回だけラップせずに起動するときは $env:HANGAR_NO_WRAP=1 を設定してください。' : '1 回だけラップせずに起動するときは command claude を実行してください。');
  if (!o.yes && !(await ask('追加しますか？追加する前にバックアップを作成します。'))) {
    log('追加しませんでした');
    return { installed: false };
  }
  for (const f of pending) {
    const r = installShellHook(f, line, new Date(), kind === 'powershell' ? '\r\n' : '\n');
    if (r.backup) log(`バックアップ: ${r.backup}`);
  }
  log(kind === 'powershell' ? '追加しました。新しく開いた PowerShell から有効になります。' : '追加しました。新しく開いたターミナルから有効になります。開いているターミナルでは exec zsh で再読み込みできます。');
  return { installed: true };
}

/** シェルの設定ファイル（~/.zshrc、Windows は PowerShell の profile）から目印の付いた行だけを消す。控えを取ってから書く。 */
export function runShellUninstall(o: { zshrc?: string; profiles?: ShellProfile[]; platform?: NodeJS.Platform; log?: (s: string) => void } = {}): { removed: boolean } {
  const log = o.log ?? ((s: string) => console.log(s));
  const files = shellKindFor(o.platform) === 'powershell' ? (o.profiles ?? cachedShellProfiles()).map((p) => p.file) : [o.zshrc ?? zshrcPath()];
  const rs = files.map((f) => uninstallShellHook(f));
  if (!rs.some((r) => r.changed)) {
    log('インストールされていません');
    return { removed: false };
  }
  for (const r of rs) if (r.backup) log(`バックアップ: ${r.backup}`);
  log('削除しました。新しく開いたターミナルから有効になります。');
  return { removed: true };
}

/** この PC の状態を 1 行で。 */
export function shellStatusLine(o: { zshrc?: string; profiles?: ShellProfile[]; tmuxPath: string | null; platform?: NodeJS.Platform }): string {
  const platform = o.platform ?? process.platform;
  const windows = shellKindFor(platform) === 'powershell';
  const profiles = windows ? (o.profiles ?? cachedShellProfiles()) : [];
  if (windows && profiles.length === 0) return '外部ターミナル: PowerShell が見つからないため使えません';
  if (!shellWrapSupported(o.tmuxPath, platform)) return windows ? '外部ターミナル: この PC では psmux が見つからないため使えません' : '外部ターミナル: この PC では tmux が見つからないため使えません';
  const files = windows ? profiles.map((p) => p.file) : [o.zshrc ?? zshrcPath()];
  return files.every((f) => shellHookInstalled(f)) ? '外部ターミナル: インストール済み' : '外部ターミナル: 未インストール（hangar shell install でインストールできます）';
}
