import { describe, expect, it } from 'vitest';
import type { PeerChatAsk } from '@agent-hangar/shared';
import { createPeerAnswerer, type AnswerPane } from './answer.ts';
import { EDIT_NARROW_SPACES, EDIT_OUTSIDE, EDIT_RELATIVE, EDIT_SUBDIR, NOTEBOOK_EDIT, READ_OUTSIDE, WRITE_NARROW_TRUNCATED, WRITE_NEW, WRITE_OVERWRITE } from './fileDialogs.fixtures.ts';
import { readPermissionHook } from '../../provider/claude-code/hooks/permission.ts';
import { ChatView, pendingAskFrom, UNANSWERABLE_RECHECK_MS } from './hostView.ts';
import { REAL_MANY_MULTI_TAB1 } from './questionDialogs.real.fixtures.ts';
import { MCP_WITH_ARGS } from './mcpDialogs.fixtures.ts';
import { AGENT_BASH_SENSITIVE, AGENT_EDIT, AGENT_LAUNCH_ESCALATED, AGENT_READ_NAS, AGENT_READ_PAGES_QUEUED, AGENT_READ_REPORT_HINT, BG_AGENT_BASH, BG_AGENT_BASH_ESCALATED, TEAM_AGENT_BASH } from './sourceDialogs.fixtures.ts';
import type { HostSession } from './hostTypes.ts';
import { currentPendingAsk, peerAskId } from './tail.ts';
import { createHash } from 'node:crypto';
import { MANY_Q1, MANY_Q2, MANY_SUBMIT, MANY_TAB1, MANY_TAB2, SHORT_QUESTION_MAC } from './questionDialogs.fixtures.ts';

const session = (over: Partial<HostSession> = {}): HostSession => ({ provider: 'claude-code', live: 'waiting', aside: false, waitingFor: 'permission', permission: null, activity: null, cwd: '/p', lock: false, newerElsewhere: false, remoteOnly: false, takenOver: false, ...over });
const RULE = '╌'.repeat(44);

describe('ChatView.recordAnswer', () => {
  it('同じ確認の記録は 1 つ。この PC の記録が先に入っても、後から答えた PC の記録で置き換え、同じ uuid の項目を 2 つ出さない', () => {
    const SELF = { deviceId: 'pc-a', deviceName: 'Win' };
    const MAC = { deviceId: 'pc-b', deviceName: 'Mac' };
    const view = new ChatView({
      now: () => 1000, sleep: async () => undefined, recheckMs: 1000,
      session: () => null, run: () => null, pane: () => null,
      tail: { readTranscript: () => null }, queued: () => [], self: () => SELF, hostId: 'h',
    });
    const item = { uuid: 'u1@ask:A', at: 1, kind: 'permission' as const, text: 'run', ask: { askId: 'A', kind: 'permission' as const, options: [{ key: '1', label: 'Yes' }], multi: false, allowText: false } };
    view.recordAnswer('s1', item, SELF, '');
    view.recordAnswer('s1', item, MAC, 'Yes');
    const items = view.build('s1', 'pc-b', null).state.items.filter((i) => i.ask?.askId === 'A');
    expect(items).toHaveLength(1);
    expect(items[0]!.ask!.answered).toMatchObject({ by: MAC, label: 'Yes' });
  });
});

describe('ChatView.answeredAsk は会話ごと', () => {
  it('同じ askId の確認でも、別の会話で答えた記録は、この会話では答え済みにならない', () => {
    const MAC = { deviceId: 'pc-b', deviceName: 'Mac' };
    const view = new ChatView({
      now: () => 1000, sleep: async () => undefined, recheckMs: 1000,
      session: () => null, run: () => null, pane: () => null,
      tail: { readTranscript: () => null }, queued: () => [], self: () => MAC, hostId: 'h',
    });
    const item = { uuid: 'u1@ask:A', at: 1, kind: 'permission' as const, text: 'run', ask: { askId: 'A', kind: 'permission' as const, options: [{ key: '1', label: 'Yes' }], multi: false, allowText: false } };
    view.recordAnswer('s1', item, MAC, 'Yes');
    expect(view.answeredAsk('s1', 'A')).toBe(true);
    expect(view.answeredAsk('s2', 'A')).toBe(false);
    view.recordAnswer('s2', item, MAC, 'Yes');
    expect(view.answeredAsk('s1', 'A')).toBe(true);
    expect(view.answeredAsk('s2', 'A')).toBe(true);
  });
});

describe('pendingAskFrom', () => {
  it('問いが複数ありタブの中が複数選択の確認（Windows の実機）も、答えられる確認にする', () => {
    const a = pendingAskFrom(session({ waitingFor: 'question' }), REAL_MANY_MULTI_TAB1)!;
    expect(a).toMatchObject({ kind: 'question', question: '果物はどれ？', multi: true, allowText: true, step: { index: 1, total: 2 } });
    expect(a.options.map((o) => o.label)).toEqual(['りんご', 'みかん', 'ぶどう']);
    expect(a.answerable).toBeUndefined();
  });

  it('長い問いが縦線で折り返す、タブの中の複数選択の確認（2026-11-25 に答えられなかった画面の形。文は差し替えた）も、答えられる確認にする', () => {
    const screen = [
      '─'.repeat(120),
      '←  ☐ 進める  ☐ 順番  ✔ Submit  →',
      '',
      '│ 案のどれを進めますか？ 1〜3 は手元の作業だけで済みます（1 と 2',
      '│ は一覧と表を作る作業で、外の仕組みには触りません）。',
      '',
      '❯ 1. [ ] 1 明日の作業の準備',
      '         明日の朝までに、…',
      '  2. [ ] 2 申込みの段取り',
      '  3. [ ] 3 年の額の表',
      '  4. [ ] 5 止まりの原因',
      '  5. [ ] Type something',
      '     Next',
      '─'.repeat(120),
      '  6. Chat about this',
      '',
      'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
      '',
    ].join('\n');
    const a = pendingAskFrom(session({ waitingFor: 'question' }), screen)!;
    expect(a.question).toBe('案のどれを進めますか？ 1〜3 は手元の作業だけで済みます（1 と 2 は一覧と表を作る作業で、外の仕組みには触りません）。');
    expect(a.multi).toBe(true);
    expect(a.options).toHaveLength(4);
    expect(a.answerable).toBeUndefined();
  });

  const perm = [' Bash command', ' mock desc', RULE, ' ls -la', RULE, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n');

  it('許可は、画面の行の文を label にし、番号を key にする', () => {
    const a = pendingAskFrom(session({ permission: { tool: 'Bash', input: 'ls -la', description: 'd' } }), perm)!;
    expect(a).toMatchObject({ kind: 'permission', tool: 'Bash', input: 'ls -la', multi: false, allowText: false });
    expect(a.options).toEqual([{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]);
  });

  it('登録に許可の中身が無ければ、罫線に挟まれた文字を input にしてツールは付けない', () => {
    const a = pendingAskFrom(session(), perm)!;
    expect(a.tool).toBeUndefined();
    expect(a.input).toBe('ls -la');
  });

  it('画面に確認が無ければ null', () => {
    expect(pendingAskFrom(session(), '● done\n\n❯ \n')).toBeNull();
  });

  it('質問は問いの文を input にし、Type something は自由入力、Chat about this は選択肢に出さない', () => {
    const screen = [' ☐ Choice', 'Which one?', '❯ 1. Alpha', '     Alpha (description)', '  2. Beta', '     Beta (description)', '  3. Type something.', '──────────', '  4. Chat about this', 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
    const a = pendingAskFrom(session({ waitingFor: 'question', activity: { tool: 'AskUserQuestion', summary: '', question: 'Which one?' } }), screen)!;
    expect(a).toMatchObject({ kind: 'question', tool: 'AskUserQuestion', input: 'Which one?', multi: false, allowText: true });
    expect(a.options.map((o) => o.label)).toEqual(['Alpha', 'Beta']);
  });
});

describe('pendingAskFrom: 問いが複数ある質問', () => {
  // 登録の問い（hook と本文）は、いつも 1 問目の文である。
  const asking = session({ waitingFor: 'question', activity: { tool: 'AskUserQuestion', summary: '', question: MANY_Q1 } });

  it('1 タブ目は 1 問目の文と 1/2 で、答えられる', () => {
    const a = pendingAskFrom(asking, MANY_TAB1)!;
    expect(a).toMatchObject({ kind: 'question', input: MANY_Q1, question: MANY_Q1, step: { index: 1, total: 2 }, allowText: true });
    expect(a.answerable).toBeUndefined();
    expect(a.options.map((o) => o.label)).toEqual(['使う', '使わない']);
  });

  it('2 タブ目は、登録の問いが 1 問目のままでも、画面の 2 問目の文と 2/2 にする', () => {
    const a = pendingAskFrom(asking, MANY_TAB2)!;
    expect(a).toMatchObject({ input: MANY_Q2, question: MANY_Q2, step: { index: 2, total: 2 } });
    expect(a.answerable).toBeUndefined();
    expect(a.options.map((o) => o.label)).toEqual(['今夜まとめて', '少しずつ']);
  });

  it('最後の確認のタブは、submit の印を付けた確認にする（自動では押さない）', () => {
    const a = pendingAskFrom(asking, MANY_SUBMIT)!;
    expect(a).toMatchObject({ input: 'Ready to submit your answers?', step: { index: 2, total: 2, submit: true }, allowText: false });
    expect(a.answerable).toBeUndefined();
    expect(a.options.map((o) => o.label)).toEqual(['Submit answers', 'Cancel']);
  });

  it('askId はタブが進むと変わる', () => {
    const ids = [MANY_TAB1, MANY_TAB2, MANY_SUBMIT].map((s) => peerAskId(pendingAskFrom(asking, s)!, 'toolu_1'));
    expect(new Set(ids).size).toBe(3);
    // 同じタブなら同じ。
    expect(peerAskId(pendingAskFrom(asking, MANY_TAB2)!, 'toolu_1')).toBe(ids[1]);
  });

  it('問いが 1 つの確認は step を付けず、askId も今までと同じ形', () => {
    const one = session({ waitingFor: 'question', activity: { tool: 'AskUserQuestion', summary: '', question: 'どちらにしますか' } });
    const a = pendingAskFrom(one, SHORT_QUESTION_MAC)!;
    expect(a.step).toBeUndefined();
    expect(peerAskId(a, 'toolu_1')).toBe(createHash('sha256').update(JSON.stringify(['question', 'toolu_1', 'AskUserQuestion', 'どちらにしますか'])).digest('hex').slice(0, 24));
  });
});

describe('pendingAskFrom: ファイルのツールの確認', () => {
  const CWD = 'C:\\Users\\dev\\work\\proj';
  const at = (over: Partial<HostSession> = {}) => session({ cwd: CWD, ...over });
  const hookPayload = (tool: string, input: Record<string, unknown>) => ({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: tool, tool_input: input });
  const permissionOf = (tool: string, input: Record<string, unknown>) => readPermissionHook(hookPayload(tool, input))!.ask;

  // 本物の hook の入力の形（tool_input）。
  // Edit は file_path、old_string、new_string、replace_all。
  // Write は file_path と content。
  // NotebookEdit は notebook_path。
  // Read は file_path。
  const CASES: { name: string; screen: string; tool: string; input: Record<string, unknown>; path: string }[] = [
    { name: 'Edit（cwd の中）', screen: EDIT_RELATIVE, tool: 'Edit', input: { file_path: `${CWD}\\a.txt`, old_string: 'beta', new_string: 'BETA', replace_all: false }, path: `${CWD}\\a.txt` },
    { name: 'Edit（下の階層）', screen: EDIT_SUBDIR, tool: 'Edit', input: { file_path: `${CWD}\\sub\\m.txt`, old_string: 'two', new_string: 'TWO' }, path: `${CWD}\\sub\\m.txt` },
    { name: 'Edit（cwd の外）', screen: EDIT_OUTSIDE, tool: 'Edit', input: { file_path: 'C:\\Users\\dev\\work\\outside.txt', old_string: 'x2', new_string: 'X2' }, path: 'C:\\Users\\dev\\work\\outside.txt' },
    { name: 'Write（新規）', screen: WRITE_NEW, tool: 'Write', input: { file_path: `${CWD}\\sub\\new1.txt`, content: 'hello\n' }, path: `${CWD}\\sub\\new1.txt` },
    { name: 'Write（上書き）', screen: WRITE_OVERWRITE, tool: 'Write', input: { file_path: `${CWD}\\a.txt`, content: 'one\ntwo' }, path: `${CWD}\\a.txt` },
    { name: 'NotebookEdit', screen: NOTEBOOK_EDIT, tool: 'NotebookEdit', input: { notebook_path: `${CWD}\\nb.ipynb`, cell_id: 'c1', new_source: 'print(2)', edit_mode: 'replace' }, path: `${CWD}\\nb.ipynb` },
    { name: 'Read（cwd の外）', screen: READ_OUTSIDE, tool: 'Read', input: { file_path: 'C:\\Users\\dev\\work\\outside.txt' }, path: 'C:\\Users\\dev\\work\\outside.txt' },
    { name: 'Edit（空白を含むパス）', screen: EDIT_NARROW_SPACES, tool: 'Edit', input: { file_path: `${CWD}\\long dir name with spaces\\deeper level folder\\some file name.txt`, old_string: 'k2', new_string: 'K2' }, path: `${CWD}\\long dir name with spaces\\deeper level folder\\some file name.txt` },
    { name: 'Write（左が切れたパス）', screen: WRITE_NARROW_TRUNCATED, tool: 'Write', input: { file_path: `${CWD}\\long dir name with spaces\\deeper level folder\\an even longer file name for the wrapping test of this dialog.txt`, content: 'hi' }, path: `${CWD}\\long dir name with spaces\\deeper level folder\\an even longer file name for the wrapping test of this dialog.txt` },
  ];

  for (const c of CASES) {
    it(`${c.name}: hook の入力は素のパスで、そのまま ask の tool と input になる`, () => {
      const perm = permissionOf(c.tool, c.input);
      expect(perm).toMatchObject({ tool: c.tool, input: c.path });
      expect(pendingAskFrom(at({ permission: perm }), c.screen)).toMatchObject({ kind: 'permission', tool: c.tool, input: c.path });
    });

    it(`${c.name}: 作った ask は、同じ画面の答えとして通る（組み立てと照合の往復）`, async () => {
      const p = pendingAskFrom(at({ permission: permissionOf(c.tool, c.input) }), c.screen)!;
      const ask = { askId: 'x', ...p } as PeerChatAsk;
      const yes = ask.options.find((o) => o.label === 'Yes')!;
      let closed = false;
      const pane: AnswerPane = { capture: () => (closed ? '● done\n' : c.screen), sendKey: () => {}, sendText: () => { closed = true; } };
      const r = await createPeerAnswerer({ pane: () => pane, cwd: () => CWD, sleep: async () => {} }).answerAsk('r', ask, [yes.key]);
      expect(r).toEqual({ ok: true, label: 'Yes' });
    });

    it(`${c.name}: hook の許可が無ければ、画面から tool と input を組まず、画面の枠の文字で答える`, async () => {
      const p = pendingAskFrom(at(), c.screen)!;
      expect(p.kind).toBe('permission');
      expect(p.tool).toBeUndefined();
      expect(p.input).toBeUndefined();
      expect(p.screen).toBeTruthy();
      const ask = { askId: 'x', ...p } as PeerChatAsk;
      const yes = ask.options.find((o) => o.label === 'Yes')!;
      const sent: string[] = [];
      const pane: AnswerPane = { capture: () => (sent.length > 0 ? '● done\n' : c.screen), sendKey: () => {}, sendText: (t) => { sent.push(t); } };
      const r = await createPeerAnswerer({ pane: () => pane, cwd: () => CWD, sleep: async () => {} }).answerAsk('r', ask, [yes.key]);
      expect(r).toEqual({ ok: true, label: 'Yes' });
      expect(sent).toEqual([yes.key]);
    });
  }

  it('hook の許可のツールと画面の題が合わなければ、答えられない', async () => {
    const perm = permissionOf('Bash', { command: 'ls' });
    const p = pendingAskFrom(at({ permission: perm }), EDIT_SUBDIR)!;
    const sent: string[] = [];
    const pane: AnswerPane = { capture: () => EDIT_SUBDIR, sendKey: () => {}, sendText: (t) => { sent.push(t); } };
    const r = await createPeerAnswerer({ pane: () => pane, cwd: () => CWD, sleep: async () => {} }).answerAsk('r', { askId: 'x', ...p } as PeerChatAsk, ['1']);
    expect(r).toEqual({ ok: false, reason: 'ask-mismatch' });
    expect(sent).toEqual([]);
  });
});

describe('ChatView.observe: 拠り所なしから tool_use ありへの askId の変化', () => {
  const SELF = { deviceId: 'pc-a', deviceName: 'Win' };
  const permScreen = [' Bash command', ' mock desc', RULE, ' ls -la', RULE, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n');
  const jl = (o: Record<string, unknown>): string => JSON.stringify({ isSidechain: false, timestamp: '2026-01-01T00:00:00.000Z', ...o });
  const userL = jl({ type: 'user', uuid: 'u-user', message: { role: 'user', content: 'run it' } });
  const asstL = jl({ type: 'assistant', uuid: 'u-asst', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }] } });
  const useL = jl({ type: 'assistant', uuid: 'u-use', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls -la' } }] } });

  function make() {
    const w = { lines: [userL, asstL], live: 'waiting' as 'waiting' | 'busy', screen: permScreen };
    const view = new ChatView({
      now: () => 1000, sleep: async () => undefined, recheckMs: 1000,
      session: () => session({ live: w.live, permission: { tool: 'Bash', input: 'ls -la', description: 'd' } }),
      run: () => ({ tmuxName: 't' }),
      pane: () => ({ capture: () => w.screen, captureStyled: async () => null, sendKey: () => undefined, sendText: () => undefined }),
      tail: { readTranscript: () => ({ key: String(w.lines.length), read: () => Buffer.from(w.lines.join('\n') + '\n') }) },
      queued: () => [], self: () => SELF, hostId: 'h',
    });
    return { w, view };
  }
  const asks = (view: ChatView) => view.build('s1', 'pc-b', null).state.items.filter((i) => i.ask);

  it('askId が変わっても確認は 1 件のまま、answered は付かない（最後の項目も確認）', () => {
    const { w, view } = make();
    const first = asks(view);
    expect(first).toHaveLength(1);
    const oldId = first[0]!.ask!.askId;
    // tool_use が書かれて、拠り所が見つかる。
    w.lines.push(useL);
    view.poke('s1');
    const st = view.build('s1', 'pc-b', null).state;
    const cards = st.items.filter((i) => i.ask);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.ask!.askId).not.toBe(oldId);
    expect(cards[0]!.ask!.answered).toBeUndefined();
    expect(st.items.at(-1)!.ask).toBeDefined();
    // もう一度見ても同じ。
    expect(asks(view)).toHaveLength(1);
    expect(asks(view)[0]!.ask!.answered).toBeUndefined();
  });

  it('live が waiting を抜けたあとにだけ、この PC で答えた記録が付く', () => {
    const { w, view } = make();
    asks(view);
    w.lines.push(useL);
    expect(asks(view)[0]!.ask!.answered).toBeUndefined();
    w.live = 'busy';
    w.screen = '● Bash(ls)\n  ⎿  Running…\n';
    view.poke('s1');
    const cards = asks(view);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.ask!.answered).toMatchObject({ by: SELF, label: '' });
  });

  it('askId が変わったことを覚え、古い askId を今の確認へ読み替える。覚えの無い askId は読み替えない', () => {
    const { w, view } = make();
    const oldId = asks(view)[0]!.ask!.askId;
    w.lines.push(useL);
    view.observe('s1');
    const cur = view.currentAsk('s1')!;
    expect(cur.askId).not.toBe(oldId);
    expect(view.resolveAskId(oldId, cur.askId)).toBe(cur.askId);
    expect(view.resolveAskId(cur.askId, cur.askId)).toBe(cur.askId);
    expect(view.resolveAskId('unrelated', cur.askId)).toBe('unrelated');
  });

  it('同じ命令の 2 回目の確認は言い換えにしない。1 件目はこの PC の記録になり、1 件目の askId は 2 件目に読み替えない', () => {
    const { w, view } = make();
    const a0 = asks(view)[0]!.ask!.askId;
    // 1 枚目はこの PC で答えられ（結果が載る）、同じ命令の 2 枚目が観察の間に出た（登録はずっと waiting のまま）。
    const resultL = jl({ type: 'user', uuid: 'u-res', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: false }] } });
    const use2L = jl({ type: 'assistant', uuid: 'u-use2', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'ls -la' } }] } });
    w.lines.push(useL, resultL, use2L);
    view.poke('s1');
    const cards = asks(view);
    const a2 = cards.find((c) => !c.ask!.answered)!.ask!.askId;
    expect(a2).not.toBe(a0);
    expect(cards.find((c) => c.ask!.askId === a0)?.ask?.answered).toMatchObject({ by: SELF, label: '' });
    expect(view.answeredAsk('s1', a0)).toBe(true);
    expect(view.resolveAskId(a0, a2)).toBe(a0);
    expect(cards.find((c) => c.ask!.askId === a2)!.ask!.replaces).toBeUndefined();
  });

  it('tool_use より先に返答の文が載って確認の位置がずれても、言い換えとして読み替え、古い確認をこの PC の記録にしない', () => {
    const { w, view } = make();
    const oldId = asks(view)[0]!.ask!.askId;
    // hook が先に到着して確認が出たあと、確認を呼ぶ前の一言と tool_use がまとめて載る。確認の直前の項目は u-asst から u-say に変わる。
    const sayL = jl({ type: 'assistant', uuid: 'u-say', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'これから聞きます' }] } });
    w.lines.push(sayL, useL);
    view.poke('s1');
    const cards = asks(view);
    expect(cards).toHaveLength(1);
    const cur = view.currentAsk('s1')!;
    expect(cards[0]!.ask!.askId).toBe(cur.askId);
    expect(cards[0]!.ask!.answered).toBeUndefined();
    expect(view.answeredAsk('s1', oldId)).toBe(false);
    expect(view.resolveAskId(oldId, cur.askId)).toBe(cur.askId);
    // 見る側が古い確認を外せるよう、今の確認に言い換え前の askId を添える。
    expect(cards[0]!.ask!.replaces).toBe(oldId);
  });

  it('言い換えの覚えは 64 件まで。古いものから忘れる', () => {
    const { view } = make();
    const remember = (view as unknown as { rememberRekey(a: string, b: string): void }).rememberRekey.bind(view);
    for (let i = 0; i < 65; i++) remember(`old${i}`, `new${i}`);
    expect(view.resolveAskId('old0', 'new0')).toBe('old0');
    expect(view.resolveAskId('old1', 'new1')).toBe('new1');
    expect(view.resolveAskId('old64', 'new64')).toBe('new64');
  });
});

describe('pendingAskFrom: 元の PC で答えられない確認の印（answerable）', () => {
  const SOLID = '─'.repeat(44);
  const DASH = '╌'.repeat(44);
  const proceed = [' Do you want to proceed?', ' ❯ 1. Yes', "   2. Yes, and don't ask again for hangar - notify_user commands", '   3. No', ' Esc to cancel'];
  const mcp = [SOLID, ' Tool use', DASH, ' hangar - notify_user(title: "done") (MCP)', DASH, ...proceed].join('\n');
  const bash = [SOLID, ' Bash command', DASH, ' ls -la', DASH, ...proceed].join('\n');
  const hookBash = { tool: 'Bash', input: 'ls -la', description: null };
  const hookMcp = { tool: 'mcp__hangar__notify_user', input: '{"title":"done"}', description: null };

  it('実機の形でない MCP の確認は、hook の許可があっても false（画面の本体が input と合わない）', () => {
    expect(pendingAskFrom(session({ permission: hookMcp }), mcp)!.answerable).toBe(false);
  });

  it('MCP のツールの確認は、hook の許可が無ければ画面の枠の文字で見せる（実機の画面の照合は mcpDialogs.test.ts）', () => {
    for (const screen of [mcp, MCP_WITH_ARGS]) {
      const a = pendingAskFrom(session(), screen)!;
      expect(a.answerable).toBeUndefined();
      expect(a.screen).toBeTruthy();
    }
  });

  it('MCP のツールの確認は、hook の許可のツールが画面と合えば印を付けない', () => {
    expect(pendingAskFrom(session({ permission: { tool: 'mcp__probe__set_turn_intent', input: '', description: null } }), MCP_WITH_ARGS)!.answerable).toBeUndefined();
  });

  it('Bash command の確認は、hook の有無によらず印を付けない', () => {
    expect(pendingAskFrom(session(), bash)!.answerable).toBeUndefined();
    expect(pendingAskFrom(session({ permission: hookBash }), bash)!.answerable).toBeUndefined();
  });

  it('質問は印を付けない', () => {
    const screen = [' ☐ Choice', 'Which one?', '❯ 1. Alpha', '  2. Beta', '  3. Type something.', '──────────', '  4. Chat about this', 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
    const a = pendingAskFrom(session({ waitingFor: 'question', activity: { tool: 'AskUserQuestion', summary: '', question: 'Which one?' } }), screen)!;
    expect(a.answerable).toBeUndefined();
  });

  it('hook のあるファイルの確認は印を付けず、hook の無いファイルの確認は画面の枠の文字で見せる', () => {
    const cwd = 'C:\\Users\\dev\\work\\proj';
    const hook = { tool: 'Write', input: `${cwd}\\sub\\new1.txt`, description: null };
    expect(pendingAskFrom(session({ cwd, permission: hook }), WRITE_NEW)!.answerable).toBeUndefined();
    expect(pendingAskFrom(session({ cwd }), WRITE_NEW)!.screen).toBeTruthy();
  });
});

describe('確認の印は tail の ask まで運ばれる', () => {
  it('answerable が false の PeerPendingAsk は PeerChatAsk に false で載り、印の無い確認には欄が出ない', () => {
    const run = (answerable?: false) => {
      const pending = { kind: 'permission' as const, tool: 'Bash', input: 'ls', options: [{ key: '1', label: 'Yes' }], multi: false, allowText: false, ...(answerable === undefined ? {} : { answerable }) };
      return currentPendingAsk('s1', { readTranscript: () => null, pendingAsk: () => pending });
    };
    expect(run(false)).toMatchObject({ answerable: false });
    expect('answerable' in run()!).toBe(false);
  });
});

describe('ChatView: 答えられない印の取り直し', () => {
  const SOLID = '─'.repeat(44);
  const DASH = '╌'.repeat(44);
  const proceed = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'];
  const full = [SOLID, ' Bash command', DASH, ' ls -la', DASH, ...proceed].join('\n');
  // hook が先に届き、画面がまだ描き途中（罫線が 2 本そろっていない）。
  const partial = [SOLID, ' Bash command', DASH, ' ls -la', ...proceed].join('\n');
  const hook = { tool: 'Bash', input: 'ls -la', description: null };

  function make() {
    const w = { now: 1000, screen: partial, captures: 0 };
    const view = new ChatView({
      now: () => w.now, sleep: async () => undefined, recheckMs: 1000,
      session: () => session({ permission: hook }),
      run: () => ({ tmuxName: 't' }),
      pane: () => ({ capture: () => { w.captures++; return w.screen; }, captureStyled: async () => null, sendKey: () => undefined, sendText: () => undefined }),
      tail: { readTranscript: () => null },
      queued: () => [], self: () => ({ deviceId: 'pc-a', deviceName: 'Win' }), hostId: 'h',
    });
    return { w, view };
  }

  it('描き途中で false になっても、画面が整えば 2 秒後の取得で取り消される', () => {
    const { w, view } = make();
    expect(view.pendingAsk('s1', false)!.answerable).toBe(false);
    w.screen = full;
    w.now += UNANSWERABLE_RECHECK_MS;
    expect(view.pendingAsk('s1', false)!.answerable).toBeUndefined();
    // 答えられる確認は覚えに入り、画面を取り直さない。
    const n = w.captures;
    w.now += UNANSWERABLE_RECHECK_MS * 5;
    view.pendingAsk('s1', false);
    expect(w.captures).toBe(n);
  });

  it('false の確認の取り直しは 2 秒に 1 回まで（何度取得しても capture は増えない）', () => {
    const { w, view } = make();
    view.pendingAsk('s1', false);
    expect(w.captures).toBe(1);
    for (let i = 0; i < 10; i++) { w.now += 100; view.pendingAsk('s1', false); }
    expect(w.captures).toBe(1);
    w.now += UNANSWERABLE_RECHECK_MS;
    view.pendingAsk('s1', false);
    expect(w.captures).toBe(2);
  });

  it('印が変わると確認の uuid が変わり、after の続きとして流し直される', () => {
    const { w, view } = make();
    const first = view.build('s1', 'pc-b', null).state.items.at(-1)!;
    expect(first.ask!.answerable).toBe(false);
    const askId = first.ask!.askId;
    w.screen = full;
    w.now += UNANSWERABLE_RECHECK_MS;
    const next = view.build('s1', 'pc-b', first.uuid).state.items;
    expect(next).toHaveLength(1);
    expect(next[0]!.ask).toMatchObject({ askId });
    expect(next[0]!.ask!.answerable).toBeUndefined();
  });

  describe('transcript の base がある形', () => {
    const userL = JSON.stringify({ type: 'user', uuid: 'b1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'go' } });
    function makeBase() {
      const w = { now: 1000, screen: partial, live: 'waiting' as 'waiting' | 'busy' };
      const view = new ChatView({
        now: () => w.now, sleep: async () => undefined, recheckMs: 1000,
        session: () => session({ live: w.live, permission: hook }),
        run: () => ({ tmuxName: 't' }),
        pane: () => ({ capture: () => w.screen, captureStyled: async () => null, sendKey: () => undefined, sendText: () => undefined }),
        tail: { readTranscript: () => ({ key: 'k', read: () => Buffer.from(userL + '\n') }) },
        queued: () => [], self: () => ({ deviceId: 'pc-a', deviceName: 'Win' }), hostId: 'h',
      });
      return { w, view };
    }
    const lastAsk = (view: ChatView, after: string | null) => view.build('s1', 'pc-b', after).state.items.filter((i) => i.ask);

    it('false から true へ、after に ! 付きの uuid を渡しても取りこぼさず 1 件流れ直す', () => {
      const { w, view } = makeBase();
      const first = lastAsk(view, null);
      expect(first).toHaveLength(1);
      expect(first[0]!.uuid).toMatch(/^b1@ask:.+!$/);
      w.screen = full;
      w.now += UNANSWERABLE_RECHECK_MS;
      const next = lastAsk(view, first[0]!.uuid);
      expect(next).toHaveLength(1);
      expect(next[0]!.uuid).toBe(first[0]!.uuid.slice(0, -1));
      // 受け取った後の after には繰り返さない。
      expect(lastAsk(view, next[0]!.uuid)).toHaveLength(0);
    });

    it('true から false へも 1 件流れ直す', () => {
      const { w, view } = makeBase();
      w.screen = full;
      const first = lastAsk(view, null);
      expect(first[0]!.ask!.answerable).toBeUndefined();
      w.screen = partial;
      w.now += UNANSWERABLE_RECHECK_MS;
      view.poke('s1');
      const next = lastAsk(view, first[0]!.uuid);
      expect(next).toHaveLength(1);
      expect(next[0]!.ask!.answerable).toBe(false);
    });

    it('確認が閉じた後に ! 付きの after が来ても、本文の位置は保たれ確認は出ない', () => {
      const { w, view } = makeBase();
      const first = lastAsk(view, null);
      w.live = 'busy';
      const st = view.build('s1', 'pc-b', first[0]!.uuid).state;
      expect(st.truncated).toBe(false);
      expect(st.items.filter((i) => i.ask && !i.ask.answered)).toHaveLength(0);
      expect(st.items.filter((i) => !i.ask)).toHaveLength(0);
    });
  });
});

describe('ChatView.build: 答えの記録は、呼んだ位置に並ぶ（transcript の後ろに足さない）', () => {
  const SELF = { deviceId: 'pc-a', deviceName: 'Win' };
  const MAC = { deviceId: 'pc-b', deviceName: 'Mac' };
  const permScreen = [' Bash command', ' mock desc', RULE, ' ls -la', RULE, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n');
  const jl = (o: Record<string, unknown>): string => JSON.stringify({ isSidechain: false, timestamp: '2026-01-01T00:00:00.000Z', ...o });
  const userL = jl({ type: 'user', uuid: 'u-user', message: { role: 'user', content: 'run it' } });
  const asstL = jl({ type: 'assistant', uuid: 'u-asst', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }] } });
  const useL = jl({ type: 'assistant', uuid: 'u-use', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls -la' } }] } });
  const resultL = jl({ type: 'user', uuid: 'u-res', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: false }] } });
  const finalL = jl({ type: 'assistant', uuid: 'u-42', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: '42' }] } });

  function make() {
    const w = { lines: [userL, asstL], live: 'waiting' as 'waiting' | 'busy', screen: permScreen };
    const view = new ChatView({
      now: () => 1000, sleep: async () => undefined, recheckMs: 1000,
      session: () => session({ live: w.live, permission: { tool: 'Bash', input: 'ls -la', description: 'd' } }),
      run: () => ({ tmuxName: 't' }),
      pane: () => ({ capture: () => w.screen, captureStyled: async () => null, sendKey: () => undefined, sendText: () => undefined }),
      tail: { readTranscript: () => ({ key: String(w.lines.length), read: () => Buffer.from(w.lines.join('\n') + '\n') }) },
      queued: () => [], self: () => SELF, hostId: 'h',
    });
    return { w, view };
  }
  type Rig = ReturnType<typeof make>;
  const keys = (view: ChatView, after: string | null = null): string[] => view.build('s1', 'pc-b', after).state.items.map((i) => (i.ask ? `ask:${i.ask.answered ? 'answered' : 'open'}` : i.text));
  const finish = (w: Rig['w'], view: Rig['view']): void => {
    w.lines.push(useL, resultL, finalL);
    w.live = 'busy';
    w.screen = '● Bash(ls)\n  ⎿  Running…\n';
    view.poke('s1');
  };
  const permItem = (uuid: string, askId: string, extra: Record<string, unknown> = {}) => ({ uuid, at: 1, kind: 'permission' as const, text: askId, ask: { askId, kind: 'permission' as const, options: [{ key: '1', label: 'Yes' }], multi: false, allowText: false, ...extra } });

  it('この PC で答えた確認は、あとの返答（42）より前に並ぶ', () => {
    const { w, view } = make();
    expect(keys(view)).toEqual(['run it', 'ok', 'ask:open']);
    finish(w, view);
    const order = keys(view);
    expect(order.indexOf('ask:answered')).toBe(2);
    expect(order.indexOf('ask:answered')).toBeLessThan(order.indexOf('42'));
    expect(order.filter((k) => k.startsWith('ask:'))).toHaveLength(1);
  });

  it('見る側がまだ確認を受け取っていない続き（after が確認の前）でも、確認は続きの先頭に出る', () => {
    const { w, view } = make();
    keys(view);
    finish(w, view);
    const order = keys(view, 'u-asst');
    expect(order[0]).toBe('ask:answered');
    expect(order.indexOf('42')).toBeGreaterThan(0);
  });

  it('確認を受け取った後の続き（after が確認の uuid）でも、答えの付いた確認は続きの先頭に出る（見る側が同じ位置に重ね書きする）', () => {
    const { w, view } = make();
    const cardUuid = view.build('s1', 'pc-b', null).state.items.at(-1)!.uuid;
    finish(w, view);
    const order = keys(view, cardUuid);
    expect(order[0]).toBe('ask:answered');
    expect(order.indexOf('42')).toBeGreaterThan(0);
  });

  it('askId が言い換わった確認（tool_use が後から載った）も、答えの記録が後から来て、呼んだ位置に並ぶ', () => {
    const { w, view } = make();
    const oldId = view.build('s1', 'pc-b', null).state.items.at(-1)!.ask!.askId;
    w.lines.push(useL);
    view.poke('s1');
    const mid = view.build('s1', 'pc-b', null).state.items;
    expect(mid.at(-1)!.ask!.askId).not.toBe(oldId);
    w.lines.push(resultL, finalL);
    w.live = 'busy';
    w.screen = '● done\n';
    view.poke('s1');
    const order = keys(view);
    expect(order.filter((k) => k.startsWith('ask:'))).toEqual(['ask:answered']);
    expect(order.indexOf('ask:answered')).toBeLessThan(order.indexOf('42'));
  });

  it('答えられない印（uuid の !）が付いた確認の記録も、呼んだ位置に並ぶ', () => {
    const { w, view } = make();
    w.live = 'busy';
    w.lines.push(useL, resultL, finalL);
    view.recordAnswer('s1', permItem('u-asst@ask:A!', 'A', { answerable: false }), MAC, 'Yes');
    const order = keys(view);
    expect(order).toHaveLength(5);
    expect(order.slice(0, 3)).toEqual(['run it', 'ok', 'ask:answered']);
    expect(order.at(-1)).toBe('42');
  });

  it('同じ位置の確認を 2 回答えたときは、答えた順のまま並ぶ', () => {
    const { w, view } = make();
    w.live = 'busy';
    w.lines.push(useL, resultL, finalL);
    view.recordAnswer('s1', permItem('u-asst@ask:A', 'A'), MAC, 'Yes');
    view.recordAnswer('s1', permItem('u-asst@ask:B', 'B'), MAC, 'Yes');
    const items = view.build('s1', 'pc-b', null).state.items;
    expect(items.map((i) => i.ask?.askId ?? i.text).slice(0, 4)).toEqual(['run it', 'ok', 'A', 'B']);
    expect(items.at(-1)!.text).toBe('42');
  });

  it('transcript に位置（直前の項目）が無い記録は、末尾に足す（続きの取得でも同じ）', () => {
    const { w, view } = make();
    w.live = 'busy';
    view.recordAnswer('s1', permItem('gone-base@ask:Z', 'Z'), MAC, 'Yes');
    expect(keys(view)).toEqual(['run it', 'ok', 'ask:answered']);
    expect(keys(view, 'u-asst')).toEqual(['ask:answered']);
  });

  const many = (w: Rig['w']): void => {
    for (let i = 0; i < 250; i++) w.lines.push(jl({ type: 'assistant', uuid: `u-x${i}`, message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: `x${i}` }] } }));
  };

  it('頭からの取得で古い項目を落としたとき、落とした範囲にある確認の記録は出さない。transcript に最初から無い位置の記録は末尾に出す', () => {
    const { w, view } = make();
    w.live = 'busy';
    many(w);
    view.recordAnswer('s1', permItem('u-asst@ask:A', 'A'), MAC, 'Yes');
    view.recordAnswer('s1', permItem('never-there@ask:B', 'B'), MAC, 'Yes');
    const st = view.build('s1', 'pc-b', null).state;
    expect(st.truncated).toBe(true);
    expect(st.items.filter((i) => i.ask).map((i) => i.ask!.askId)).toEqual(['B']);
    expect(st.items.at(-1)!.ask!.askId).toBe('B');
  });

  it('after が非 null で truncated のとき、落とした範囲の記録は出さず、after の位置の記録は先頭に、見る側がすでに持つ位置の記録は末尾に出す', () => {
    const { w, view } = make();
    w.live = 'busy';
    many(w);
    view.recordAnswer('s1', permItem('u-x5@ask:D', 'D'), MAC, 'Yes');
    view.recordAnswer('s1', permItem('u-asst@ask:A', 'A'), MAC, 'Yes');
    view.recordAnswer('s1', permItem('u-user@ask:E', 'E'), MAC, 'Yes');
    const st = view.build('s1', 'pc-b', 'u-asst').state;
    expect(st.truncated).toBe(true);
    const ids = st.items.filter((i) => i.ask).map((i) => i.ask!.askId);
    expect(ids).toEqual(['A', 'E']);
    expect(st.items[0]!.ask!.askId).toBe('A');
    expect(st.items.at(-1)!.ask!.askId).toBe('E');
  });
});

describe('ChatView: 画面から読めない確認の代わりに hook の確認', () => {
  const SELF = { deviceId: 'pc-a', deviceName: 'Win' };
  const card = { kind: 'permission' as const, tool: 'Write', input: '/w/a.txt', description: null, options: [{ key: 'allow', label: 'Yes' }, { key: 'deny', label: 'No' }], multi: false, allowText: false };
  const view = (screen: string, hookAsk: () => typeof card | null, permission = { tool: 'Write', input: '/w/a.txt', description: null as string | null }) => new ChatView({
    now: () => 1000, sleep: async () => undefined, recheckMs: 1000,
    session: () => session({ permission }), run: () => ({ tmuxName: 't' }),
    pane: () => ({ capture: () => screen, captureStyled: async () => screen, sendKey: () => {}, sendText: () => {} }),
    tail: { readTranscript: () => null }, queued: () => [], self: () => SELF, hostId: 'h', hookAsk,
  });

  it('画面が確認として読めないとき、hook の確認を出す（答えられる確認で、askId は同じ入力から決まる）', () => {
    const a = view('● done\n\n❯ \n', () => card).currentAsk('s1')!;
    expect(a).toMatchObject({ kind: 'permission', tool: 'Write', input: '/w/a.txt', options: [{ key: 'allow', label: 'Yes' }, { key: 'deny', label: 'No' }] });
    expect(a.answerable).toBeUndefined();
    expect(a.askId).toBe(peerAskId(card, ''));
  });

  it('画面の確認が読めて答えられるなら、画面の確認を使う（hook の確認は使わない）', () => {
    const screen = [' Bash command', ' d', RULE, ' ls', RULE, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n') + '\n';
    const v = view(screen, () => card, { tool: 'Bash', input: 'ls', description: null });
    expect(v.currentAsk('s1')).toMatchObject({ options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] });
  });

  it('hook の待ちが無ければ、確認を出さない', () => {
    expect(view('● done\n\n❯ \n', () => null).currentAsk('s1')).toBeNull();
  });
});

describe('ChatView: 画面の質問に hook の選択肢の説明を重ねる', () => {
  const SELF = { deviceId: 'pc-a', deviceName: 'Win' };
  const SCREEN = [' ☐ Pick', '', ' Which one?', '', ' ❯ 1. Alpha', '   2. Beta', '   3. Type something.', '', ' Enter to select · Esc to cancel'].join('\n') + '\n';
  const hook = {
    kind: 'question' as const, tool: 'AskUserQuestion', input: 'Which one?', question: 'Which one?', multi: false, allowText: true,
    options: [{ key: '1', label: 'Alpha', description: 'first' }, { key: '2', label: 'Gamma', description: 'no match' }],
  };
  const view = (hookAsk: () => typeof hook | null) => new ChatView({
    now: () => 1000, sleep: async () => undefined, recheckMs: 1000,
    session: () => session({ live: 'waiting', activity: { question: 'Which one?' } as HostSession['activity'] }), run: () => ({ tmuxName: 't' }),
    pane: () => ({ capture: () => SCREEN, captureStyled: async () => SCREEN, sendKey: () => {}, sendText: () => {} }),
    tail: { readTranscript: () => null }, queued: () => [], self: () => SELF, hostId: 'h', hookAsk,
  });

  it('label が一致する選択肢にだけ description を付け、askId は説明の有無で変わらない', () => {
    const withDesc = view(() => hook).pendingAsk('s1', true)!;
    const without = view(() => null).pendingAsk('s1', true)!;
    expect(withDesc.options.map((o) => o.description)).toEqual(['first', undefined]);
    expect(withDesc.options.map((o) => o.label)).toEqual(['Alpha', 'Beta']);
    expect('description' in withDesc.options[1]!).toBe(false);
    expect(view(() => hook).currentAsk('s1')!.askId).toBe(view(() => null).currentAsk('s1')!.askId);
    expect(without.options.every((o) => o.description === undefined)).toBe(true);
  });
});

describe('フォルダの信頼の確認（本文も登録も無い会話）', () => {
  const TRUST = ' Accessing workspace:\n\n D:\\workspace\\ops\n\n Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n';
  const make = (live: HostSession['live']) => new ChatView({
    now: () => 1000, sleep: async () => undefined, recheckMs: 1000,
    session: () => session({ live, permission: { tool: 'FolderTrust', input: 'D:\\workspace\\ops', description: null }, cwd: 'D:\\workspace\\ops' }),
    run: () => ({ tmuxName: 'hangar-x' }),
    pane: () => ({ capture: () => TRUST, sendKey: () => undefined, sendText: () => undefined, captureStyled: async () => null }),
    tail: { readTranscript: () => null }, queued: () => [], self: () => ({ deviceId: 'pc-a', deviceName: 'Win' }), hostId: 'h',
  });
  it('本文が無くても、確認の項目が items に載り、状態は waiting になる', () => {
    const view = make('waiting');
    const { state } = view.build('s1', 'pc-b', null);
    expect(state.status).toBe('waiting');
    const ask = state.items.at(-1)!.ask!;
    expect(ask).toMatchObject({ kind: 'permission', tool: 'FolderTrust', input: 'D:\\workspace\\ops' });
    expect(ask.options).toEqual([{ key: '1', label: 'Yes, I trust this folder' }, { key: '2', label: 'No, exit' }]);
    expect(view.currentAsk('s1')?.askId).toBe(ask.askId);
  });
  it('live が waiting でなければ（重ねが外れた）確認を出さない', () => {
    expect(make(null).build('s1', 'pc-b', null).state.items).toEqual([]);
  });
});

describe('子エージェントの許可（題に出どころが付き、hook が来ない）', () => {
  const screens = [
    { name: '裏の子エージェント（実機）', screen: BG_AGENT_BASH, command: 'touch ./probe-a.txt && echo done', no: '4' },
    { name: 'チームの担い手（Yes と No だけ）', screen: TEAM_AGENT_BASH, command: 'cd /d/work; git add studies && git commit -m "wing ratio"', no: '2' },
  ];
  for (const c of screens) {
    it(`${c.name}: hook が無くても、罫線の間の命令を input にして答えられる印のままにする`, () => {
      const a = pendingAskFrom(session(), c.screen)!;
      expect(a).toMatchObject({ kind: 'permission', input: c.command });
      expect(a.tool).toBeUndefined();
      expect(a.answerable).toBeUndefined();
    });

    it(`${c.name}: 親の古い hook の許可が残っていても、画面の命令を input にする`, () => {
      const a = pendingAskFrom(session({ permission: { tool: 'Bash', input: 'npm test', description: null } }), c.screen)!;
      expect(a.input).toBe(c.command);
      expect(a.answerable).toBeUndefined();
    });

    it(`${c.name}: 別の PC からの Yes と No を、画面の番号で打つ`, async () => {
      for (const [label, key] of [['Yes', '1'], ['No', c.no]] as const) {
        const p = pendingAskFrom(session(), c.screen)!;
        const ask = { askId: 'x', ...p } as PeerChatAsk;
        const opt = ask.options.find((o) => o.label === label)!;
        const sent: string[] = [];
        const pane: AnswerPane = { capture: () => (sent.length > 0 ? '● done\n' : c.screen), sendKey: () => {}, sendText: (t) => { sent.push(t); } };
        const r = await createPeerAnswerer({ pane: () => pane, cwd: () => '/p', sleep: async () => {} }).answerAsk('r', ask, [opt.key]);
        expect(r).toEqual({ ok: true, label });
        expect(sent).toEqual([key]);
      }
    });
  }

  const files = [
    { name: 'Read（NAS のパス）', screen: AGENT_READ_NAS, tool: 'Read', path: '\\\\nas\\share\\work\\pdfs\\3227_2015-07-22.pdf' },
    { name: 'Edit（相対のパス）', screen: AGENT_EDIT, tool: 'Edit', path: 'notes\\a.txt' },
    { name: 'Read（並びの数とページの範囲つき、実機）', screen: AGENT_READ_PAGES_QUEUED, tool: 'Read', path: '\\\\nas\\share\\work\\pdfs\\9252_2025-06-20_board.pdf' },
  ];
  for (const c of files) {
    it(`ファイルの確認 ${c.name}: hook が無くても、画面の題とパスで答えられる印のままにする`, () => {
      const a = pendingAskFrom(session(), c.screen)!;
      expect(a).toMatchObject({ kind: 'permission', tool: c.tool, input: c.path });
      expect(a.answerable).toBeUndefined();
    });

    it(`ファイルの確認 ${c.name}: 親の古い hook の許可が残っていても、画面の題とパスを使う`, () => {
      const a = pendingAskFrom(session({ permission: { tool: 'Bash', input: 'npm test', description: null } }), c.screen)!;
      expect(a).toMatchObject({ tool: c.tool, input: c.path });
      expect(a.answerable).toBeUndefined();
    });

    it(`ファイルの確認 ${c.name}: 別の PC からの Yes と No を、画面の番号で打つ`, async () => {
      for (const [label, key] of [['Yes', '1'], ['No', '2']] as const) {
        const p = pendingAskFrom(session(), c.screen)!;
        const ask = { askId: 'x', ...p } as PeerChatAsk;
        const opt = ask.options.find((o) => o.label === label)!;
        const sent: string[] = [];
        const pane: AnswerPane = { capture: () => (sent.length > 0 ? '● done\n' : c.screen), sendKey: () => {}, sendText: (t) => { sent.push(t); } };
        const r = await createPeerAnswerer({ pane: () => pane, cwd: () => '/p', sleep: async () => {} }).answerAsk('r', ask, [opt.key]);
        expect(r).toEqual({ ok: true, label });
        expect(sent).toEqual([key]);
      }
    });
  }

  it('出どころの付いた題でも、命令の確認でない題はツールを組まず、画面の枠の文字で見せる', () => {
    const screen = BG_AGENT_BASH.replace('Bash command · from the probe agent', 'Unknown tool · from the probe agent');
    const a = pendingAskFrom(session(), screen)!;
    expect(a.tool).toBeUndefined();
    expect(a.screen).toContain('Unknown tool · from the probe agent');
  });

  const answerWith = async (screen: string, label: string): Promise<{ r: unknown; sent: string[] }> => {
    const p = pendingAskFrom(session(), screen)!;
    const ask = { askId: 'x', ...p } as PeerChatAsk;
    const opt = ask.options.find((o) => o.label === label)!;
    const sent: string[] = [];
    const pane: AnswerPane = { capture: () => (sent.length > 0 ? '● done\n' : screen), sendKey: () => {}, sendText: (t) => { sent.push(t); } };
    const r = await createPeerAnswerer({ pane: () => pane, cwd: () => '/p', sleep: async () => {} }).answerAsk('r', ask, [opt.key]);
    return { r, sent };
  };

  it('子エージェントの Agent の起動（実機、auto mode の案内つき）: ツールは Agent、input は罫線の間の 1 行で、答えられる印のままにする', () => {
    const a = pendingAskFrom(session(), AGENT_LAUNCH_ESCALATED)!;
    expect(a).toMatchObject({ kind: 'permission', tool: 'Agent', input: 'Agent(probe F)' });
    expect(a.answerable).toBeUndefined();
  });

  it('子エージェントの Agent の起動: 別の PC からの Yes と No を、画面の番号で打つ', async () => {
    expect(await answerWith(AGENT_LAUNCH_ESCALATED, 'Yes')).toEqual({ r: { ok: true, label: 'Yes' }, sent: ['1'] });
    expect(await answerWith(AGENT_LAUNCH_ESCALATED, 'No')).toEqual({ r: { ok: true, label: 'No' }, sent: ['3'] });
  });

  it('子エージェントの命令の確認に auto mode の案内の塊が挟まっても、罫線の間の命令で答えられる', async () => {
    const a = pendingAskFrom(session(), BG_AGENT_BASH_ESCALATED)!;
    expect(a).toMatchObject({ kind: 'permission', input: 'touch ./probe-a.txt && echo done' });
    expect(a.answerable).toBeUndefined();
    expect(await answerWith(BG_AGENT_BASH_ESCALATED, 'Yes')).toEqual({ r: { ok: true, label: 'Yes' }, sent: ['1'] });
  });

  it('Tool use の題でも、罫線の間が Agent(…) の 1 行でなければ Agent として組まず、画面の枠の文字で見せる', () => {
    for (const body of [' Agent(a)\n Agent(b)', ' WebFetch(https://example.com)', ' Agent(probe F) && rm -rf /']) {
      const screen = AGENT_LAUNCH_ESCALATED.replace(' Agent(probe F)', body);
      const a = pendingAskFrom(session(), screen)!;
      expect(a.tool).toBeUndefined();
      expect(a.screen).toContain(body.split('\n')[0]!.trim());
    }
  });

  it('出どころの無い Tool use の Agent（親の確認、hook が来る）は、画面からツールを組まない', () => {
    const screen = AGENT_LAUNCH_ESCALATED.replace('Tool use · from the general-purpose agent', 'Tool use');
    const a = pendingAskFrom(session(), screen)!;
    expect(a.tool).toBeUndefined();
    expect(a.screen).toBeTruthy();
  });

  it('並びの数の付いた命令の確認も、題を命令の確認として読む', () => {
    const screen = BG_AGENT_BASH.replace('Bash command · from the probe agent', `Bash command · from the probe agent${' '.repeat(60)}2 of 3`);
    const a = pendingAskFrom(session(), screen)!;
    expect(a).toMatchObject({ input: 'touch ./probe-a.txt && echo done' });
    expect(a.answerable).toBeUndefined();
  });

  it('Read のパスから外すのはページの範囲の形だけで、ほかの後ろの文字はパスに残す', () => {
    const base = '\\\\nas\\share\\work\\pdfs\\9252_2025-06-20_board.pdf';
    for (const [tail, input] of [[' · pages 7', base], [' · pages all', `${base} · pages all`], [' · pages 1-4 · x', `${base} · pages 1-4 · x`]] as const) {
      const screen = AGENT_READ_PAGES_QUEUED.replace(' · pages 1-4)', `${tail})`);
      expect(pendingAskFrom(session(), screen)!.input).toBe(input);
    }
  });

  it('画面の枠の文字は、並びの数とカーソルの位置が変わっても同じで、本体が変われば変わる', () => {
    const screen = AGENT_LAUNCH_ESCALATED.replace(' Agent(probe F)', ' WebFetch(https://example.com)');
    const a = pendingAskFrom(session(), screen)!;
    expect(a.screen!.split('\n')[0]).toBe(' Tool use · from the general-purpose agent');
    expect(a.screen).not.toContain('❯');
    const queued = screen.replace(' Tool use · from the general-purpose agent', `${' Tool use · from the general-purpose agent'}${' '.repeat(50)}1 of 3`);
    const moved = screen.replace(' ❯ 1. Yes', '   1. Yes').replace('   3. No', ' ❯ 3. No');
    expect(pendingAskFrom(session(), queued)!.screen).toBe(a.screen);
    expect(pendingAskFrom(session(), moved)!.screen).toBe(a.screen);
    expect(pendingAskFrom(session(), screen.replace('example.com', 'example.org'))!.screen).not.toBe(a.screen);
  });

  const HINT = 'ctrl+x r to report unwanted prompt';
  const askPermission = { tool: 'AskUserQuestion', input: '', description: null };

  it('題の右端に報告の案内が付いた子エージェントの確認に、後ろで待つ親の質問の登録を当てない（実機）', async () => {
    const p = pendingAskFrom(session({ permission: askPermission }), AGENT_READ_REPORT_HINT)!;
    expect(p.answerable).toBeUndefined();
    expect(p.tool).toBeUndefined();
    expect(p.screen!.split('\n')[0]).toBe(' Read file · from the general-purpose agent');
    expect(p.screen).toContain('CATALOG.md');
    const sent: string[] = [];
    const pane: AnswerPane = { capture: () => (sent.length > 0 ? '● done\n' : AGENT_READ_REPORT_HINT), sendKey: () => {}, sendText: (t) => { sent.push(t); } };
    const r = await createPeerAnswerer({ pane: () => pane, cwd: () => '/p', sleep: async () => {} }).answerAsk('r', { askId: 'x', ...p } as PeerChatAsk, ['1']);
    expect(r).toMatchObject({ ok: true });
    expect(sent).toEqual(['1']);
  });

  it('許可の理由の塊が挟まって本体を読めない子エージェントの確認にも、親の登録を当てず、画面の枠の文字で答えさせる（実機）', async () => {
    for (const permission of [askPermission, { tool: 'Bash', input: 'npm test', description: null }, null]) {
      const p = pendingAskFrom(session({ permission }), AGENT_BASH_SENSITIVE)!;
      expect(p.answerable).toBeUndefined();
      expect(p.tool).toBeUndefined();
      expect(p.screen!.split('\n')[0]).toBe(' Bash command · from the worker agent');
      // 許可を求める理由も見せる。
      expect(p.screen).toContain('is a sensitive file.');
      const sent: string[] = [];
      const pane: AnswerPane = { capture: () => (sent.length > 0 ? '● done\n' : AGENT_BASH_SENSITIVE), sendKey: () => {}, sendText: (t) => { sent.push(t); } };
      const r = await createPeerAnswerer({ pane: () => pane, cwd: () => '/p', sleep: async () => {} }).answerAsk('r', { askId: 'x', ...p } as PeerChatAsk, ['2']);
      expect(r).toMatchObject({ ok: true, label: 'No' });
      expect(sent).toEqual(['2']);
    }
  });

  it('報告の案内は、並びの数とどちらの順で並んでも題と枠の文字から除く', () => {
    const title = ' Bash command · from the probe agent';
    const plain = pendingAskFrom(session(), BG_AGENT_BASH)!;
    for (const right of [HINT, `1 of 3  ${HINT}`, `${HINT}  1 of 3`]) {
      const p = pendingAskFrom(session({ permission: askPermission }), BG_AGENT_BASH.replace(title, `${title}${' '.repeat(20)}${right}`))!;
      expect(p).toEqual(plain);
    }
    const base = pendingAskFrom(session(), AGENT_READ_REPORT_HINT)!;
    expect(pendingAskFrom(session(), AGENT_READ_REPORT_HINT.replace(HINT, `1 of 3  ${HINT}`))!.screen).toBe(base.screen);
  });

  it('題の右端に知らない案内が付いても、ツールの確認に質問の登録を当てず、画面の枠の文字で見せる', () => {
    const p = pendingAskFrom(session({ permission: askPermission }), AGENT_READ_REPORT_HINT.replace(HINT, 'some new hint'))!;
    expect(p.answerable).toBeUndefined();
    expect(p.tool).toBeUndefined();
    expect(p.screen).toContain('CATALOG.md');
  });

  it('画面の枠の文字で見せた確認は、カーソルが動いた画面にも答え、本体が変わった画面には何も打たない', async () => {
    const screen = AGENT_LAUNCH_ESCALATED.replace(' Agent(probe F)', ' WebFetch(https://example.com)');
    const ask = { askId: 'x', ...pendingAskFrom(session(), screen)! } as PeerChatAsk;
    const run = async (shown: string) => {
      const sent: string[] = [];
      const pane: AnswerPane = { capture: () => (sent.length > 0 ? '● done\n' : shown), sendKey: () => {}, sendText: (t) => { sent.push(t); } };
      const r = await createPeerAnswerer({ pane: () => pane, cwd: () => '/p', sleep: async () => {} }).answerAsk('r', ask, ['3']);
      return { r, sent };
    };
    expect(await run(screen.replace(' ❯ 1. Yes', '   1. Yes').replace('   3. No', ' ❯ 3. No'))).toEqual({ r: { ok: true, label: 'No' }, sent: ['3'] });
    expect(await run(screen.replace('example.com', 'example.org'))).toEqual({ r: { ok: false, reason: 'ask-mismatch' }, sent: [] });
  });

  it('hook の許可が届いている確認は、読み取れなくても画面の枠の文字で見せない（描き途中の読み違いがあるため）', () => {
    const screen = AGENT_LAUNCH_ESCALATED.replace(' Tool use · from the general-purpose agent', ' Unknown tool');
    const a = pendingAskFrom(session({ permission: { tool: 'Bash', input: 'ls', description: null } }), screen)!;
    expect(a.screen).toBeUndefined();
    expect(a.answerable).toBe(false);
  });

  it('auto mode の案内でない縦線の行が罫線と問いの間に挟まれば、本体を読まない', () => {
    const screen = AGENT_LAUNCH_ESCALATED.replace(' │ Auto mode needs your confirmation for this tool.', ' │ Anything else here.');
    const a = pendingAskFrom(session(), screen)!;
    expect(a.tool).toBeUndefined();
    expect(a.screen).toContain('Anything else here.');
  });
});
