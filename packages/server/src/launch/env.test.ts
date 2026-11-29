import { describe, expect, it } from 'vitest';
import { CLAUDE_CHILD_ENV } from '../provider/claude-code/compat/childEnv.ts';
import { RUN_DROPPED_ENV, SERVER_DROPPED_ENV, takeServerEnv } from './env.ts';

/** Claude Code のセッションの Bash から起動されたときの環境を模す。値は形だけで、意味を持たない。 */
const dirty = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(CLAUDE_CHILD_ENV.map((n) => [n, 'x'])),
  HANGAR_PORT: '4199', HANGAR_PARENT_PID: '4242', HANGAR_UI_DIST: '/app/ui', HANGAR_STOP_ON_STDIN_END: '1', HANGAR_LAUNCHER: 'C:\\Hangar\\Hangar.exe',
  HANGAR_RUN_ID: 'r', HANGAR_UNSET_ENV: 'A;B', HANGAR_SECRET_ENV: '/h/run-env/r.env', HANGAR_ARGV_FILE: '/h/run-env/r.argv', HANGAR_CLOUD_DIR: '/w/cloud', HANGAR_LAUNCHED: '1',
  // 残すもの。利用者の設定と、サーバが動いている間ずっと読む hangar の変数。
  HANGAR_HOME: '/h', HANGAR_CLAUDE_DIR: '/c', HANGAR_CLAUDE_BIN: '/x/claude', HANGAR_DEV: '1',
  CLAUDE_CONFIG_DIR: '/u/.claude-work', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_EFFORT_LEVEL: 'high', ANTHROPIC_BASE_URL: 'https://gw.example', PATH: '/usr/bin',
});

describe('takeServerEnv', () => {
  it('受け渡しの値を読んでから、印と受け渡しの変数を env から消す', () => {
    const env = dirty();
    expect(takeServerEnv(env)).toEqual({ port: 4199, parentPid: 4242, uiDist: '/app/ui', stopOnStdinEnd: true, launcher: 'C:\\Hangar\\Hangar.exe' });
    for (const n of SERVER_DROPPED_ENV) expect(env, n).not.toHaveProperty(n);
    expect(env).toEqual({
      HANGAR_HOME: '/h', HANGAR_CLAUDE_DIR: '/c', HANGAR_CLAUDE_BIN: '/x/claude', HANGAR_DEV: '1',
      CLAUDE_CONFIG_DIR: '/u/.claude-work', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_EFFORT_LEVEL: 'high', ANTHROPIC_BASE_URL: 'https://gw.example', PATH: '/usr/bin',
    });
  });
  it('受け渡しの値が無い、または空なら undefined にする', () => {
    expect(takeServerEnv({ PATH: '/usr/bin' })).toEqual({ port: undefined, parentPid: undefined, uiDist: undefined, stopOnStdinEnd: false, launcher: undefined });
    expect(takeServerEnv({ HANGAR_PORT: '', HANGAR_PARENT_PID: '', HANGAR_UI_DIST: '', HANGAR_STOP_ON_STDIN_END: '', HANGAR_LAUNCHER: '' })).toEqual({ port: undefined, parentPid: undefined, uiDist: undefined, stopOnStdinEnd: false, launcher: undefined });
  });
});

// Windows の CLI の入口（launch-cli.ts）が、合う Node へ渡し直すときに子へ付ける印。
// サーバ、tmux、ペインまで残ると、ペインの中の hangar が版の確かめを飛ばし、PATH の先頭の Node で cli.mjs を直に読む。
describe('CLI の入口の印 HANGAR_LAUNCHED', () => {
  it('サーバの環境からも、claude の run とシェルのタブからも外す', () => {
    expect(SERVER_DROPPED_ENV).toContain('HANGAR_LAUNCHED');
    expect(RUN_DROPPED_ENV).toContain('HANGAR_LAUNCHED');
  });
});

describe('RUN_DROPPED_ENV', () => {
  it('Claude Code の印と、サーバが読み終えた受け渡しの変数を持つ', () => {
    for (const n of [...CLAUDE_CHILD_ENV, 'HANGAR_PORT', 'HANGAR_PARENT_PID', 'HANGAR_UI_DIST', 'HANGAR_CLOUD_DIR', 'HANGAR_LAUNCHED']) expect(RUN_DROPPED_ENV, n).toContain(n);
    expect(new Set(RUN_DROPPED_ENV).size).toBe(RUN_DROPPED_ENV.length);
  });
  // HANGAR_HOME は statusline のスクリプトと hangar の CLI が claude の中で読む。
  // HANGAR_RUN_ID は run ごとに立て直し、HANGAR_UNSET_ENV は Windows の包みが、HANGAR_SECRET_ENV と HANGAR_ARGV_FILE はどちらの包みも、自分で読んで消す。外すと包みに到達しない。
  // CLAUDE_CONFIG_DIR はアカウントで決まるので、呼び手が足すかを決める。
  it('claude の中で読むもの、run ごとに立てるもの、利用者の設定は入れない', () => {
    for (const n of ['HANGAR_HOME', 'HANGAR_RUN_ID', 'HANGAR_UNSET_ENV', 'HANGAR_SECRET_ENV', 'HANGAR_ARGV_FILE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_BASE_URL']) {
      expect(RUN_DROPPED_ENV, n).not.toContain(n);
    }
  });
});
