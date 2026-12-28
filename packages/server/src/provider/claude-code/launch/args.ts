import type { LaunchInput } from '../types.ts';

/**
 * claude の引数列を組み立てる。
 * --mcp-config と --add-dir は可変長オプションで直後の位置引数を飲み込むので先頭に置き、
 * 初期プロンプトは必ず末尾に置く。直前の -- は、「-」で始まる指示（箇条書きなど）がオプションと解釈されるのを防ぐ。
 * hook の設定（--settings、値は 1 つ）は --mcp-config の直後に置く。
 *
 * --mcp-config には JSON の文字列ではなくファイルのパスを渡す。
 * トークンを argv に載せると ps から読めるためである（mcpConfig.ts を見よ）。
 */
export function buildClaudeArgs(input: LaunchInput): string[] {
  const a: string[] = ['--mcp-config', input.mcpConfigPath];
  if (input.settingsPath) a.push('--settings', input.settingsPath);
  for (const d of input.addDirs ?? []) if (d) a.push('--add-dir', d);
  const m = input.mode;
  if (m.kind === 'start') a.push('--session-id', m.sessionUuid);
  else if (m.kind === 'resume') a.push('-r', m.sessionUuid);
  else a.push('-r', m.sessionUuid, '--fork-session', '--session-id', m.newSessionUuid);
  if (input.name) a.push('-n', input.name);
  // 値を省略できるオプションなので = でつなぐ。別の要素にすると、「-」で始まる名前（初期プロンプトの先頭から作る）がオプションと解釈される。
  if (input.remoteControl) a.push(`--remote-control=${input.remoteControl}`);
  a.push('--append-system-prompt', input.systemPrompt);
  if (input.model) a.push('--model', input.model);
  if (input.effort) a.push('--effort', input.effort);
  if (input.permissionMode) a.push('--permission-mode', input.permissionMode);
  if (input.worktree) a.push('-w', input.worktree);
  if (input.prompt) a.push('--', input.prompt);
  return a;
}
