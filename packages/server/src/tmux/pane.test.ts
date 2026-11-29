import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { paneOpsFor, psmuxPaneOps, tmuxPaneOps } from './pane.ts';
import { Tmux } from './tmux.ts';

let cwd: string;
beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-pane-')); });
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

/** 呼ばれた引数を記録する偽の tmux。本物は起動しない。 */
function recording(reply: (args: string[]) => { status: number; stdout?: string; stderr?: string } = () => ({ status: 0 })) {
  const calls: string[][] = [];
  const tmux = new Tmux({ tmuxPath: 'tmux', platform: 'linux', exec: (_file, args) => { calls.push(args); const r = reply(args); return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }; } });
  return { panes: tmuxPaneOps(tmux), calls };
}

describe('tmuxPaneOps（tmux 不要）', () => {
  it('open は切り離したセッションを作り、状態の行を消す', () => {
    const { panes, calls } = recording();
    panes.open({ name: 'hangar-a', cwd, command: ['sh', '-l'], env: { K: 'v' } });
    expect(calls[0]).toEqual(['new-session', '-d', '-s', 'hangar-a', '-c', cwd, '-x', '120', '-y', '40', '-e', 'K=v', '--', 'sh', '-l']);
    expect(calls[1]).toEqual(['set-option', '-t', '=hangar-a:', 'status', 'off']);
    expect(calls).toHaveLength(2);
  });

  it('open は作れなかったら投げ、状態の行には触らない', () => {
    const { panes, calls } = recording(() => ({ status: 1, stderr: 'duplicate session: hangar-a\n' }));
    expect(() => panes.open({ name: 'hangar-a', cwd, command: ['sh'] })).toThrow('duplicate session');
    expect(calls).toHaveLength(1);
  });

  it('close と capture は名前の完全一致で当てる', () => {
    const { panes, calls } = recording(() => ({ status: 0, stdout: 'a\r\nb\n' }));
    panes.close('hangar-a');
    expect(panes.capture('hangar-a')).toBe('a\nb\n');
    expect(calls).toEqual([['kill-session', '-t', '=hangar-a'], ['capture-pane', '-p', '-t', '=hangar-a:']]);
  });

  it('captureUnwrapped は折り返しをつないで読み（-J）、幅は返さない', async () => {
    const { panes, calls } = recording(() => ({ status: 0, stdout: 'a\r\nb\n' }));
    expect(await panes.captureUnwrapped!('hangar-a')).toEqual({ text: 'a\nb\n', width: null });
    expect(calls).toEqual([['capture-pane', '-p', '-J', '-t', '=hangar-a:']]);
  });

  it('captureStyled は色と属性を残して読む（-e）。入力欄の薄字と打った字を見分けるのに使う', async () => {
    const { panes, calls } = recording(() => ({ status: 0, stdout: '\x1b[2mTry\x1b[0m\r\n' }));
    expect(await panes.captureStyled!('hangar-a')).toBe('\x1b[2mTry\x1b[0m\n');
    expect(calls).toEqual([['capture-pane', '-p', '-e', '-t', '=hangar-a:']]);
  });

  it('captureStyled は読めなかったとき null を返す', async () => {
    const { panes } = recording(() => ({ status: 1, stderr: "can't find session: hangar-a\n" }));
    expect(await panes.captureStyled!('hangar-a')).toBeNull();
  });

  it('list は名前の一覧を返し、観測できなかったときは null を返す', () => {
    expect(recording(() => ({ status: 0, stdout: 'hangar-a\nhangar-a-t1\n' })).panes.list()).toEqual(['hangar-a', 'hangar-a-t1']);
    expect(recording(() => ({ status: 1, stderr: 'no server running on /x\n' })).panes.list()).toEqual([]);
    expect(recording(() => ({ status: 1, stderr: 'lost server\n' })).panes.list()).toBeNull();
  });

  it('sendText は文字として送り、sendKey はキーの名前で送る', () => {
    const { panes, calls } = recording();
    panes.sendText('hangar-a', '{');
    panes.sendKey('hangar-a', 'ctrl+o');
    expect(calls).toEqual([['send-keys', '-t', '=hangar-a:', '-l', '{'], ['send-keys', '-t', '=hangar-a:', 'C-o']]);
  });

  // peer chat が許可の確認に答え、走っているターンを止めるのに使う。
  // Escape は 1 回の send-keys で 1 つだけ送る。
  it('sendKey は escape と down を tmux のキー名（Escape、Down）で 1 回だけ送る', () => {
    const { panes, calls } = recording();
    panes.sendKey('hangar-a', 'escape');
    panes.sendKey('hangar-a', 'down');
    expect(calls).toEqual([['send-keys', '-t', '=hangar-a:', 'Escape'], ['send-keys', '-t', '=hangar-a:', 'Down']]);
  });

  it('prepareForOutsideTerminals は、サーバが動いていなければ何も入れない', () => {
    const { panes, calls } = recording(() => ({ status: 1, stderr: 'no server running\n' }));
    panes.prepareForOutsideTerminals();
    expect(calls).toEqual([['show-options', '-s', '-v', 'copy-command']]);
  });
});

/** 呼ばれた引数を記録する偽の psmux。Windows のつもりで組む。 */
function recordingPsmux(reply: (args: string[]) => { status: number; stdout?: string; stderr?: string } = () => ({ status: 0 })) {
  const calls: string[][] = [];
  const tmux = new Tmux({ tmuxPath: 'psmux.exe', socketName: 'ns', platform: 'win32', exec: (_file, args) => { calls.push(args); const r = reply(args); return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }; } });
  return { panes: psmuxPaneOps(tmux), calls };
}

describe('psmuxPaneOps（psmux 不要）', () => {
  it('open は名前空間付きで切り離したセッションを作り、状態の行を消す', () => {
    const { panes, calls } = recordingPsmux();
    panes.open({ name: 'hangar-a', cwd, command: ['node.exe', 'wrap.js'], env: { HANGAR_NOTE: '日本語の値' } });
    expect(calls[0]).toEqual(['-L', 'ns', 'new-session', '-d', '-s', 'hangar-a', '-c', cwd, '-x', '120', '-y', '40', '-e', 'HANGAR_NOTE=日本語の値', '--', 'node.exe', 'wrap.js']);
    expect(calls[1]).toEqual(['-L', 'ns', 'set-option', '-t', '=hangar-a:', 'status', 'off']);
    expect(calls).toHaveLength(2);
  });

  it('close は名指しで止め、サーバごとは落とさない', () => {
    const { panes, calls } = recordingPsmux();
    panes.close('hangar-a');
    expect(calls).toEqual([['-L', 'ns', 'kill-session', '-t', '=hangar-a']]);
    expect(calls.flat()).not.toContain('kill-server');
  });

  it('prepareForOutsideTerminals は psmux を一切呼ばない（macOS の端末向けの調整は要らない）', () => {
    // サーバが動いていて、どの設定も欠けている状態でも、何も入れない。
    const { panes, calls } = recordingPsmux(() => ({ status: 0, stdout: 'off\n' }));
    panes.prepareForOutsideTerminals();
    expect(calls).toEqual([]);
  });

  it('list と capture と sendText と sendKey は tmux と同じ口で当てる', () => {
    const { panes, calls } = recordingPsmux(() => ({ status: 0, stdout: 'hangar-a\r\nhangar-a-t1\r\n' }));
    expect(panes.list()).toEqual(['hangar-a', 'hangar-a-t1']);
    expect(panes.capture('hangar-a')).toBe('hangar-a\nhangar-a-t1\n');
    panes.sendText('hangar-a', '{q} 日本語');
    panes.sendKey('hangar-a', 'ctrl+o');
    expect(calls.slice(2)).toEqual([
      ['-L', 'ns', 'send-keys', '-t', '=hangar-a:', '-l', '{q} 日本語'],
      ['-L', 'ns', 'send-keys', '-t', '=hangar-a:', 'C-o'],
    ]);
  });

  it('sendKey の escape と down は tmux と同じキー名で送る', () => {
    const { panes, calls } = recordingPsmux();
    panes.sendKey('hangar-a', 'escape');
    panes.sendKey('hangar-a', 'down');
    expect(calls).toEqual([['-L', 'ns', 'send-keys', '-t', '=hangar-a:', 'Escape'], ['-L', 'ns', 'send-keys', '-t', '=hangar-a:', 'Down']]);
  });

  // psmux 3.3.8 は -J を受けて 0 で終わるが、つながない。0 で終わるので断られたとは見分けられず、-J の画面を信じると URL が割れたまま読み取れない。
  it('captureUnwrapped は -J を付けずに読み、折り返したままの画面にペインの幅を添える', async () => {
    const { panes, calls } = recordingPsmux((args) => (args.includes('display-message') ? { status: 0, stdout: '80\r\n' } : { status: 0, stdout: 'b\r\n' }));
    const plain = ['-L', 'ns', 'capture-pane', '-p', '-t', '=hangar-a:'];
    const width = ['-L', 'ns', 'display-message', '-p', '-t', '=hangar-a:', '#{pane_width}'];
    expect(await panes.captureUnwrapped!('hangar-a')).toEqual({ text: 'b\n', width: 80 });
    expect(await panes.captureUnwrapped!('hangar-a')).toEqual({ text: 'b\n', width: 80 });
    expect(calls).toEqual([plain, width, plain, width]);
  });

  it('captureUnwrapped は画面そのものが読めなければ空の画面を、幅を読めなければ null を返す', async () => {
    const gone = recordingPsmux(() => ({ status: 1, stderr: "can't find session\n" }));
    expect(await gone.panes.captureUnwrapped!('hangar-a')).toEqual({ text: '', width: null });
    const noWidth = recordingPsmux((args) => (args.includes('display-message') ? { status: 1, stderr: 'unknown command\n' } : { status: 0, stdout: 'b\n' }));
    expect(await noWidth.panes.captureUnwrapped!('hangar-a')).toEqual({ text: 'b\n', width: null });
  });

  it('list は観測できなかったとき null を返す（空の一覧とは別）', () => {
    expect(recordingPsmux(() => ({ status: 1, stderr: 'connection refused\n' })).panes.list()).toBeNull();
  });
});

describe('paneOpsFor', () => {
  it('Windows では psmux 用、それ以外では tmux 用の口を選ぶ', () => {
    const exec = () => ({ status: 0, stdout: 'off\n', stderr: '' });
    for (const [platform, outside] of [['win32', false], ['darwin', true], ['linux', true]] as const) {
      const calls: string[][] = [];
      const tmux = new Tmux({ tmuxPath: 'mux', platform, exec: (f, a) => { calls.push(a); return exec(); } });
      paneOpsFor(tmux, platform).prepareForOutsideTerminals();
      // tmux 用の口は、外の端末の設定を確かめに行く。psmux 用は行かない。
      expect(calls.length > 0, platform).toBe(outside);
    }
  });
});
