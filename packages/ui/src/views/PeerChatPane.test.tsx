import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { translator, type PeerChatItem, type PeerChatQueued, type SessionDto, type UiAction } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { presentPeerChat, type PeerChatView } from '../presenters/peerChat.ts';
import { initialStore } from '../store/store.ts';
import { emptySlice, type PeerChatSlice } from '../store/peerChat.ts';
import { LanguageRoot } from './primitives/language.tsx';
import { PromptAssistContext, NO_ASSIST, type PromptAssist } from './primitives/promptAssist.ts';
import { PeerChatPane } from './PeerChatPane.tsx';
import { sessionDto } from '../test/sessionDto.ts';

const ja = translator('ja');
const MAC = { deviceId: 'd-mac', deviceName: 'Mac' };
const stats = { turns: 3, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: 0 };
const SESSION = sessionDto({ name: 'x', cwd: '/w', startedAt: 1, lastActivityAt: 1, lastTurnAt: 1, hasTranscript: true, stats, lock: { deviceId: 'd-mac', deviceName: 'Mac', runId: 'r', heartbeatAt: 1, stale: false } }) as unknown as SessionDto;
const user = (uuid: string, text: string, from?: typeof MAC): PeerChatItem => ({ uuid, at: 1, kind: 'user', text, ...(from ? { from } : {}) });
const ai = (uuid: string, text: string): PeerChatItem => ({ uuid, at: 2, kind: 'assistant', text });
const ask = (answered = false, over: Partial<NonNullable<PeerChatItem['ask']>> = {}): PeerChatItem => ({
  uuid: 'k1', at: 4, kind: 'permission', text: 'git push origin fix',
  ask: { askId: 'ask-1', kind: 'permission', tool: 'Bash', input: 'git push origin fix', options: [{ key: '1', label: '許可' }, { key: '2', label: '拒否' }], multi: false, allowText: false, ...over, ...(answered ? { answered: { by: MAC, label: 'Yes', at: 9 } } : {}) },
});
const queued = (queueId: string, text: string, deviceId = 'me'): PeerChatQueued => ({ queueId, from: { deviceId, deviceName: 'Win' }, text, images: 0, at: 5, state: 'waiting' });

function viewOf(slice: Partial<PeerChatSlice>): PeerChatView {
  const st = initialStore();
  st.device = { id: 'me', name: 'Win' };
  st.sessions = { s1: SESSION };
  st.peerChat = { s1: { ...emptySlice('v1'), phase: 'live', device: MAC, status: 'idle', ...slice } };
  return presentPeerChat(st, 's1', ja)!;
}
function mount(view: PeerChatView, assist: PromptAssist = NO_ASSIST) {
  const actions: UiAction[] = [];
  const tree = (v: PeerChatView) => (
    <LanguageRoot language="ja"><PromptAssistContext.Provider value={assist}><ActionRoot onAction={(a) => actions.push(a)}><PeerChatPane view={v} /></ActionRoot></PromptAssistContext.Provider></LanguageRoot>
  );
  const r = render(tree(view));
  return { actions, ...r, update: (v: PeerChatView) => r.rerender(tree(v)) };
}
const box = () => screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text, selectionStart: text.length } });

describe('PeerChatPane の状態ごとの描き分け', () => {
  it('アイドルは「送る」。打って Enter で送り、欄が空になる（Shift+Enter は改行）', () => {
    const { actions } = mount(viewOf({ status: 'idle', items: [ai('a1', '終わりました')] }));
    expect(screen.getByText('終わりました')).toBeInTheDocument();
    expect(screen.getByText('アイドル')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /中断/ })).toBeNull();
    type('続けて');
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    expect(actions).toEqual([]);
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'send', text: '続けて' } }]);
    expect(box().value).toBe('');
  });

  it('返答の本文は Markdown として描く（太字・箇条書き）', () => {
    const { container } = mount(viewOf({ status: 'idle', items: [ai('a1', '**根本の直し**\n- 署名を付ける\n- 申請を出す')] }));
    const reply = container.querySelector('.pchat-ai')!;
    expect(reply.querySelector('strong')?.textContent).toBe('根本の直し');
    expect([...reply.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['署名を付ける', '申請を出す']);
    expect(reply.textContent).not.toContain('**');
  });

  it('変換中の Enter では送らない', () => {
    const { actions } = mount(viewOf({ status: 'idle' }));
    type('えんたー');
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 });
    expect(actions).toEqual([]);
  });

  it('空の文は送れない', () => {
    mount(viewOf({ status: 'idle' }));
    expect(screen.getByRole('button', { name: /^送る/ })).toBeDisabled();
  });

  it('作業中（Claude Code）は保留せずに「送る」で、保留の案内は出さず、中断も出す。中断で interrupt を送る', () => {
    const { actions } = mount(viewOf({ status: 'busy' }));
    expect(screen.queryByText('作業中に送ると、作業の終了後に送信します')).toBeNull();
    type('いま');
    fireEvent.click(screen.getByRole('button', { name: /^送る/ }));
    expect(actions[0]).toEqual({ type: 'peerChat.send', sessionId: 's1', body: { t: 'send', text: 'いま' } });
    fireEvent.click(screen.getByRole('button', { name: /中断/ }));
    expect(actions[1]).toEqual({ type: 'peerChat.send', sessionId: 's1', body: { t: 'interrupt' } });
  });

  it('保留は会話の末尾の点線の吹き出しで、取り消すと cancel を送る（ほかの PC の保留には取り消しが無い）', () => {
    const { actions, container } = mount(viewOf({ status: 'busy', items: [ai('a1', '見ます')], queued: [queued('q1', 'あとで'), queued('q2', 'ほかの文', 'phone')] }));
    const bubbles = container.querySelectorAll('.pchat-queued');
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]).toHaveTextContent('あとで');
    expect(bubbles[0]).toHaveTextContent('作業終了後に送信');
    expect(bubbles[1]!.querySelector('.pchat-link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取り消す' }));
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'cancel', queueId: 'q1' } }]);
  });

  it('自分の保留には「中断して送信」があり、rush を送る。押した後は取り消しもボタンも消える', () => {
    const { actions, container } = mount(viewOf({ status: 'busy', queued: [queued('q1', 'あとで'), queued('q2', 'ほかの文', 'phone')] }));
    expect(container.querySelectorAll('.pchat-qbtn')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '中断して送信' }));
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'rush', queueId: 'q1' } }]);
    mount(viewOf({ status: 'busy', queued: [queued('q3', 'つぎ')], rushing: ['q3'] }));
    const last = [...document.querySelectorAll('.pchat-queued')].at(-1)!;
    expect(last).toHaveTextContent('中断して送信しています');
    expect(last.querySelector('.pchat-qbtn')).toBeNull();
    expect(last.querySelector('.pchat-link')).toBeNull();
  });

  it('停止中は「Mac で再開して送る」で、resume-send を送る', () => {
    const { actions } = mount(viewOf({ status: 'stopped' }));
    expect(screen.getByText('停止中')).toBeInTheDocument();
    type('再開して');
    fireEvent.click(screen.getByRole('button', { name: /Mac で再開して送る/ }));
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'resume-send', text: '再開して' } }]);
  });

  it('接続が切れていると、入力欄を閉じ、「この PC で再開」を出す', () => {
    const { actions } = mount(viewOf({ link: 'offline', status: 'busy', items: [ai('a1', '見ます')] }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText('Mac に接続できません', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('見ます')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'この PC で再開' }));
    expect(actions).toEqual([{ type: 'session.resumeHere.open', id: 's1' }]);
  });

  it('元の PC の中の失敗（host-error）は、再試行を伝え、送れない。引き継ぎは出さない', () => {
    mount(viewOf({ link: 'host-error', status: 'busy' }));
    expect(screen.getAllByText('再試行中').length).toBeGreaterThan(0);
    expect(box()).toBeDisabled();
    expect(screen.getByText('今は送れません。再試行しています')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'この PC で再開' })).toBeNull();
  });

  it('読み込み中は、列に読み込み中を出す', () => {
    mount(viewOf({ phase: 'loading', status: null }));
    expect(screen.getByRole('log')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('読み込み中', { selector: '.pchat-empty' })).toBeInTheDocument();
  });
});

describe('会話の中の確認（3A）', () => {
  it('許可の確認の選択肢を押すと、そのキーで answer を送り、答えを待つ間（pending）は押せない', () => {
    const { actions, update } = mount(viewOf({ status: 'waiting', items: [ask()] }));
    expect(screen.getByText('git push origin fix')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '1. 許可' }));
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'answer', askId: 'ask-1', keys: ['1'] } }]);
    update(viewOf({ status: 'waiting', items: [ask()], answering: ['ask-1'] }));
    expect(screen.getByRole('button', { name: '2. 拒否' })).toBeDisabled();
  });

  it('答えが付くと、確認は閉じて答えの行（「Mac で許可」）に変わる', async () => {
    const { update, container } = mount(viewOf({ status: 'waiting', items: [ask()] }));
    expect(screen.queryByText('Mac で許可')).toBeNull();
    update(viewOf({ status: 'busy', items: [ask(true)] }));
    expect(screen.getByText('Mac で許可')).toBeInTheDocument();
    // 選択肢は collapseOut で折りたたんでから外れる。
    await waitFor(() => expect(screen.queryByRole('button', { name: '1. 許可' })).toBeNull());
    expect(container.querySelector('.pchat-ask')).toHaveAttribute('data-done', 'true');
    expect(container.querySelectorAll('.pchat-ask')).toHaveLength(1);
  });

  it('複数選択は、選んでから「選んだものを送る」で 1 度に送る', () => {
    const { actions } = mount(viewOf({ status: 'waiting', items: [{ ...ask(false, { kind: 'question', multi: true, options: [{ key: '1', label: 'A' }, { key: '2', label: 'B' }, { key: '3', label: 'C' }] }), kind: 'question' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'A' }));
    fireEvent.click(screen.getByRole('button', { name: 'C' }));
    fireEvent.click(screen.getByRole('button', { name: '選んだものを送る' }));
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'answer', askId: 'ask-1', keys: ['1', '3'] } }]);
  });

  it('選択肢は縦に 1 列で、説明は label の下に全文を出す。説明の無い選択肢は label だけ', () => {
    const { container } = mount(viewOf({ status: 'waiting', items: [{ ...ask(false, { kind: 'question', options: [{ key: '1', label: 'A', description: 'about A '.repeat(30).trim() }, { key: '2', label: 'B' }] }), kind: 'question' }] }));
    const opts = container.querySelectorAll('.pchat-opt');
    expect(opts).toHaveLength(2);
    expect(opts[0]!.querySelector('.pchat-opt-label')!.textContent).toBe('1. A');
    expect(opts[0]!.querySelector('.pchat-opt-desc')!.textContent).toBe('about A '.repeat(30).trim());
    expect(opts[1]!.querySelector('.pchat-opt-desc')).toBeNull();
  });

  it('key が番号でない選択肢（hook の許可の allow・deny）は、頭に key を付けない', () => {
    const { container } = mount(viewOf({ status: 'waiting', items: [ask(false, { options: [{ key: 'allow', label: 'Yes' }, { key: 'deny', label: 'No' }] })] }));
    const labels = [...container.querySelectorAll('.pchat-opt-label')].map((e) => e.textContent);
    expect(labels).toEqual(['Yes', 'No']);
  });

  it('thinking の項目は、返答と同じ形（pchat-ai）で出す', () => {
    const { container } = mount(viewOf({ status: 'busy', items: [{ uuid: 'th1', at: 3, kind: 'thinking', text: '考えています' }] }));
    const el = container.querySelector('.pchat-ai')!;
    expect(el.textContent).toContain('考えています');
  });

  it('自由入力を許す質問は、書いた答えを text で送る', () => {
    const { actions } = mount(viewOf({ status: 'waiting', items: [{ ...ask(false, { kind: 'question', allowText: true }), kind: 'question' }] }));
    fireEvent.change(screen.getByLabelText('他の答えを書く'), { target: { value: '別の案で' } });
    fireEvent.click(screen.getByRole('button', { name: '答える' }));
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'answer', askId: 'ask-1', keys: [], text: '別の案で' } }]);
  });
});

describe('入力欄へ戻る文（取り消し、渡せなかった、送れなかった）', () => {
  it('restore が到着すると欄に文が戻り、断りの理由が出る。打ちかけがあれば前に足す', () => {
    const { update } = mount(viewOf({ status: 'busy' }));
    type('打ちかけ');
    update(viewOf({ status: 'busy', restore: { n: 1, text: '戻った文', images: [] }, notice: { n: 1, reason: 'offline' } }));
    expect(box().value).toBe('戻った文\n打ちかけ');
    expect(screen.getByText('Mac に接続できません', { selector: '.pchat-notice' })).toBeInTheDocument();
  });

  it('同じ restore をもう一度は戻さない（描き直しで文が増えない）', () => {
    const r = { n: 1, text: '戻った文', images: [] };
    const { update } = mount(viewOf({ status: 'idle', restore: r }));
    expect(box().value).toBe('');
    update(viewOf({ status: 'idle', restore: { n: 2, text: '戻った文', images: [] } }));
    expect(box().value).toBe('戻った文');
    update(viewOf({ status: 'idle', restore: { n: 2, text: '戻った文', images: [] } }));
    expect(box().value).toBe('戻った文');
  });

  it('渡せなかった保留が戻ったときは、その旨を出す', () => {
    mount(viewOf({ status: 'idle', notice: { n: 1, reason: 'gone' }, restore: { n: 1, text: 'x', images: [] } }));
    expect(screen.getByText('送信できなかったため入力欄に戻しました')).toBeInTheDocument();
  });
});

describe('@ と画像', () => {
  const assist = (over: Partial<PromptAssist> = {}): PromptAssist => ({ ...NO_ASSIST, ...over });

  it('@ を打つと元の PC のファイルの候補を出し、Enter で入れる', async () => {
    const peerFiles = vi.fn(async () => ['src/app/main.ts', 'src/app/util.ts']);
    mount(viewOf({ status: 'idle' }), assist({ peerFiles }));
    type('見て @ma');
    const opt = await screen.findByRole('option', { name: /main\.ts/ });
    expect(peerFiles).toHaveBeenCalledWith('s1', 'ma');
    expect(opt).toBeInTheDocument();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(box().value).toBe('見て @src/app/main.ts ');
  });

  it('/ を打つと元の PC のスキルの候補を出し、Enter で入れる。打ち進めても問い直さない', async () => {
    const cmd = (name: string, description: string, uses = 0) => ({ name, description, argumentHint: null, source: 'user' as const, uses });
    const peerCommands = vi.fn(async () => [cmd('review', '見直す'), cmd('deploy', '配る', 3)]);
    mount(viewOf({ status: 'idle' }), assist({ peerCommands }));
    type('/');
    expect(await screen.findByRole('option', { name: /\/deploy/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /\/review/ })).toBeInTheDocument();
    type('/rev');
    await waitFor(() => expect(screen.queryByRole('option', { name: /\/deploy/ })).toBeNull());
    expect(screen.getByRole('option', { name: /\/review/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(box().value).toBe('/review ');
    expect(peerCommands).toHaveBeenCalledTimes(1);
    expect(peerCommands).toHaveBeenCalledWith('s1');
  });

  it('/ の候補は、文の途中の語（パスなど）では出さない', async () => {
    const peerCommands = vi.fn(async () => [{ name: 'review', description: '', argumentHint: null, source: 'user' as const, uses: 0 }]);
    mount(viewOf({ status: 'idle' }), assist({ peerCommands }));
    type('/Users/x');
    await act(async () => {});
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('画像を添付すると保存先へ送り、パスで渡す。形と大きさの決まりに合わないものは断る', async () => {
    const upload = vi.fn(async (f: File) => ({ path: `/h/drops/1-1-${f.name}`, name: f.name, size: f.size }));
    const { actions, container } = mount(viewOf({ status: 'idle' }), assist({ upload }));
    const picker = screen.getByTestId('pchat-picker');
    fireEvent.change(picker, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
    await waitFor(() => expect(container.querySelectorAll('.pchat-image')).toHaveLength(1));
    type('これ');
    fireEvent.click(screen.getByRole('button', { name: /^送る/ }));
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'send', text: 'これ', images: ['/h/drops/1-1-a.png'] } }]);
    fireEvent.change(picker, { target: { files: [new File(['x'], 'a.gif', { type: 'image/gif' })] } });
    expect(await screen.findByText('画像は PNG、JPEG、WebP のみ対応しています')).toBeInTheDocument();
    expect(upload).toHaveBeenCalledTimes(1);
  });
});

describe('動き（試作に合わせる）', () => {
  it('開いた直後の項目は動かさず、あとから増えた項目だけ下から入る', () => {
    const { update, container } = mount(viewOf({ status: 'busy', items: [user('u1', '調べて'), ai('a1', '見ます')] }));
    expect(container.querySelectorAll('.pchat-in')).toHaveLength(0);
    update(viewOf({ status: 'busy', items: [user('u1', '調べて'), ai('a1', '見ます'), ai('a2', '直しました')] }));
    const fresh = container.querySelectorAll('.pchat-in');
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toHaveTextContent('直しました');
    // 入った項目は、次の更新で動き直さない。
    update(viewOf({ status: 'idle', items: [user('u1', '調べて'), ai('a1', '見ます'), ai('a2', '直しました')] }));
    expect(container.querySelectorAll('.pchat-in')).toHaveLength(1);
  });

  it('保留が渡ると、会話に入った文が小さく弾む', () => {
    const { update, container } = mount(viewOf({ status: 'busy', items: [ai('a1', '見ます')], queued: [queued('q1', 'あとで')] }));
    expect(container.querySelectorAll('.pchat-deliver')).toHaveLength(0);
    act(() => { update(viewOf({ status: 'busy', items: [ai('a1', '見ます'), user('u9', 'あとで', MAC)], queued: [] })); });
    const bubbles = container.querySelectorAll('.pchat-deliver');
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toHaveTextContent('あとで');
    expect(container.querySelector('.pchat-queued')).toBeNull();
  });
});

describe('確認の再び押せる状態と、受け付けない設定', () => {
  it('答えが断られて pending が外れたら、同じ確認をまた押せる', () => {
    const { actions, update } = mount(viewOf({ status: 'waiting', items: [ask()], answering: ['ask-1'] }));
    expect(screen.getByRole('button', { name: '1. 許可' })).toBeDisabled();
    update(viewOf({ status: 'waiting', items: [ask()], answering: [] }));
    fireEvent.click(screen.getByRole('button', { name: '1. 許可' }));
    expect(actions).toEqual([{ type: 'peerChat.send', sessionId: 's1', body: { t: 'answer', askId: 'ask-1', keys: ['1'] } }]);
  });

  it('受け付けない設定の PC は、確認も入力欄も閉じ、理由を先に出す。会話は読める', () => {
    mount(viewOf({ status: 'waiting', locked: true, items: [ai('a1', '読める会話'), ask()] }));
    expect(screen.getByText('読める会話')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '1. 許可' })).toBeDisabled();
    expect(box()).toBeDisabled();
    expect(screen.queryByRole('button', { name: /中断/ })).toBeNull();
    expect(screen.getByText('Mac は、この操作を受け付けない設定です')).toBeInTheDocument();
  });

  it('元の PC が答えられないと印を付けた確認は、番号のボタンを出さず、元の PC で答える案内を出す', () => {
    mount(viewOf({ status: 'waiting', items: [ask(false, { answerable: false })] }));
    expect(screen.queryByRole('button', { name: /許可/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /拒否/ })).toBeNull();
    expect(screen.getByText('この質問は中身をここから確認できないため、答えられません。Mac の画面で答えると進みます')).toBeInTheDocument();
    // 印の無い確認は、これまでどおり押せる。
    mount(viewOf({ status: 'waiting', items: [ask()] }));
    expect(screen.getAllByRole('button', { name: '1. 許可' })).toHaveLength(1);
  });

  it('取り消し（保留が消えるだけ）では弾まない', () => {
    const { update, container } = mount(viewOf({ status: 'busy', items: [ai('a1', '見ます')], queued: [queued('q1', 'あとで')] }));
    update(viewOf({ status: 'busy', items: [ai('a1', '見ます')], queued: [] }));
    expect(container.querySelectorAll('.pchat-deliver')).toHaveLength(0);
  });

  it('保留の文と渡った文が違っても（元の PC が整えた文でも）、保留が消えて文が現れれば渡ったとして弾む', () => {
    const { update, container } = mount(viewOf({ status: 'busy', items: [ai('a1', '見ます')], queued: [queued('q1', 'あとで')] }));
    update(viewOf({ status: 'busy', items: [ai('a1', '見ます'), user('u9', 'あとで\n', MAC)], queued: [] }));
    expect(container.querySelectorAll('.pchat-deliver')).toHaveLength(1);
  });
});
