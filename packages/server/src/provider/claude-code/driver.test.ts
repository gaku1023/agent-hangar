import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LiveSessionDto } from '@agent-hangar/shared';
import { agentsOf } from '../../agent/agents.ts';
import type { AgentDriver, AgentLauncher, LaunchPlan, LaunchSpec, SessionMode } from '../../agent/types.ts';
import { createClaudeDriver, type ClaudeDriverDeps } from './driver.ts';
import type { HookSettingsInput } from './launch/hookSettings.ts';
import { claudeTranscriptSource } from './transcript/source.ts';
import { liveSourceOf } from '../../../test/fake-live.ts';

const BIN = '/opt/homebrew/bin/claude';
/** MCP の設定のファイル。driver が書く代わりに、このパスを返す偽物を渡す。 */
const mcpConfigPath = '/home/.agent-hangar/mcp/s1.json';

function driverWith(over: Partial<ClaudeDriverDeps> = {}) {
  return createClaudeDriver({
    home: '/home/.agent-hangar',
    nodeBin: () => '/usr/local/bin/node',
    hookScript: () => '/home/.agent-hangar/hooks/hook.mjs',
    droppedEnv: ['CLAUDECODE', 'HANGAR_PORT'],
    claudeBin: () => BIN,
    live: liveSourceOf(),
    transcript: claudeTranscriptSource({ claudeDir: '/home/.claude' }),
    procs: () => ({ runClaude: async () => '' }),
    report: () => {},
    files: { mcpConfig: () => mcpConfigPath, hookSettings: () => undefined },
    ...over,
  });
}

const driver = driverWith();
const base: LaunchSpec = { cwd: '/work', instructions: [{ key: 'body', text: 'SYS' }], mcp: { url: 'http://127.0.0.1:4177/mcp/s/s1', secret: 'sec' }, hangarSessionId: 's1', env: {} };
const plan = (mode: SessionMode, spec: LaunchSpec = base, bin = BIN) => driver.launch.plan(bin, mode, spec).argv;

/** フラグの直後の値を取る。 */
const valueOf = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe('Claude の driver の起動（新規）', () => {
  it('渡された実行ファイルを先頭に置く。パスは呼び手が決める', () => {
    const argv = plan({ kind: 'start', id: 'u1' });
    expect(argv[0]).toBe(BIN);
    expect(plan({ kind: 'start', id: 'u1' }, base, '/another/claude')[0]).toBe('/another/claude');
  });
  it('新規は --session-id でその UUID を指定し、初期プロンプトを末尾に置く', () => {
    const argv = plan({ kind: 'start', id: 'u1' }, { ...base, prompt: 'やって' });
    expect(valueOf(argv, '--session-id')).toBe('u1');
    expect(argv).not.toContain('-r');
    expect(argv.at(-1)).toBe('やって');
    // トークンの入る JSON ではなく、0600 のファイルのパスを渡す。
    expect(valueOf(argv, '--mcp-config')).toBe(mcpConfigPath);
  });
});

describe('Claude の driver の起動（再開とフォーク）', () => {
  it('再開は -r だけを付け、新しいセッションは作らない', () => {
    const argv = plan({ kind: 'resume', id: 'u1' });
    expect(argv[0]).toBe(BIN);
    expect(valueOf(argv, '-r')).toBe('u1');
    expect(argv).not.toContain('--session-id');
    expect(argv).not.toContain('--fork-session');
  });
  it('フォークは元の UUID から新しい UUID を分ける', () => {
    const argv = plan({ kind: 'fork', id: 'u1', newId: 'u2' });
    const i = argv.indexOf('--fork-session');
    expect(argv.slice(i - 2, i + 3)).toEqual(['-r', 'u1', '--fork-session', '--session-id', 'u2']);
  });
  it('フォークで新しい UUID が無ければ投げる。--session-id が空の壊れたコマンドを作らない', () => {
    expect(() => plan({ kind: 'fork', id: 'u1' } as SessionMode)).toThrow(/UUID/);
    expect(() => plan({ kind: 'fork', id: 'u1', newId: '  ' })).toThrow(/UUID/);
  });
});

describe('Claude の driver が AgentDriver の起動の型を満たす', () => {
  it('種類は sessions.provider の値と同じで、agents から引ける', () => {
    const d: AgentDriver = driver;
    expect(d.kind).toBe('claude-code');
    const agents = agentsOf([d]);
    expect(agents.of('claude-code')).toBe(d);
    expect(() => agents.of('nope')).toThrow();
  });
  it('ID を先に決める。Claude は UUID を作る', () => {
    const launcher: AgentLauncher = driver.launch;
    const a = launcher.newSessionId?.();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(launcher.newSessionId?.()).not.toBe(a);
    // Claude は起動する前の下ごしらえを持たない。
    expect(launcher.materialize).toBeUndefined();
  });
  it('plan は MCP の設定を書いてそのパスを渡し、外す変数を返す。ディレクトリが無ければ CLAUDE_CONFIG_DIR も外す', () => {
    const mcpConfig = vi.fn(() => mcpConfigPath);
    const hookSettings = vi.fn(() => '/home/.agent-hangar/hooks/s1.json');
    const d = driverWith({ files: { mcpConfig, hookSettings } });
    const p: LaunchPlan = d.launch.plan(BIN, { kind: 'start', id: 'u1' }, base);
    expect(mcpConfig).toHaveBeenCalledWith('/home/.agent-hangar', 's1', base.mcp.url, base.mcp.secret);
    expect(hookSettings).toHaveBeenCalledWith('/home/.agent-hangar', 's1', { node: '/usr/local/bin/node', script: '/home/.agent-hangar/hooks/hook.mjs', mcpConfigPath });
    expect(valueOf(p.argv, '--settings')).toBe('/home/.agent-hangar/hooks/s1.json');
    expect(valueOf(p.argv, '--append-system-prompt')).toBe('SYS');
    expect(p.env).toEqual({});
    expect(p.unset).toEqual(['CLAUDECODE', 'HANGAR_PORT', 'CLAUDE_CONFIG_DIR']);
    expect(d.launch.plan(BIN, { kind: 'start', id: 'u1' }, { ...base, env: { CLAUDE_CONFIG_DIR: '/acct' } }).unset).toEqual(['CLAUDECODE', 'HANGAR_PORT']);
  });
  it('LaunchSpec の permissions は、hook の設定を書く入力へそのまま渡す。無いときは入力に鍵を足さない', () => {
    const hookSettings = vi.fn((_home: string, _id: string, _input: HookSettingsInput) => '/home/.agent-hangar/hooks/s1.json');
    const d = driverWith({ files: { mcpConfig: () => mcpConfigPath, hookSettings } });
    const permissions = { allow: ['mcp__hangar'], deny: ['Bash'] };
    d.launch.plan(BIN, { kind: 'start', id: 'u1' }, { ...base, permissions });
    expect(hookSettings).toHaveBeenLastCalledWith('/home/.agent-hangar', 's1', expect.objectContaining({ permissions }));
    d.launch.plan(BIN, { kind: 'start', id: 'u1' }, base);
    expect(Object.keys(hookSettings.mock.lastCall![2]).sort()).toEqual(['mcpConfigPath', 'node', 'script']);
  });
  it('LaunchSpec の readDirs は hook の設定の additionalDirectories に渡し、--add-dir には足さない', () => {
    const hookSettings = vi.fn((_home: string, _id: string, _input: HookSettingsInput) => '/home/.agent-hangar/hooks/s1.json');
    const d = driverWith({ files: { mcpConfig: () => mcpConfigPath, hookSettings } });
    const argv = d.launch.plan(BIN, { kind: 'start', id: 'u1' }, { ...base, addDirs: ['/a'], readDirs: ['/home/.agent-hangar/drops'] }).argv;
    expect(hookSettings).toHaveBeenLastCalledWith('/home/.agent-hangar', 's1', expect.objectContaining({ additionalDirectories: ['/home/.agent-hangar/drops'] }));
    expect(argv.flatMap((a, i) => (a === '--add-dir' ? [argv[i + 1]] : []))).toEqual(['/a']);
  });
  it('hook の設定を書けなければ、readDirs は --add-dir で渡す（添付を読めなくしない）', () => {
    const d = driverWith({ report: vi.fn(), files: { mcpConfig: () => mcpConfigPath, hookSettings: () => { throw new Error('disk'); } } });
    const argv = d.launch.plan(BIN, { kind: 'start', id: 'u1' }, { ...base, addDirs: ['/a'], readDirs: ['/d'] }).argv;
    expect(argv.flatMap((a, i) => (a === '--add-dir' ? [argv[i + 1]] : []))).toEqual(['/a', '/d']);
  });
  it('hook の設定を書けなくても起動する。--settings を省き、失敗を知らせる', () => {
    const report = vi.fn();
    const d = driverWith({ report, files: { mcpConfig: () => mcpConfigPath, hookSettings: () => { throw new Error('disk'); } } });
    const argv = d.launch.plan(BIN, { kind: 'start', id: 'u1' }, base).argv;
    expect(argv).not.toContain('--settings');
    expect(report).toHaveBeenCalledWith('hook-settings', expect.any(Error));
  });
  it('release はバックグラウンドのセッションだけ claude stop で止め、止めにいったら true を返す', async () => {
    const runClaude = vi.fn(async () => '');
    const live = [{ sessionId: 'u1', background: { jobId: 'job1' } }] as unknown as LiveSessionDto[];
    const d = driverWith({ live: liveSourceOf(() => live), procs: () => ({ runClaude }) });
    expect(await d.launch.release({ providerSessionId: 'u1', cwd: '/no/such/dir' }, 'killed')).toBe(true);
    // cwd が無ければ hangar のディレクトリで走らせる。
    expect(runClaude).toHaveBeenCalledWith(BIN, ['stop', 'job1'], '/home/.agent-hangar');
    expect(await d.launch.release({ providerSessionId: 'u2', cwd: '/' }, 'parked')).toBe(false);
    // 画面が閉じれば claude も終わるので、tui-gone では何もしない。
    expect(await d.launch.release({ providerSessionId: 'u1', cwd: '/' }, 'tui-gone')).toBe(false);
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(await driverWith({ live: liveSourceOf(() => live), claudeBin: () => null }).launch.release({ providerSessionId: 'u1', cwd: '/' }, 'killed')).toBe(false);
  });
});

describe('Claude の driver の許可と質問、追記の面', () => {
  const pre = { session_id: 'u1', hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: '色は？' }] }, tool_use_id: 't1' };
  it('asks.parseHook は AskUserQuestion の出入りを question に、PermissionRequest を permission に読む', () => {
    const parse = driver.asks.parseHook!;
    expect(parse(pre)).toEqual([{ kind: 'question', providerSessionId: 'u1', hook: { kind: 'asked', providerSessionId: 'u1', toolId: 't1', summary: expect.any(String), question: '色は？' } }]);
    expect(parse({ ...pre, hook_event_name: 'PostToolUse' })).toEqual([{ kind: 'question', providerSessionId: 'u1', hook: { kind: 'answered', providerSessionId: 'u1', toolId: 't1' } }]);
    expect(parse({ session_id: 'u1', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test', description: '試験' } }))
      .toEqual([{ kind: 'permission', providerSessionId: 'u1', ask: { tool: 'Bash', input: 'npm test', description: '試験' } }]);
  });
  it('asks.parseHook は関係の無い出来事と読めない本文を空にする', () => {
    const parse = driver.asks.parseHook!;
    expect(parse({ ...pre, tool_name: 'Bash' })).toEqual([]);
    expect(parse(null)).toEqual([]);
    expect(parse('x')).toEqual([]);
  });
  it('asks は流してくる口を持たず、追記は起動の引数でだけ渡す', () => {
    expect(driver.asks.subscribe).toBeUndefined();
    expect(driver.instructions.when).toBe('launch');
    expect(driver.instructions.update).toBeUndefined();
  });
  it('追記の段は区切りを足さずに順につないで --append-system-prompt に渡す', () => {
    const argv = plan({ kind: 'start', id: 'u1' }, { ...base, instructions: [{ key: 'body', text: 'A\n' }, { key: 'status', text: 'B\n' }, { key: 'live', text: 'C\n' }] });
    expect(valueOf(argv, '--append-system-prompt')).toBe('A\nB\nC\n');
  });
});

describe('Claude の driver の attach（バックグラウンドのジョブ）', () => {
  it('起動し直しの先が無ければ、claude attach <jobId> だけを返し、何も書かない', () => {
    const hookSettings = vi.fn(() => undefined);
    const p = driverWith({ files: { mcpConfig: vi.fn(() => mcpConfigPath), hookSettings } }).attachPlan(BIN, 'abcd1234', {});
    expect(p.argv).toEqual([BIN, 'attach', 'abcd1234']);
    expect(hookSettings).not.toHaveBeenCalled();
  });
  it('respawnFlags の指す MCP の設定と settings に、今の会話の宛先と鍵、hook を 0600 で書く', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-drv-attach-'));
    try {
      const mcpFile = path.join(home, 'mcp', 'old-a.json');
      const settingsFile = path.join(home, 'mcp', 'old-a.settings.json');
      const d = driverWith({ home, files: undefined });
      const p = d.attachPlan(BIN, 'abcd1234', {}, {
        targets: { mcpConfig: mcpFile, settings: settingsFile },
        spec: { hangarSessionId: 'new-b', mcp: { url: 'http://127.0.0.1:4177/mcp/s/new-b', secret: 'sec-b' }, permissions: { allow: ['a'], deny: ['b'] } },
      });
      expect(p.argv).toEqual([BIN, 'attach', 'abcd1234']);
      const cfg = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
      expect(cfg.mcpServers.hangar).toEqual({ type: 'http', url: 'http://127.0.0.1:4177/mcp/s/new-b', headers: { Authorization: 'Bearer sec-b' } });
      const st = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      expect(st.hooks.PreToolUse[0].hooks[0].args).toEqual(['/home/.agent-hangar/hooks/hook.mjs', mcpFile]);
      expect(st.permissions).toEqual({ allow: ['a'], deny: ['b'] });
      if (process.platform !== 'win32') {
        expect(fs.statSync(mcpFile).mode & 0o777).toBe(0o600);
        expect(fs.statSync(settingsFile).mode & 0o777).toBe(0o600);
      }
      // 今の会話の名前のファイルは作らない。起動し直しの先だけを書く。
      expect(fs.existsSync(path.join(home, 'mcp', 'new-b.json'))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  it('書けなければ report に渡し、attach は止めない', () => {
    const report = vi.fn();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-drv-attach-'));
    try {
      // mcp をファイルにしておくと、その下には書けない。
      fs.writeFileSync(path.join(home, 'mcp'), '');
      const p = driverWith({ home, files: undefined, report }).attachPlan(BIN, 'abcd1234', {}, {
        targets: { mcpConfig: path.join(home, 'mcp', 'a.json') },
        spec: { hangarSessionId: 'b', mcp: { url: 'u', secret: 's' } },
      });
      expect(p.argv).toEqual([BIN, 'attach', 'abcd1234']);
      expect(report).toHaveBeenCalledWith('respawn-config', expect.any(Error));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
