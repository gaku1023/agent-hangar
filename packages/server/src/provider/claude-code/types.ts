import type { LiveSessionDto } from '@agent-hangar/shared';

/** deviceId が null ならローカル（~/.claude）のファイル。文字列ならその端末からダウンロードしたコピーである。 */
export type DiscoveredFile = { path: string; sessionId: string; agentId: string | null; deviceId: string | null };
export type LiveSession = LiveSessionDto;

export type LaunchMode =
  | { kind: 'start'; sessionUuid: string }
  | { kind: 'resume'; sessionUuid: string }
  | { kind: 'fork'; sessionUuid: string; newSessionUuid: string };

export type LaunchInput = {
  mode: LaunchMode;
  name?: string;
  prompt?: string;
  systemPrompt: string;
  /** MCP の設定を書いた 0600 のファイル。トークンを argv に載せないため、パスだけを渡す。 */
  mcpConfigPath: string;
  /** hook の設定を書いたファイル（launch/hookSettings.ts）。書けなかったときは省き、hook なしで起動する。 */
  settingsPath?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  worktree?: string;
  addDirs?: string[];
  /** Remote Control の名前。文字列なら `--remote-control <名前>` を足す。null と未指定は足さない（remoteControl.ts の門を通ったときだけ渡す）。 */
  remoteControl?: string | null;
};
