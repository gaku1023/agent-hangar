import { describe, expect, it } from 'vitest';
import type { PeerChatAsk } from '@agent-hangar/shared';
import { createPeerAnswerer, parseDialog, type AnswerPane } from './answer.ts';
import { pendingAskFrom } from './hostView.ts';
import type { HostSession } from './hostTypes.ts';
import { readPermissionHook } from '../../provider/claude-code/hooks/permission.ts';
import { MCP_ARG_BLOCK, MCP_LONG_DESCRIPTION, MCP_NO_ARGS, MCP_WITH_ARGS } from './mcpDialogs.fixtures.ts';

// MCP のツールの許可の確認（2.1.332 の実機の画面）に、元の PC の hangar が答えられるか。
// 2026-11-30 の実物：Windows の会話の mcp__hangar__set_turn_intent の確認が answerable: false になり、統括も画面も答えられなかった。
// hook の入力（inputOf）は text などの引数を拾わず空になり、画面の本体も「About …」の説明に挟まれて読めなかった。

const session = (over: Partial<HostSession> = {}): HostSession => ({ provider: 'claude-code', live: 'waiting', aside: false, waitingFor: 'permission', permission: null, activity: null, cwd: '/p', lock: false, newerElsewhere: false, remoteOnly: false, takenOver: false, ...over });
const hook = (tool: string, input: Record<string, unknown>) => readPermissionHook({ hook_event_name: 'PermissionRequest', session_id: 's', tool_name: tool, tool_input: input })!.ask;

describe('parseDialog: MCP のツールの確認', () => {
  it('引数のある確認から、サーバー、ツールの表示名、罫線の間の引数を読む', () => {
    const d = parseDialog(MCP_WITH_ARGS)!;
    expect(d.kind).toBe('permission');
    expect(d.mcp).toEqual({ server: 'probe', name: 'Set Turn Intent', args: 'text: "hello world"' });
  });

  it('引数の無い確認（罫線が出ない）は、引数を空にする', () => {
    const d = parseDialog(MCP_NO_ARGS)!;
    expect(d.kind).toBe('permission');
    expect(d.mcp).toEqual({ server: 'probe', name: 'List Things', args: '' });
  });
});

describe('pendingAskFrom: MCP のツールの確認', () => {
  it('hook の許可があれば答えられ、input は画面の引数にする（hook の入力は text を拾わず空）', () => {
    const perm = hook('mcp__probe__set_turn_intent', { text: 'hello world' });
    expect(perm.input).toBe('');
    const p = pendingAskFrom(session({ permission: perm }), MCP_WITH_ARGS)!;
    expect(p).toMatchObject({ kind: 'permission', tool: 'mcp__probe__set_turn_intent', input: 'text: "hello world"' });
    expect(p.answerable).toBeUndefined();
  });

  it('hook の入力が引数の 1 つ（query など）でも、画面の引数で照合して答えられる', () => {
    const perm = hook('mcp__probe__set_turn_intent', { query: 'x' });
    expect(perm.input).toBe('x');
    expect(pendingAskFrom(session({ permission: perm }), MCP_WITH_ARGS)!.answerable).toBeUndefined();
  });

  it('引数の無いツールも答えられる', () => {
    const p = pendingAskFrom(session({ permission: hook('mcp__probe__list_things', {}) }), MCP_NO_ARGS)!;
    expect(p.tool).toBe('mcp__probe__list_things');
    expect(p.answerable).toBeUndefined();
  });

  it('hook のツールが画面のツールと違えば答えない（同じサーバーの別のツール、別のサーバーの同じ名前）', () => {
    expect(pendingAskFrom(session({ permission: hook('mcp__probe__list_things', {}) }), MCP_WITH_ARGS)!.answerable).toBe(false);
    expect(pendingAskFrom(session({ permission: hook('mcp__other__set_turn_intent', {}) }), MCP_WITH_ARGS)!.answerable).toBe(false);
    expect(pendingAskFrom(session({ permission: hook('mcp__probe__set_turn', {}) }), MCP_WITH_ARGS)!.answerable).toBe(false);
  });

  it('MCP でないツールの hook では答えない', () => {
    expect(pendingAskFrom(session({ permission: hook('Bash', { command: 'text: "hello world"' }) }), MCP_WITH_ARGS)!.answerable).toBe(false);
  });

  it('hook の許可が無ければ、ツールを組まず、画面の枠の文字で答える（画面の表示名からツールの名前は戻せない）', () => {
    for (const screen of [MCP_WITH_ARGS, MCP_NO_ARGS]) {
      const a = pendingAskFrom(session(), screen)!;
      expect(a.tool).toBeUndefined();
      expect(a.answerable).toBeUndefined();
      expect(a.screen).toBeTruthy();
    }
  });

  it('作った ask は、同じ画面の答えとして通る（組み立てと照合の往復）', async () => {
    for (const [tool, screen] of [['mcp__probe__set_turn_intent', MCP_WITH_ARGS], ['mcp__probe__list_things', MCP_NO_ARGS]] as const) {
      const p = pendingAskFrom(session({ permission: hook(tool, { text: 'hello world' }) }), screen)!;
      const ask = { askId: 'x', ...p } as PeerChatAsk;
      const yes = ask.options.find((o) => o.label === 'Yes')!;
      const sent: string[] = [];
      const pane: AnswerPane = { capture: () => (sent.length ? '● done\n' : screen), sendKey: (k) => { sent.push(k); }, sendText: (t) => { sent.push(t); } };
      const r = await createPeerAnswerer({ pane: () => pane, sleep: async () => {} }).answerAsk('r', ask, [yes.key]);
      expect(r).toEqual({ ok: true, label: 'Yes' });
    }
  });

  it('hook の待ちがあれば、画面と照合した印（screenChecked）を付けて hook で答え、キーは打たない', async () => {
    const p = pendingAskFrom(session({ permission: hook('mcp__probe__set_turn_intent', { text: 'hello world' }) }), MCP_WITH_ARGS)!;
    const ask = { askId: 'x', ...p } as PeerChatAsk;
    const decided: unknown[] = [];
    let delivered = false;
    const keys: string[] = [];
    const pane: AnswerPane = { capture: () => (delivered ? '● done\n' : MCP_WITH_ARGS), sendKey: (k) => { keys.push(k); }, sendText: (t) => { keys.push(t); } };
    const r = await createPeerAnswerer({
      pane: () => pane, sleep: async () => {},
      hook: { decide: (_r, a) => { decided.push(a); delivered = true; return { id: 'h1' }; }, delivered: () => delivered, withdraw: () => {} },
    }).answerAsk('r', ask, ['1']);
    expect(r).toEqual({ ok: true, label: 'Yes' });
    expect(decided).toMatchObject([{ tool: 'mcp__probe__set_turn_intent', screenChecked: true }]);
    expect(keys).toEqual([]);
  });
});

describe('MCP のツールの確認：hangar の会話の実機の形（2026-11-30）', () => {
  it('説明が長く「(ctrl+o to expand description)」の行が出ても読み、答えられる', async () => {
    expect(parseDialog(MCP_LONG_DESCRIPTION)!.mcp).toEqual({ server: 'hangar', name: 'Get Usage', args: '' });
    const p = pendingAskFrom(session({ permission: hook('mcp__hangar__get_usage', {}) }), MCP_LONG_DESCRIPTION)!;
    expect(p.answerable).toBeUndefined();
    const sent: string[] = [];
    const pane: AnswerPane = { capture: () => (sent.length ? '● done\n' : MCP_LONG_DESCRIPTION), sendKey: (k) => { sent.push(k); }, sendText: (t) => { sent.push(t); } };
    expect(await createPeerAnswerer({ pane: () => pane, sleep: async () => {} }).answerAsk('r', { askId: 'x', ...p } as PeerChatAsk, ['1'])).toEqual({ ok: true, label: 'Yes' });
  });

  it('縦線つきの引数の塊も、画面の引数として読み、答えられる', () => {
    expect(parseDialog(MCP_ARG_BLOCK)!.mcp).toMatchObject({ server: 'hangar', name: 'Set Turn Intent' });
    expect(parseDialog(MCP_ARG_BLOCK)!.mcp!.args).toContain('確かめ用に');
    expect(pendingAskFrom(session({ permission: hook('mcp__hangar__set_turn_intent', { text: 'x' }) }), MCP_ARG_BLOCK)!.answerable).toBeUndefined();
  });

  it('説明の下の行が決まった案内でなければ読まない（説明の後に知らない行が挟まる）', () => {
    const odd = MCP_LONG_DESCRIPTION.replace(' (ctrl+o to expand description)', ' something else');
    expect(parseDialog(odd)!.mcp).toBeNull();
  });
});
