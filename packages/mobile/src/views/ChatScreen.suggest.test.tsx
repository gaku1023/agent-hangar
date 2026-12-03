// @vitest-environment jsdom
import type { PeerChatCommand, PeerChatItem, PeerChatOp, PeerChatReply, PeerChatState } from '@agent-hangar/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatError } from '../chat.ts';
import { at1, makeKey } from '../test/fixtures.ts';
import { ChatScreen, type ChatTarget } from './ChatScreen.tsx';

afterEach(cleanup);

const pairing = { url: 'https://hangar.example.workers.dev', token: 't', deviceId: 'phone-1' };
const target = (o: Partial<ChatTarget> = {}): ChatTarget => ({ sessionId: 's-1', deviceId: 'pc-1', deviceName: 'Mac', projectName: 'alpha', title: '会話の題', input: true, ...o });
const as = (uuid: string, text: string): PeerChatItem => ({ uuid, at: 1, kind: 'assistant', text });
const state = (o: Partial<PeerChatState> = {}): PeerChatState => ({ sessionId: 's-1', status: 'idle', items: [as('a1', 'x')], queued: [], cursor: 'a1', truncated: false, ...o });

// 宿主の答えは新しい会話の欄と同じ PromptCommandDto。kind の無い古い PC の答えは、組み込みをコマンド、それ以外をスキルに分ける。
const COMMANDS: PeerChatCommand[] = [
  { name: 'commit', description: '変更をコミットする', argumentHint: null, source: 'user', uses: 3, kind: 'skill' },
  { name: 'code-review', description: '差分を見直す', argumentHint: null, source: 'plugin', uses: 1 },
  { name: 'help', description: '使い方', argumentHint: null, source: 'builtin', uses: 0 },
  { name: 'deploy', description: '配備する', argumentHint: null, source: 'project', uses: 0, kind: 'command' },
];
const FILES = [
  { path: 'README.md', changed: true },
  { path: 'docs/design.md', changed: false },
];

function fake(on: (op: PeerChatOp) => PeerChatReply | Promise<PeerChatReply>, st: PeerChatState = state()) {
  const ops: PeerChatOp[] = [];
  const call = vi.fn(async (op: PeerChatOp) => {
    ops.push(op);
    if (op.t === 'tail') {
      await new Promise((r) => setTimeout(r, 5));
      return { ok: true as const, state: st };
    }
    return on(op);
  });
  return { call, ops };
}

const answers = (op: PeerChatOp): PeerChatReply => (op.t === 'commands' ? { ok: true, commands: COMMANDS } : op.t === 'files' ? { ok: true, files: FILES } : { ok: true });

async function show(f: ReturnType<typeof fake>, t: ChatTarget = target()) {
  const key = at1(await makeKey());
  render(<ChatScreen target={t} pairing={pairing} phoneKey={key} onClose={vi.fn()} onUnpaired={vi.fn()} deps={{ call: (op) => f.call(op), gapMs: 10 }} />);
  await screen.findByText('x');
  return screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement;
}

const type = (box: HTMLTextAreaElement, value: string): void => {
  fireEvent.change(box, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
  box.setSelectionRange(value.length, value.length);
  fireEvent.select(box);
};

describe('ChatScreen の / と @ の候補（段 3、試作の案 C）', () => {
  it('入力欄にフォーカスがある間だけ、/ と @ のキーの段を出す', async () => {
    const box = await show(fake(answers));
    expect(screen.queryByRole('button', { name: 'スキルとコマンド' })).toBeNull();
    fireEvent.focus(box);
    expect(screen.getByRole('button', { name: 'スキルとコマンド' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'ファイル' })).toBeTruthy();
    fireEvent.blur(box);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'スキルとコマンド' })).toBeNull());
  });

  it('/ のキーで欄に / を入れ、commands を頼んで候補を出す。押すと /名前 と空白を入れる', async () => {
    const f = fake(answers);
    const box = await show(f);
    fireEvent.focus(box);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'スキルとコマンド' })));
    expect(box.value).toBe('/');
    const list = await screen.findByRole('region', { name: '候補' });
    expect(within(list).getByText('変更をコミットする')).toBeTruthy();
    expect(f.ops.filter((o) => o.t === 'commands')).toHaveLength(1);
    fireEvent.click(within(list).getByText('変更をコミットする'));
    expect(box.value).toBe('/commit ');
  });

  it('候補をスキルとコマンドに分ける。kind の無い古い PC の答えは、組み込みをコマンド、それ以外をスキルにする', async () => {
    const box = await show(fake(answers));
    fireEvent.focus(box);
    type(box, '/');
    const list = await screen.findByRole('region', { name: '候補' });
    const skills = within(list).getByRole('group', { name: 'スキル' });
    const commands = within(list).getByRole('group', { name: 'コマンド' });
    expect(within(skills).getByText('変更をコミットする')).toBeTruthy();
    expect(within(skills).getByText('差分を見直す')).toBeTruthy();
    expect(within(commands).getByText('使い方')).toBeTruthy();
    expect(within(commands).getByText('配備する')).toBeTruthy();
  });

  it('/co と打つと合うものだけを出し、commands は同じページで 1 回だけ頼む', async () => {
    const f = fake(answers);
    const box = await show(f);
    fireEvent.focus(box);
    type(box, '/co');
    const list = await screen.findByRole('region', { name: '候補' });
    expect(within(list).getByText('変更をコミットする')).toBeTruthy();
    expect(within(list).queryByText('使い方')).toBeNull();
    type(box, '');
    type(box, 'まず /');
    await screen.findByText('使い方');
    expect(f.ops.filter((o) => o.t === 'commands')).toHaveLength(1);
  });

  it('@d と打つと files を頼み、押すと @パス と空白を入れる', async () => {
    const f = fake(answers);
    const box = await show(f);
    fireEvent.focus(box);
    type(box, '見て @d');
    const row = await screen.findByText('docs/', {}, { timeout: 2000 });
    expect(f.ops.find((o) => o.t === 'files')).toEqual({ t: 'files', query: 'd' });
    fireEvent.click(row);
    expect(box.value).toBe('見て @docs/design.md ');
  });

  it('Codex の会話は / のキーを出さず、/ を打っても候補を出さない。@ は出す', async () => {
    const f = fake(answers);
    const box = await show(f, target({ agent: 'codex' }));
    fireEvent.focus(box);
    expect(screen.queryByRole('button', { name: 'スキルとコマンド' })).toBeNull();
    expect(screen.getByRole('button', { name: 'ファイル' })).toBeTruthy();
    type(box, '/re');
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('region', { name: '候補' })).toBeNull();
    expect(f.ops.some((o) => o.t === 'commands')).toBe(false);
  });

  it('PC が応答しなければ理由と「もう一度」を出し、押すと頼み直す', async () => {
    let n = 0;
    const f = fake((op): PeerChatReply => {
      if (op.t !== 'commands') return { ok: true };
      n += 1;
      if (n === 1) throw new ChatError('pc-offline', 409);
      return { ok: true, commands: COMMANDS };
    });
    const box = await show(f);
    fireEvent.focus(box);
    type(box, '/');
    expect(await screen.findByText('PC が応答しません')).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'もう一度' })));
    expect(await screen.findByText('変更をコミットする')).toBeTruthy();
  });

  it('PC が断ったら「候補を取得できませんでした」', async () => {
    const box = await show(fake((op) => (op.t === 'files' ? { ok: false, reason: 'session-unknown' } : { ok: true })));
    fireEvent.focus(box);
    type(box, '@');
    expect(await screen.findByText('候補を取得できませんでした', {}, { timeout: 2000 })).toBeTruthy();
  });

  it('再開できない止まった会話では、キーの段を出さない', async () => {
    const box = await show(fake(answers, state({ status: 'stopped' })), target({ launch: false }));
    fireEvent.focus(box);
    expect(screen.queryByRole('button', { name: 'ファイル' })).toBeNull();
  });
});
