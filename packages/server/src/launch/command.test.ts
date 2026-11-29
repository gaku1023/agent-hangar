import { describe, expect, it } from 'vitest';
import { ARGV_INLINE_MAX, commandBytes, runCommand, shellTabCommand } from './command.ts';

describe('runCommand', () => {
  it('macOS と Linux は env で HANGAR_RUN_ID を渡し、bash で包みを起動する', () => {
    const r = runCommand({ runId: 'r1', wrapper: '/h/bin/hangar-run.sh', log: '/h/logs/run-r1.log', command: ['/x/claude', '-p', 'やること'], platform: 'darwin' });
    expect(r.command).toEqual(['env', 'HANGAR_RUN_ID=r1', 'bash', '/h/bin/hangar-run.sh', '/h/logs/run-r1.log', '/x/claude', '-p', 'やること']);
    expect(r.env).toEqual({});
  });
  // Windows には env コマンドも bash も無い。包みは Node のスクリプトで、サーバを動かしている Node で起動する。
  it('Windows は Node で包みを起動し、HANGAR_RUN_ID はセッションの環境で渡す', () => {
    const r = runCommand({ runId: 'r1', wrapper: 'C:\\h\\bin\\hangar-run.mjs', log: 'C:\\h\\logs\\run-r1.log', command: ['C:\\Program Files\\x\\claude.exe', '-p', 'やること'], platform: 'win32', node: 'C:\\Program Files\\nodejs\\node.exe' });
    expect(r.command).toEqual(['C:\\Program Files\\nodejs\\node.exe', 'C:\\h\\bin\\hangar-run.mjs', 'C:\\h\\logs\\run-r1.log', 'C:\\Program Files\\x\\claude.exe', '-p', 'やること']);
    expect(r.env).toEqual({ HANGAR_RUN_ID: 'r1' });
  });
  // tmux の新しいセッションは、tmux サーバを起動したシェルの環境を継ぐ。最初のアカウントで起動するときに、その CLAUDE_CONFIG_DIR を持ち込まない。
  it('外す変数は、macOS と Linux では env -u で外す', () => {
    const r = runCommand({ runId: 'r1', wrapper: '/h/bin/hangar-run.sh', log: '/h/logs/run-r1.log', command: ['/x/claude'], platform: 'darwin', unset: ['CLAUDE_CONFIG_DIR'] });
    expect(r.command).toEqual(['env', '-u', 'CLAUDE_CONFIG_DIR', 'HANGAR_RUN_ID=r1', 'bash', '/h/bin/hangar-run.sh', '/h/logs/run-r1.log', '/x/claude']);
  });
  it('外す変数は、Windows では包みに名前を渡して、包みが消してから起動する', () => {
    const r = runCommand({ runId: 'r1', wrapper: 'C:\\h\\bin\\hangar-run.mjs', log: 'C:\\h\\logs\\run-r1.log', command: ['claude.exe'], platform: 'win32', node: 'node.exe', unset: ['CLAUDE_CONFIG_DIR'] });
    expect(r.env).toEqual({ HANGAR_RUN_ID: 'r1', HANGAR_UNSET_ENV: 'CLAUDE_CONFIG_DIR' });
  });
  // 秘密の値そのものは argv にも tmux の環境にも載せない。渡すのは 0600 のファイルの場所だけで、包みが読んで消す（launch/secretEnv.ts）。
  it('秘密の環境のファイルは、macOS と Linux では場所だけを env で包みに渡す', () => {
    const r = runCommand({ runId: 'r1', wrapper: '/h/bin/hangar-run.sh', log: '/h/logs/run-r1.log', command: ['/x/oc'], platform: 'darwin', unset: ['A'], secretEnvFile: '/h/run-env/r1.env' });
    expect(r.command).toEqual(['env', '-u', 'A', 'HANGAR_RUN_ID=r1', 'HANGAR_SECRET_ENV=/h/run-env/r1.env', 'bash', '/h/bin/hangar-run.sh', '/h/logs/run-r1.log', '/x/oc']);
    expect(r.env).toEqual({});
  });
  it('秘密の環境のファイルは、Windows ではセッションの環境で場所だけを渡す', () => {
    const r = runCommand({ runId: 'r1', wrapper: 'C:\\h\\bin\\hangar-run.mjs', log: 'C:\\h\\logs\\run-r1.log', command: ['oc.exe'], platform: 'win32', node: 'node.exe', secretEnvFile: 'C:\\h\\run-env\\r1.env' });
    expect(r.command).toEqual(['node.exe', 'C:\\h\\bin\\hangar-run.mjs', 'C:\\h\\logs\\run-r1.log', 'oc.exe']);
    expect(r.env).toEqual({ HANGAR_RUN_ID: 'r1', HANGAR_SECRET_ENV: 'C:\\h\\run-env\\r1.env' });
  });
  // tmux のクライアントからサーバへ送る 1 通は約 16KB まで。長い最初の指示を引数に入れると「command too long」で断られる（#817）。
  // そこでエージェントの引数はファイルに書き、場所だけを HANGAR_ARGV_FILE で包みに渡す。包みが読んで消す。
  it('引数のファイルは、macOS と Linux では場所だけを env で包みに渡し、エージェントの引数を並べない', () => {
    const r = runCommand({ runId: 'r1', wrapper: '/h/bin/hangar-run.sh', log: '/h/logs/run-r1.log', command: ['/x/claude', '-p', 'やること'], platform: 'darwin', unset: ['A'], argvFile: '/h/run-env/r1.argv' });
    expect(r.command).toEqual(['env', '-u', 'A', 'HANGAR_RUN_ID=r1', 'HANGAR_ARGV_FILE=/h/run-env/r1.argv', 'bash', '/h/bin/hangar-run.sh', '/h/logs/run-r1.log']);
    expect(r.env).toEqual({});
  });
  it('引数のファイルは、Windows ではセッションの環境で場所だけを渡す', () => {
    const r = runCommand({ runId: 'r1', wrapper: 'C:\\h\\bin\\hangar-run.mjs', log: 'C:\\h\\logs\\run-r1.log', command: ['claude.exe', '-p', 'やること'], platform: 'win32', node: 'node.exe', argvFile: 'C:\\h\\run-env\\r1.argv' });
    expect(r.command).toEqual(['node.exe', 'C:\\h\\bin\\hangar-run.mjs', 'C:\\h\\logs\\run-r1.log']);
    expect(r.env).toEqual({ HANGAR_RUN_ID: 'r1', HANGAR_ARGV_FILE: 'C:\\h\\run-env\\r1.argv' });
  });
  it('commandBytes は UTF-8 のバイトで数え、引数の区切りも 1 バイトに数える。上限は tmux の 1 通より十分小さい', () => {
    expect(commandBytes(['ab', 'あ'])).toBe(2 + 1 + 3 + 1);
    expect(ARGV_INLINE_MAX).toBeLessThanOrEqual(8192);
  });
});

describe('shellTabCommand', () => {
  // 任意のコマンドの「シェルタブで開く」。エディタを閉じたら、そのままシェルに戻す。
  it('先に起動するコマンドを渡すと、それを起動してからシェルに戻す', () => {
    expect(shellTabCommand({ env: { SHELL: '/bin/zsh' }, platform: 'darwin', then: ['/usr/local/bin/nvim', '+3', "/w/it's a.ts"] }))
      .toEqual(['/bin/zsh', '-l', '-c', "'/usr/local/bin/nvim' '+3' '/w/it'\\''s a.ts'; exec '/bin/zsh' -l"]);
    expect(shellTabCommand({ env: {}, platform: 'win32', then: ['C:\\x\\hx.exe', "D:\\w\\it's.ts:3"] }))
      .toEqual(['powershell.exe', '-NoLogo', '-NoExit', '-Command', "& 'C:\\x\\hx.exe' 'D:\\w\\it''s.ts:3'"]);
  });
  it('macOS と Linux は利用者のログインシェル。無ければ zsh', () => {
    expect(shellTabCommand({ env: { SHELL: '/bin/bash' }, platform: 'darwin' })).toEqual(['/bin/bash', '-l']);
    expect(shellTabCommand({ env: {}, platform: 'darwin' })).toEqual(['/bin/zsh', '-l']);
    expect(shellTabCommand({ shell: '/x/fish', env: { SHELL: '/bin/bash' }, platform: 'linux' })).toEqual(['/x/fish', '-l']);
  });
  it('Windows は PowerShell。-l は付けない', () => {
    expect(shellTabCommand({ env: { SHELL: '/usr/bin/bash' }, platform: 'win32' })).toEqual(['powershell.exe', '-NoLogo']);
    expect(shellTabCommand({ shell: 'pwsh.exe', env: {}, platform: 'win32' })).toEqual(['pwsh.exe', '-NoLogo']);
  });
  // シェルのタブも tmux サーバの環境を継ぐ。別のセッションの印を持ったシェルで claude を打つと、その claude は子のセッションと見なされる。
  it('外す変数は、macOS と Linux では env -u で外してからシェルを起動する', () => {
    expect(shellTabCommand({ env: { SHELL: '/bin/zsh' }, platform: 'darwin', unset: ['CLAUDECODE', 'HANGAR_PORT'] })).toEqual(['env', '-u', 'CLAUDECODE', '-u', 'HANGAR_PORT', '/bin/zsh', '-l']);
    expect(shellTabCommand({ env: { SHELL: '/bin/zsh' }, platform: 'darwin', unset: [] })).toEqual(['/bin/zsh', '-l']);
  });
  // PowerShell の前に置ける env コマンドが無い。Windows のタブは外さない（claude の run は包みが外す）。
  it('Windows では外す変数を受けても、PowerShell をそのまま起動する', () => {
    expect(shellTabCommand({ env: {}, platform: 'win32', unset: ['CLAUDECODE'] })).toEqual(['powershell.exe', '-NoLogo']);
  });
});
