import { runSettingsPath, writePrivateFile } from './mcpConfig.ts';

/**
 * hangar が起動する claude に `--settings` で渡す hook の設定。
 *
 * 入力待ちの問いの文を、トランスクリプトに頼らずに受け取るためのものである（hooks/question.ts）。
 * 許可待ちの中身（ツールと命令）も、ここで受け取る（hooks/permission.ts）。
 * Windows の実機で、AskUserQuestion だけを呼んだ回に、入力待ちの間はトランスクリプトから問いの文が取れなかった。
 * hook は呼び出しの入力をそのまま渡すので、問いを出す直前（PreToolUse）に問いの文を受け取り、答えた後（PostToolUse、取り消しは PostToolUseFailure）に消す。
 *
 * 起動するのは hangar のスクリプト（launch/hookScript.ts）で、shell を通さず（`args` を持つ exec の形）に node で直に起動する。
 * Windows の PowerShell と Git Bash の引用の違いに左右されないためである。
 * 問いの出入りは裏で（`async`）走らせるので、問いの表示を待たせず、hangar が止まっていても claude の画面に失敗を出さない。
 * 鍵は書かない。スクリプトは、引数に渡した MCP の設定ファイル（0600）から宛先と鍵を読む。
 */
export type HookSettingsInput = {
  /** スクリプトを走らせる node。サーバ自身の node（process.execPath）を渡す。 */
  node: string;
  /** hangar-hook.mjs の絶対パス。 */
  script: string;
  /** この run の MCP の設定ファイル。 */
  mcpConfigPath: string;
  /**
   * 統括の会話（docs/design.md「統括」）にだけ渡す、ツールの許可と禁止。hook と同じファイルに `permissions` として書く。
   * 渡さなければ鍵ごと足さない（統括でない会話の設定は変わらない）。
   */
  permissions?: { allow: string[]; deny: string[] };
  /**
   * hangar が置くファイルのディレクトリ（添付の置き場）。`permissions.additionalDirectories` に書く。
   * `--add-dir` で渡すと、Claude Code（2.1.332 で確かめた）は起動のたびにディレクトリを信頼するかを尋ねて止まる。settings の項目なら尋ねずに読める。
   * 空なら書かない。
   */
  additionalDirectories?: string[];
};

/** hook を待つ秒数。質問の前と後は同期なので claude はこの間待つが、スクリプトは /hook を 3 秒で区切るので、ふつうは一瞬で抜ける。 */
const HOOK_TIMEOUT_SECONDS = 10;
/**
 * 許可の確認の hook が、答えを待つ上限の秒数。
 * 切れても確認は画面に残るので、画面の道に落ちるだけである（Claude Code 2.1.326 で確かめた）。
 */
const PERMISSION_WAIT_SECONDS = 3600;

/**
 * PermissionRequest は、ツールの許可を求める画面が出るときに走る（hooks/permission.ts）。
 * 許可の確認と通知に、何の許可か（ツールと命令）を出すために受け取る。全部のツールに当てる。
 * これだけは同期（async なし）で走らせる。スクリプトは、別の PC や統括からの答えが決まるまで待ち、答えを出力する（launch/hookScript.ts）。
 * 待っている間も確認は画面に出ていて、画面で先に答えてもよい（スクリプトは待ちが閉じたと分かって抜ける）。答えが無ければ何も出力しない。
 * PostToolUse を全部のツールに広げると、呼び出しのたびにスクリプトが走るので広げない。許可待ちを抜けたことは登録でわかる。
 */
export function hookSettingsJson(o: HookSettingsInput): string {
  // 質問の前と後は同期で走らせる。スクリプトの出力（「あとで決める」の選択肢と、選ばれたときの添え書き、mcp/app.ts の /hook）を claude が使うためである。
  // async だと claude は出力を捨てる（2026-11-30 に入れた版で見つけた）。スクリプトは /hook を 3 秒で区切り、hangar が止まっていればすぐ抜ける。
  const sync = { type: 'command', command: o.node, args: [o.script, o.mcpConfigPath], timeout: HOOK_TIMEOUT_SECONDS };
  const entry = [{ matcher: 'AskUserQuestion', hooks: [sync] }];
  const background = [{ matcher: 'AskUserQuestion', hooks: [{ ...sync, async: true }] }];
  const waiting = { type: 'command', command: o.node, args: [o.script, o.mcpConfigPath], timeout: PERMISSION_WAIT_SECONDS };
  const hooks = { PreToolUse: entry, PostToolUse: entry, PostToolUseFailure: background, PermissionRequest: [{ matcher: '*', hooks: [waiting] }] };
  const dirs = o.additionalDirectories?.length ? { additionalDirectories: o.additionalDirectories } : {};
  const permissions = { ...(o.permissions ? { allow: o.permissions.allow, deny: o.permissions.deny } : {}), ...dirs };
  return JSON.stringify(Object.keys(permissions).length > 0 ? { hooks, permissions } : { hooks });
}

/** 0600 で書いて、そのパスを返す。消すのは MCP の設定と同じ後始末（removeMcpConfig、pruneMcpConfigs）である。 */
export function writeHookSettings(home: string, sessionId: string, o: HookSettingsInput): string {
  return writePrivateFile(runSettingsPath(home, sessionId), hookSettingsJson(o));
}
