// @vitest-environment jsdom
import type { PeerChatAsk, PeerChatItem, PeerChatOp, PeerChatReply, PeerChatState } from '@agent-hangar/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatError } from '../chat.ts';
import type { PutImage, Shrink } from '../images.ts';
import { at1, makeKey } from '../test/fixtures.ts';
import { ChatScreen, type ChatTarget } from './ChatScreen.tsx';

afterEach(cleanup);

const pairing = { url: 'https://hangar.example.workers.dev', token: 't', deviceId: 'phone-1' };
const target = (o: Partial<ChatTarget> = {}): ChatTarget => ({ sessionId: 's-1', deviceId: 'pc-1', deviceName: 'Mac', projectName: 'alpha', title: '会話の題', input: true, ...o });
const as = (uuid: string, text: string): PeerChatItem => ({ uuid, at: 1, kind: 'assistant', text });
const user = (uuid: string, text: string): PeerChatItem => ({ uuid, at: 1, kind: 'user', text });
const permission = (extra: Partial<PeerChatAsk> = {}): PeerChatItem => ({
  uuid: 'a@ask:k1',
  at: 2,
  kind: 'permission',
  text: '',
  ask: { askId: 'k1', kind: 'permission', tool: 'Bash', input: 'npm test', options: [{ key: '1', label: 'はい' }, { key: '2', label: 'いいえ' }], multi: false, allowText: false, ...extra },
});
const state = (items: PeerChatItem[], o: Partial<PeerChatState> = {}): PeerChatState => ({ sessionId: 's-1', status: 'idle', items, queued: [], cursor: items.at(-1)?.uuid ?? null, truncated: false, ...o });

type Call = (op: PeerChatOp) => Promise<PeerChatReply>;

/** tail は state を返し続け（長い待ちの代わりに少し待つ）、ほかの操作は ops に記録して on で答える。 */
function fake(st: PeerChatState | (() => PeerChatState), on: (op: PeerChatOp) => PeerChatReply | Promise<PeerChatReply> = () => ({ ok: true })) {
  const ops: PeerChatOp[] = [];
  const call = vi.fn(async (op: PeerChatOp) => {
    ops.push(op);
    if (op.t === 'tail') {
      await new Promise((r) => setTimeout(r, 5));
      return { ok: true as const, state: typeof st === 'function' ? st() : st };
    }
    return on(op);
  }) as unknown as Call;
  return { call, ops };
}

async function show(f: ReturnType<typeof fake>, t: ChatTarget = target(), extra: Partial<Parameters<typeof ChatScreen>[0]> = {}) {
  const key = at1(await makeKey());
  const onClose = vi.fn();
  const onUnpaired = vi.fn();
  const onGone = vi.fn();
  render(<ChatScreen target={t} pairing={pairing} phoneKey={key} onClose={onClose} onUnpaired={onUnpaired} onGone={onGone} deps={{ call: (op) => f.call(op), gapMs: 10 }} {...extra} />);
  return { onClose, onUnpaired, onGone };
}

describe('ChatScreen', () => {
  it('会話の続きと、題、プロジェクトと PC を出す', async () => {
    await show(fake(state([user('u1', 'こんにちは'), as('a1', '返事です')])));
    expect(await screen.findByText('返事です')).toBeTruthy();
    expect(screen.getByText('こんにちは')).toBeTruthy();
    expect(screen.getByText('会話の題')).toBeTruthy();
    expect(screen.getByText(/alpha · Mac/)).toBeTruthy();
  });

  it('最初の tail は待たず（0）、2 回目からは長く待つ', async () => {
    const f = fake(state([as('a1', 'x')]));
    await show(f);
    await screen.findByText('x');
    await waitFor(() => expect(f.ops.filter((o) => o.t === 'tail').length).toBeGreaterThanOrEqual(2));
    const tails = f.ops.filter((o): o is Extract<PeerChatOp, { t: 'tail' }> => o.t === 'tail');
    expect(tails[0]).toMatchObject({ after: null, waitMs: 0 });
    expect(tails[1]).toMatchObject({ after: 'a1', waitMs: 20_000 });
  });

  it('送ると、仮の行が薄く出て、send を預ける。入力欄は空になる', async () => {
    const f = fake(state([as('a1', 'x')]));
    await show(f);
    await screen.findByText('x');
    const box = screen.getByRole('textbox', { name: 'メッセージ' });
    fireEvent.change(box, { target: { value: '続けて' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '送る' })));
    expect(f.ops.find((o) => o.t === 'send')).toEqual({ t: 'send', text: '続けて', images: [], waitMs: 10_000 });
    expect(screen.getByText('続けて').className).toContain('pending');
    expect((box as HTMLTextAreaElement).value).toBe('');
  });

  it('送れなかったら仮の行を外し、文を入力欄に戻して理由を出す', async () => {
    const f = fake(state([as('a1', 'x')]), () => ({ ok: false, reason: 'refused-by-setting' }));
    await show(f);
    await screen.findByText('x');
    const box = screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '続けて' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '送る' })));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('この操作を受け付けない'));
    expect(box.value).toBe('続けて');
  });

  it('送った文と同じ項目が到着したら、仮の行を外す', async () => {
    let items = [as('a1', 'x')];
    const f = fake(() => state(items));
    await show(f);
    await screen.findByText('x');
    fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: '続けて' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '送る' })));
    items = [as('a1', 'x'), user('u2', '続けて')];
    await waitFor(() => {
      expect(document.querySelectorAll('.it-user')).toHaveLength(1);
      expect(document.querySelector('.it-user:not(.pending)')).toBeTruthy();
    });
  });

  it('許可の確認の選択肢を押すと answer を送り、選択肢が折りたたまれて答えが残る', async () => {
    const f = fake(state([as('a1', 'x'), permission()]));
    await show(f);
    await screen.findByText('npm test');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /はい/ })));
    expect(f.ops.find((o) => o.t === 'answer')).toEqual({ t: 'answer', askId: 'k1', keys: ['1'] });
    await waitFor(() => expect(screen.queryByRole('button', { name: /いいえ/ })).toBeNull());
    expect(screen.getByText('はい')).toBeTruthy();
  });

  it('答え済みの確認は、答えた PC と選択肢だけを出す', async () => {
    await show(fake(state([permission({ answered: { by: { deviceId: 'd', deviceName: 'Mac' }, label: 'はい', at: 3 } })])));
    expect(await screen.findByText(/· Mac/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /いいえ/ })).toBeNull();
  });

  it('選んだ行の分からない答え（元の PC で答えた、任せるで仮に進めた）は「{device} で答えました」と出す', async () => {
    await show(fake(state([permission({ answered: { by: { deviceId: 'pc-1', deviceName: 'Mac' }, label: '', at: 3 } })])));
    expect(await screen.findByText('Mac で答えました')).toBeTruthy();
    // 空の太字の行は出さない。
    expect(document.querySelector('.ask-done b')).toBeNull();
  });

  it('答えの文も答えた PC の名前も空なら、空の太字を出さない', async () => {
    await show(fake(state([permission({ answered: { by: { deviceId: 'pc-1', deviceName: '' }, label: '', at: 3 } })])));
    await waitFor(() => expect(document.querySelector('.ask-done')).toBeTruthy());
    expect(document.querySelector('.ask-done b')).toBeNull();
  });

  it('問いが複数ある質問は、今の問いと数（1/2）、説明つきの選択肢、自由記述の欄を出して答えられる', async () => {
    const q: PeerChatItem = {
      uuid: 'a@ask:q1', at: 2, kind: 'question', text: '試験の問い 1：色はどれ？',
      ask: { askId: 'q1', kind: 'question', tool: 'AskUserQuestion', input: '試験の問い 1：色はどれ？', options: [{ key: '1', label: '赤', description: '暖色' }, { key: '2', label: '青', description: '寒色' }], multi: false, allowText: true, step: { index: 1, total: 2 } },
    };
    const f = fake(state([q]));
    await show(f);
    expect(await screen.findByText('質問 1/2')).toBeTruthy();
    expect(screen.getByText('暖色')).toBeTruthy();
    // 会話の入力欄のほかに、確認の自由記述の欄がある。
    expect(screen.getAllByRole('textbox').length).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: /青/ }));
    await waitFor(() => expect(f.ops.find((o) => o.t === 'answer')).toEqual({ t: 'answer', askId: 'q1', keys: ['2'] }));
  });

  it('input が偽なら入力欄も中断も出さず、確認は答えられない', async () => {
    await show(fake(state([permission()], { status: 'busy' })), target({ input: false }));
    await screen.findByText('npm test');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: '中断' })).toBeNull();
    expect(screen.queryByRole('button', { name: /はい/ })).toBeNull();
    expect(screen.getByText('Mac で答えてください')).toBeTruthy();
  });

  it('伏せる欄（secret）は password で、答えた後は値を出さず「入力完了」だけにする', async () => {
    const f = fake(state([permission({ kind: 'question', options: [], allowText: true, secret: true, header: 'API キー', input: undefined })]));
    await show(f);
    expect(await screen.findByText('API キー')).toBeTruthy();
    const input = screen.getByPlaceholderText('他の答えを書く') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'sk-secret' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '答える' })));
    expect(f.ops.find((o) => o.t === 'answer')).toEqual({ t: 'answer', askId: 'k1', keys: [], text: 'sk-secret' });
    await waitFor(() => expect(screen.getByText('入力完了')).toBeTruthy());
    expect(screen.queryByText('sk-secret')).toBeNull();
  });

  it('数の欄は、数として合わない・範囲の外のときは送れない', async () => {
    await show(fake(state([permission({ kind: 'question', options: [], allowText: true, textKind: 'integer', min: 1, max: 5, input: undefined })])));
    const input = (await screen.findByPlaceholderText('他の答えを書く')) as HTMLInputElement;
    const send = screen.getByRole('button', { name: '答える' });
    for (const bad of ['x', '2.5', '9']) {
      fireEvent.change(input, { target: { value: bad } });
      expect(send, bad).toBeDisabled();
    }
    fireEvent.change(input, { target: { value: '3' } });
    expect(send).toBeEnabled();
  });

  it('Codex の確認は理由を命令の下に、説明を各選択肢の下に出し、文字のキーの印は出さず、中断は危険の色にする', async () => {
    const f = fake(state([permission({
      tool: 'Bash',
      input: 'npm test -w packages/server',
      title: 'テストの実行にネットワークへの接続が要ります。',
      options: [
        { key: 'once', label: '1 回だけ許可', description: 'この実行だけを許可します。' },
        { key: 'session', label: 'この会話中のみ許可' },
        { key: 'cancel', label: '許可せず中断', description: '実行せずに、作業を止めます。' },
      ],
    })]));
    await show(f);
    const why = await screen.findByText('テストの実行にネットワークへの接続が要ります。');
    expect(why.className).toBe('ask-why');
    expect(screen.getByText('この実行だけを許可します。').className).toBe('ask-opt-desc');
    const once = screen.getByRole('button', { name: /1 回だけ許可/ });
    expect(once.textContent).not.toContain('once');
    expect(screen.getByRole('button', { name: /許可せず中断/ }).getAttribute('data-danger')).toBe('true');
    expect(once.getAttribute('data-danger')).toBeNull();
    await act(async () => fireEvent.click(once));
    expect(f.ops.find((o) => o.t === 'answer')).toEqual({ t: 'answer', askId: 'k1', keys: ['once'] });
  });

  it('数字のキーの確認は今までどおり番号の印を出し、理由が命令と同じなら重ねて出さない', async () => {
    await show(fake(state([permission({ title: 'npm test' })])));
    const yes = await screen.findByRole('button', { name: /はい/ });
    expect(yes.querySelector('.k')?.textContent).toBe('1');
    expect(screen.getAllByText('npm test')).toHaveLength(1);
  });

  it('中断は作業中のときだけ出て、interrupt を送る', async () => {
    const f = fake(() => state([as('a1', 'x')], { status: 'busy' }));
    await show(f);
    const stop = await screen.findByRole('button', { name: '中断' });
    await act(async () => fireEvent.click(stop));
    expect(f.ops.some((o) => o.t === 'interrupt')).toBe(true);
  });

  it('作業中でなければ中断は出ない', async () => {
    await show(fake(state([as('a1', 'x')], { status: 'idle' })));
    await screen.findByText('x');
    expect(screen.queryByRole('button', { name: '中断' })).toBeNull();
  });

  describe('作業中の表示（試作の案 B）', () => {
    const card = (tool: string, summary: string) => ({ activity: { tool, summary, question: null } }) as unknown as NonNullable<PeerChatState['card']>;
    const working = () => document.querySelector('.chat-working');

    it('作業中は末尾に脈打つ印と、今のツールの名前と要約を出す', async () => {
      await show(fake(state([as('a1', 'x')], { status: 'busy', card: card('Bash', 'npm test') })));
      await screen.findByText('Bash · npm test');
      expect(working()).toBeTruthy();
      expect(screen.getByRole('img', { name: '作業中' })).toBeTruthy();
      expect(document.querySelector('.chat-items')!.lastElementChild!.contains(working())).toBe(true);
    });

    it('カードが無い作業中は、印だけを出す', async () => {
      await show(fake(state([as('a1', 'x')], { status: 'busy' })));
      await waitFor(() => expect(working()).toBeTruthy());
      expect(working()!.querySelector('.chat-working-tx')).toBeNull();
    });

    it('アイドル、入力待ち、停止中では出さない', async () => {
      for (const status of ['idle', 'waiting', 'stopped'] as const) {
        await show(fake(state([as('a1', 'x')], { status })));
        await screen.findByText('x');
        expect(working()).toBeNull();
        cleanup();
      }
    });

    it('送った直後は、状態が作業中に変わる前から出す', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'idle' }), () => new Promise(() => {}));
      await show(f);
      await screen.findByText('x');
      fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: '続けて' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '送る' })));
      expect(working()).toBeTruthy();
    });

    it('送れなかったら消す', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'idle' }), () => ({ ok: false, reason: 'refused-by-setting' }));
      await show(f);
      await screen.findByText('x');
      fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: '続けて' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '送る' })));
      await waitFor(() => expect(working()).toBeNull());
    });

    /** tail を 1 回ずつ手で返す口。release(state) で待っている tail に答える。 */
    function gated() {
      const waiters: ((s: PeerChatState) => void)[] = [];
      const ops: PeerChatOp[] = [];
      const call = (async (op: PeerChatOp) => {
        ops.push(op);
        if (op.t === 'tail') return { ok: true as const, state: await new Promise<PeerChatState>((r) => waiters.push(r)) };
        return { ok: true };
      }) as unknown as Call;
      const release = async (s: PeerChatState): Promise<void> => {
        await waitFor(() => expect(waiters.length).toBeGreaterThan(0));
        await act(async () => {
          waiters.shift()!(s);
          await new Promise((r) => setTimeout(r, 0));
        });
      };
      return { call, ops, release };
    }
    const sendText = async (text: string) => {
      fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: text } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /^(送る|再開)$/ })));
    };

    it('送った文が項目にならず（/clear など）作業中にもならなければ、上限の時間で消す', async () => {
      for (const status of ['idle', 'stopped'] as const) {
        const f = fake(state([as('a1', 'x')], { status }));
        await show(f, target(), { deps: { call: (op) => f.call(op), gapMs: 10, awaitMs: 120 } });
        await screen.findByText('x');
        await sendText('/clear');
        expect(working()).toBeTruthy();
        await waitFor(() => expect(working()).toBeNull(), { timeout: 2000 });
        cleanup();
      }
    });

    it('送った文が届いた tail がまだアイドルでも消さず、もう 1 回アイドルを受けたら消す（ちらつかない）', async () => {
      const g = gated();
      await show({ call: g.call, ops: g.ops } as ReturnType<typeof fake>, target(), { deps: { call: (op) => g.call(op), gapMs: 0 } });
      await g.release(state([as('a1', 'x')]));
      await screen.findByText('x');
      await sendText('続けて');
      expect(working()).toBeTruthy();
      await g.release(state([as('a1', 'x'), user('u2', '続けて')]));
      await waitFor(() => expect(document.querySelector('.it-user.pending')).toBeNull());
      expect(working()).toBeTruthy();
      await g.release(state([as('a1', 'x'), user('u2', '続けて')]));
      await waitFor(() => expect(working()).toBeNull());
    });

    it('作業中を経てアイドルに戻ったら消す', async () => {
      let st = state([as('a1', 'x')], { status: 'idle' });
      const f = fake(() => st);
      await show(f);
      await screen.findByText('x');
      fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: '続けて' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '送る' })));
      st = state([as('a1', 'x'), user('u2', '続けて')], { status: 'busy', card: card('Read', 'a.ts') });
      await screen.findByText('Read · a.ts');
      st = state([as('a1', 'x'), user('u2', '続けて'), as('a2', '済みました')], { status: 'idle' });
      await screen.findByText('済みました');
      await waitFor(() => expect(working()).toBeNull());
    });
  });

  it('戻るで onClose', async () => {
    const { onClose } = await show(fake(state([as('a1', 'x')])));
    await screen.findByText('x');
    fireEvent.click(screen.getByRole('button', { name: '戻る' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('会話が見つからなければ読めない旨を出し、入力欄を出さない', async () => {
    const call: Call = async () => ({ ok: false, reason: 'session-unknown' });
    await show({ call, ops: [] });
    expect(await screen.findByText('Mac にこの会話が見つかりません')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('素に無い会話（speculative）が読めなければ onGone', async () => {
    const call: Call = async () => ({ ok: false, reason: 'session-unknown' });
    const { onGone } = await show({ call, ops: [] }, target({ speculative: true, title: '', projectName: '' }));
    await waitFor(() => expect(onGone).toHaveBeenCalled());
  });

  it('接続が外されたら onUnpaired', async () => {
    const call: Call = async () => {
      throw new ChatError('unpaired', 401, 'revoked');
    };
    const { onUnpaired } = await show({ call, ops: [] });
    await waitFor(() => expect(onUnpaired).toHaveBeenCalledWith('revoked'));
  });


  it('通知から開いたときは、問いの位置まで送る（確認に data-open-ask）', async () => {
    await show(fake(state([as('a1', 'x'), permission()])), target({ focusAsk: true }));
    await screen.findByText('npm test');
    expect(document.querySelector('[data-open-ask]')).toBeTruthy();
  });

  describe('ログインのコード（loginUrl）', () => {
    const URL_ = 'https://claude.ai/oauth/authorize?z-EXAMPLEexampleEXAMPLE0123456789';
    // 下の入力欄にも「送信」があるので、確認のカードの中で探す。
    const card = (): HTMLElement => document.querySelector('.card.ask') as HTMLElement;
    const login = (): PeerChatItem => ({ uuid: 'a@ask:l1', at: 2, kind: 'question', text: 'Log in to Claude Code', ask: { askId: 'l1', kind: 'question', tool: 'AskUserQuestion', options: [], multi: false, allowText: true, loginUrl: URL_ } });

    it('題は「ログイン」。ブラウザで開くリンクと URL のコピー、コード欄と「送信」を出す（URL の文字も英語の題も出さない）', async () => {
      await show(fake(state([login()])));
      const open = await screen.findByRole('link', { name: 'ブラウザで開く' });
      expect(open.getAttribute('href')).toBe(URL_);
      expect(open.getAttribute('target')).toBe('_blank');
      expect(screen.getByText('ログイン')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'URL をコピー' })).toBeTruthy();
      expect((within(card()).getByRole('button', { name: '送信' }) as HTMLButtonElement).disabled).toBe(true);
      expect(document.body.textContent).not.toContain('https://');
      expect(screen.queryByText('Log in to Claude Code')).toBeNull();
    });

    it('コードを送ると text で答え、済むと「ログインしました」だけを出す（コードは出さない）', async () => {
      const f = fake(state([login()]));
      await show(f);
      fireEvent.change(await screen.findByPlaceholderText('認証コード'), { target: { value: ' abc#state ' } });
      await act(async () => fireEvent.click(within(card()).getByRole('button', { name: '送信' })));
      expect(f.ops.find((o) => o.t === 'answer')).toEqual({ t: 'answer', askId: 'l1', keys: [], text: 'abc#state' });
      await waitFor(() => expect(screen.getByText('ログインしました')).toBeTruthy());
      expect(screen.queryByText('abc#state')).toBeNull();
    });

    it('コードが断られたら（code-rejected）、欄を aria-invalid にして知らせ、書き直すと外れる', async () => {
      const f = fake(state([login()]), (op) => (op.t === 'answer' ? { ok: false, reason: 'code-rejected' } : { ok: true }));
      await show(f);
      const input = (await screen.findByPlaceholderText('認証コード')) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'bad' } });
      await act(async () => fireEvent.click(within(card()).getByRole('button', { name: '送信' })));
      await waitFor(() => expect((screen.getByPlaceholderText('認証コード')).getAttribute('aria-invalid')).toBe('true'));
      expect(screen.getByText('無効なコードです')).toBeTruthy();
      fireEvent.change(screen.getByPlaceholderText('認証コード'), { target: { value: 'bad2' } });
      expect(screen.getByPlaceholderText('認証コード').getAttribute('aria-invalid')).toBeNull();
    });
  });

  describe('メニュー（⋯）', () => {
    const RC = 'https://claude.ai/code/session_abc123';
    const openMenu = async (): Promise<void> => {
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'メニュー' })));
    };

    it('claude.ai で開くは、Remote Control の URL のときだけ出て、その URL を新しいタブで開くリンク', async () => {
      await show(fake(state([as('a1', 'x')])), target({ rcUrl: RC }));
      await screen.findByText('x');
      await openMenu();
      const link = screen.getByRole('link', { name: /claude\.ai で開く/ });
      expect(link.getAttribute('href')).toBe(RC);
      expect(link.getAttribute('target')).toBe('_blank');
    });

    it('URL が無いか Remote Control の URL でなければ、claude.ai で開くを出さない', async () => {
      for (const rcUrl of [null, 'javascript:alert(1)', 'https://claude.ai.evil.example/code']) {
        cleanup();
        await show(fake(state([as('a1', 'x')])), target({ rcUrl, stop: true }));
        await screen.findByText('x');
        await openMenu();
        expect(screen.queryByText(/claude\.ai で開く/)).toBeNull();
      }
    });

    it('停止は、PC が受ける（stop）ときだけ出て、押すと stop を送りメニューを閉じる', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'busy' }));
      await show(f, target({ stop: true }));
      await screen.findByText('x');
      await openMenu();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /停止/ })));
      expect(f.ops.some((o) => o.t === 'stop')).toBe(true);
      await waitFor(() => expect(screen.queryByRole('button', { name: /停止/ })).toBeNull());
    });

    it('PC が停止を受けない、送信を受けない（input が偽）、止まった会話では、停止を出さない', async () => {
      for (const [t, st] of [[target({ stop: false }), 'busy'], [target({ stop: true, input: false }), 'busy'], [target({ stop: true }), 'stopped']] as const) {
        cleanup();
        await show(fake(state([as('a1', 'x')], { status: st })), t);
        await screen.findByText('x');
        const menu = screen.queryByRole('button', { name: 'メニュー' });
        if (menu) {
          await act(async () => fireEvent.click(menu));
          expect(screen.queryByRole('button', { name: /停止/ })).toBeNull();
        }
      }
    });

    it('アカウントの切り替えは、ほかの名前を選ぶと switch-account を送る。今のアカウントは選べない', async () => {
      const f = fake(state([as('a1', 'x')], { account: '個人' }));
      await show(f, target({ accounts: ['個人', '会社'], agent: null }));
      await screen.findByText('x');
      await openMenu();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /アカウントを切り替え/ })));
      expect((screen.getByRole('button', { name: /個人/ }) as HTMLButtonElement).disabled).toBe(true);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /会社/ })));
      expect(f.ops.find((o) => o.t === 'switch-account')).toEqual({ t: 'switch-account', account: '会社' });
    });

    it('アカウントが 1 つだけ、Claude Code でない会話、送信を受けない PC では、切り替えを出さない', async () => {
      for (const t of [target({ accounts: ['個人'], stop: true }), target({ accounts: ['個人', '会社'], agent: 'codex', stop: true }), target({ accounts: ['個人', '会社'], input: false, rcUrl: RC })]) {
        cleanup();
        await show(fake(state([as('a1', 'x')], { account: '個人' })), t);
        await screen.findByText('x');
        await openMenu();
        expect(screen.queryByRole('button', { name: /アカウントを切り替え/ })).toBeNull();
      }
    });

    it('どの項目も出ないときは、メニューのボタンを出さない', async () => {
      await show(fake(state([as('a1', 'x')])), target({ rcUrl: null, stop: false, accounts: [] }));
      await screen.findByText('x');
      expect(screen.queryByRole('button', { name: 'メニュー' })).toBeNull();
    });
  });

  describe('操作の無い時間で待ちを止める', () => {
    const tails = (f: ReturnType<typeof fake>): number => f.ops.filter((o) => o.t === 'tail').length;

    it('操作の無い時間が idleMs 続くと tail を止め、「続きを読む」を出す。押すとすぐ読み直して待ちを再開する', async () => {
      const f = fake(state([as('a1', 'x')]));
      await show(f, target(), { deps: { call: (op) => f.call(op), gapMs: 5, idleMs: 60 } });
      await screen.findByText('x');
      const more = await screen.findByRole('button', { name: '続きを読む' }, { timeout: 2000 });
      const n = tails(f);
      await new Promise((r) => setTimeout(r, 80));
      expect(tails(f)).toBe(n);
      await act(async () => fireEvent.click(more));
      await waitFor(() => expect(tails(f)).toBeGreaterThan(n));
      expect(screen.queryByRole('button', { name: '続きを読む' })).toBeNull();
    });

    it('入力すると止めた待ちを再開する', async () => {
      const f = fake(state([as('a1', 'x')]));
      // 再開を確かめる waitFor の 2 回目の確認（50ms 後）より前に、また止まらない長さにする。
      await show(f, target(), { deps: { call: (op) => f.call(op), gapMs: 5, idleMs: 250 } });
      await screen.findByRole('button', { name: '続きを読む' }, { timeout: 2000 });
      const n = tails(f);
      fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: 'あ' } });
      await waitFor(() => expect(tails(f)).toBeGreaterThan(n));
      expect(screen.queryByRole('button', { name: '続きを読む' })).toBeNull();
    });

    it('スクロールの操作（タッチ、ホイール）を操作に数える', async () => {
      const f = fake(state([as('a1', 'x')]));
      await show(f, target(), { deps: { call: (op) => f.call(op), gapMs: 5, idleMs: 60 } });
      await screen.findByRole('button', { name: '続きを読む' }, { timeout: 2000 });
      const n = tails(f);
      fireEvent.wheel(screen.getByTestId('chat-scroll'));
      await waitFor(() => expect(tails(f)).toBeGreaterThan(n));
    });

    it('操作が続いていれば止めない', async () => {
      const f = fake(state([as('a1', 'x')]));
      await show(f, target(), { deps: { call: (op) => f.call(op), gapMs: 5, idleMs: 150 } });
      await screen.findByText('x');
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 50));
        fireEvent.touchStart(screen.getByTestId('chat-scroll'));
      }
      expect(screen.queryByRole('button', { name: '続きを読む' })).toBeNull();
    });
  });

  describe('古い分（上端まで送ると読む）', () => {
    /** 箱の高さを差し替える（jsdom は配置をしない）。 */
    function geometry(box: HTMLElement, height: () => number) {
      let top = 0;
      Object.defineProperty(box, 'scrollHeight', { configurable: true, get: height });
      Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 400 });
      Object.defineProperty(box, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
      return { get top() { return top; } };
    }

    it('上端まで送ると older が 1 回だけ出て、項目が上に足され、見ている位置がずれない', async () => {
      let release: (r: PeerChatReply) => void = () => {};
      const f = fake(state([as('a3', '三'), as('a4', '四')]), (op) => (op.t === 'older' ? new Promise((r) => (release = r)) : { ok: true }));
      await show(f);
      await screen.findByText('三');
      const box = screen.getByTestId('chat-scroll');
      const g = geometry(box, () => (box.querySelectorAll('.it-as').length > 2 ? 1600 : 1000));
      box.scrollTop = 0;
      fireEvent.scroll(box);
      fireEvent.scroll(box);
      await waitFor(() => expect(f.ops.filter((o) => o.t === 'older')).toHaveLength(1));
      expect(f.ops.find((o) => o.t === 'older')).toEqual({ t: 'older', before: 'a3' });
      expect(screen.getByRole('status', { name: '読み込み中' })).toBeTruthy();
      await act(async () => release({ ok: true, older: { items: [as('a1', '一'), as('a2', '二')], more: true } }));
      await screen.findByText('一');
      expect([...box.querySelectorAll('.it-as')].map((e) => e.textContent)).toEqual(['一', '二', '三', '四']);
      expect(g.top).toBe(600);
      expect(screen.queryByRole('status', { name: '読み込み中' })).toBeNull();
    });

    it('more が偽なら、もう一度上端へ送っても頼まない', async () => {
      const f = fake(state([as('a3', '三')]), (op) => (op.t === 'older' ? { ok: true, older: { items: [as('a1', '一')], more: false } } : { ok: true }));
      await show(f);
      await screen.findByText('三');
      const box = screen.getByTestId('chat-scroll');
      geometry(box, () => 1000);
      fireEvent.scroll(box);
      await screen.findByText('一');
      fireEvent.scroll(box);
      await new Promise((r) => setTimeout(r, 30));
      expect(f.ops.filter((o) => o.t === 'older')).toHaveLength(1);
    });

    it('上端から離れているときは頼まない', async () => {
      const f = fake(state([as('a3', '三')]));
      await show(f);
      await screen.findByText('三');
      const box = screen.getByTestId('chat-scroll');
      const g = geometry(box, () => 1000);
      box.scrollTop = 500;
      void g;
      fireEvent.scroll(box);
      await new Promise((r) => setTimeout(r, 30));
      expect(f.ops.filter((o) => o.t === 'older')).toHaveLength(0);
    });
  });

  describe('止まった会話（再開して送る）', () => {
    it('止まった会話では、送るボタンが「再開」になり、resume-send を送る', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'stopped' }));
      await show(f);
      await screen.findByText('x');
      const box = screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement;
      expect(box.placeholder).toBe('再開して送る…');
      expect(screen.queryByRole('button', { name: '送る' })).toBeNull();
      fireEvent.change(box, { target: { value: '続けて' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '再開' })));
      expect(f.ops.find((o) => o.t === 'resume-send')).toEqual({ t: 'resume-send', text: '続けて', images: [], waitMs: 10_000 });
      expect(f.ops.some((o) => o.t === 'send')).toBe(false);
    });

    it('再開できなかったら、文を入力欄に戻して理由を出す', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'stopped' }), () => ({ ok: false, reason: 'resume-failed' }));
      await show(f);
      await screen.findByText('x');
      const box = screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: '続けて' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '再開' })));
      await waitFor(() => expect(screen.getByRole('status').textContent).toContain('再開できませんでした'));
      expect(box.value).toBe('続けて');
    });

    it('動いている会話では、今までどおり send', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'idle' }));
      await show(f);
      await screen.findByText('x');
      expect(screen.getByRole('button', { name: '送る' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '再開' })).toBeNull();
    });
  });

  describe('再開を受け付けない PC（launch が偽）', () => {
    it('止まった会話では、入力欄を灰色にして「〈PC〉では再開できません」を出し、再開を押せない', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'stopped' }));
      await show(f, target({ launch: false }));
      await screen.findByText('x');
      const box = screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement;
      expect(box.placeholder).toBe('Mac では再開できません');
      expect(box.disabled).toBe(true);
      expect((screen.getByRole('button', { name: '再開' }) as HTMLButtonElement).disabled).toBe(true);
      expect(box.closest('.chat-composer')!.className).toContain('off');
    });

    it('動いている会話では、今までどおり送れる', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'busy' }));
      await show(f, target({ launch: false }));
      await screen.findByText('x');
      const box = screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement;
      expect(box.disabled).toBe(false);
      expect(box.placeholder).toBe('返信');
    });
  });

  describe('預けた文（押すとシート）', () => {
    const mine = (queueId: string, text: string) => ({ queueId, from: { deviceId: 'phone-1', deviceName: 'iPhone' }, text, images: 0, at: 3, state: 'waiting' as const });
    const other = (queueId: string, text: string) => ({ queueId, from: { deviceId: 'pc-2', deviceName: 'Windows' }, text, images: 0, at: 3, state: 'waiting' as const });

    it('自分の預けた文を押すと、文と「中断して送信」「取り消す」のシートが出る。ほかの PC の文は押せない', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'busy', queued: [mine('q-1', 'README も'), other('q-2', '別の PC から')] }));
      await show(f);
      const bubble = await screen.findByRole('button', { name: 'README も' });
      expect(screen.queryByRole('button', { name: /別の PC から/ })).toBeNull();
      expect(screen.getByText('別の PC から')).toBeTruthy();
      fireEvent.click(bubble);
      const sheet = await screen.findByRole('dialog', { name: 'README も' });
      expect(within(sheet).getByRole('button', { name: '中断して送信' })).toBeTruthy();
      expect(within(sheet).getByRole('button', { name: '取り消す' })).toBeTruthy();
    });

    it('取り消すと cancel を送り、文を入力欄に戻して吹き出しを外す', async () => {
      let queued = [mine('q-1', 'README も')];
      const f = fake(() => state([as('a1', 'x')], { status: 'busy', queued }), (op) => {
        if (op.t === 'cancel') queued = [];
        return { ok: true };
      });
      await show(f);
      fireEvent.click(await screen.findByRole('button', { name: 'README も' }));
      const sheet = await screen.findByRole('dialog', { name: 'README も' });
      await act(async () => fireEvent.click(within(sheet).getByRole('button', { name: '取り消す' })));
      expect(f.ops.find((o) => o.t === 'cancel')).toEqual({ t: 'cancel', queueId: 'q-1' });
      expect((screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement).value).toBe('README も');
      await waitFor(() => expect(screen.queryByRole('button', { name: 'README も' })).toBeNull());
    });

    it('もう渡していて取り消せなければ、そう知らせて文は戻さない', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'busy', queued: [mine('q-1', 'README も')] }), () => ({ ok: false, reason: 'queue-expired' }));
      await show(f);
      fireEvent.click(await screen.findByRole('button', { name: 'README も' }));
      const sheet = await screen.findByRole('dialog', { name: 'README も' });
      await act(async () => fireEvent.click(within(sheet).getByRole('button', { name: '取り消す' })));
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe('すでに送信したため取り消せません'));
      expect((screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement).value).toBe('');
    });

    it('中断して送信は rush を送る。質問が開いていて断られたら、その理由を出す', async () => {
      const f = fake(state([as('a1', 'x')], { status: 'busy', queued: [mine('q-1', 'README も')] }), () => ({ ok: false, reason: 'ask-mismatch' }));
      await show(f);
      fireEvent.click(await screen.findByRole('button', { name: 'README も' }));
      const sheet = await screen.findByRole('dialog', { name: 'README も' });
      await act(async () => fireEvent.click(within(sheet).getByRole('button', { name: '中断して送信' })));
      expect(f.ops.find((o) => o.t === 'rush')).toEqual({ t: 'rush', queueId: 'q-1' });
      await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Mac で質問が開いているため'));
    });

    it('送った直後の仮の行も、queueId が返れば押せる。キューに出ても 2 つに並ばない', async () => {
      let queued: ReturnType<typeof mine>[] = [];
      const f = fake(() => state([as('a1', 'x')], { status: 'busy', queued }), (op) => {
        if (op.t === 'send') {
          queued = [mine('q-9', '続けて')];
          return { ok: true, queueId: 'q-9' };
        }
        return { ok: true };
      });
      await show(f);
      await screen.findByText('x');
      fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: '続けて' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '送る' })));
      const bubble = await screen.findByRole('button', { name: '続けて' });
      const n = f.ops.filter((o) => o.t === 'tail').length;
      await waitFor(() => expect(f.ops.filter((o) => o.t === 'tail').length).toBeGreaterThan(n + 1));
      expect(screen.getAllByText('続けて')).toHaveLength(1);
      fireEvent.click(bubble);
      const sheet = await screen.findByRole('dialog', { name: '続けて' });
      await act(async () => fireEvent.click(within(sheet).getByRole('button', { name: '中断して送信' })));
      expect(f.ops.find((o) => o.t === 'rush')).toEqual({ t: 'rush', queueId: 'q-9' });
    });

    it('渡せずに消えた（gone）自分の文は、仮の行を外して入力欄に戻す', async () => {
      let st = state([as('a1', 'x')], { status: 'busy' });
      const f = fake(() => st, (op) => (op.t === 'send' ? { ok: true, queueId: 'q-7' } : { ok: true }));
      await show(f);
      await screen.findByText('x');
      const box = screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: '消える文' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '送る' })));
      st = state([as('a1', 'x')], { status: 'busy', gone: [{ queueId: 'q-7', reason: 'queue-expired' }] });
      await waitFor(() => expect(box.value).toBe('消える文'));
      expect(screen.queryByText('消える文', { selector: '.pending' })).toBeNull();
    });
  });
});

describe('ChatScreen の画像の添付（段 4、試作の案 A）', () => {
  type Put = { blobId: string; n: number; resolve: () => void; reject: (e: unknown) => void };
  let puts: Put[];
  const putImage: PutImage = (_p, _k, blobId, n) => new Promise<void>((resolve, reject) => puts.push({ blobId, n, resolve, reject }));
  const shrink: Shrink = async (f) => ({ data: new Uint8Array(await f.arrayBuffer()), mime: 'image/jpeg' });

  beforeEach(() => {
    puts = [];
    vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const showWith = (f: ReturnType<typeof fake>, t: ChatTarget) => show(f, t, { deps: { call: (op) => f.call(op), gapMs: 10, putImage, shrink } });
  const box = () => screen.getByRole('textbox', { name: 'メッセージ' });
  const sendButton = () => screen.getByRole('button', { name: '送る' }) as HTMLButtonElement;
  async function attach(name: string): Promise<void> {
    const before = puts.length;
    fireEvent.focus(box());
    fireEvent.click(await screen.findByRole('button', { name: '画像を添付' }));
    const dlg = await screen.findByRole('dialog', { name: '画像を添付' });
    fireEvent.change(within(dlg).getByLabelText(/写真ライブラリ/), { target: { files: [new File([new Uint8Array(7)], name, { type: 'image/jpeg' })] } });
    await waitFor(() => expect(puts.length).toBe(before + 1));
  }
  const sendOps = (f: ReturnType<typeof fake>) => f.ops.filter((o) => o.t === 'send' || o.t === 'resume-send') as Extract<PeerChatOp, { t: 'send' }>[];

  it('caps.chat.images の無い PC では、入力中も添付の ＋ を出さない', async () => {
    await showWith(fake(state([as('a1', 'x')])), target());
    await screen.findByText('x');
    fireEvent.focus(box());
    expect(screen.queryByRole('button', { name: '画像を添付' })).toBeNull();
  });

  it('置き終えた画像を置き場の ID（blobId）と一緒に送り、送れたらサムネイルを外し、次は別の置き場にする', async () => {
    const f = fake(state([as('a1', 'x')]), () => ({ ok: true, queueId: 'q-1' }));
    await showWith(f, target({ images: true }));
    await screen.findByText('x');
    await attach('a.jpg');
    fireEvent.change(box(), { target: { value: 'この画像' } });
    // 置いている間は送れない。
    expect(sendButton().disabled).toBe(true);
    await act(async () => puts[0]!.resolve());
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    fireEvent.click(sendButton());
    await waitFor(() => expect(sendOps(f)).toHaveLength(1));
    expect(sendOps(f)[0]).toMatchObject({ t: 'send', text: 'この画像', images: [{ n: 0, mime: 'image/jpeg', bytes: 7 }], blobId: puts[0]!.blobId });
    await waitFor(() => expect(screen.queryByRole('list', { name: '添付した画像' })).toBeNull());
    await attach('b.jpg');
    expect(puts[1]!.blobId).not.toBe(puts[0]!.blobId);
  });

  it('画像だけでも送れる。断られたらサムネイルを残し、同じ置き場のまま送り直せる', async () => {
    let n = 0;
    const f = fake(state([as('a1', 'x')]), () => (++n === 1 ? { ok: false, reason: 'expired' } : { ok: true, queueId: 'q-1' }));
    await showWith(f, target({ images: true }));
    await screen.findByText('x');
    await attach('a.jpg');
    await act(async () => puts[0]!.resolve());
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    fireEvent.click(sendButton());
    await waitFor(() => expect(sendOps(f)).toHaveLength(1));
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    expect(screen.getByRole('list', { name: '添付した画像' })).toBeTruthy();
    fireEvent.click(sendButton());
    await waitFor(() => expect(sendOps(f)).toHaveLength(2));
    expect(sendOps(f)[1]).toMatchObject({ text: '', blobId: sendOps(f)[0]!.blobId, images: [{ n: 0 }] });
  });

  it('PC が足した画像のパスの行は出さず、画像の印を枚数だけ出す。仮の吹き出しは到着で外れる', async () => {
    let items: PeerChatItem[] = [as('a1', 'x')];
    const f = fake(() => state(items), () => ({ ok: true, queueId: 'q-1' }));
    await showWith(f, target({ images: true }));
    await screen.findByText('x');
    await attach('a.jpg');
    await act(async () => puts[0]!.resolve());
    fireEvent.change(box(), { target: { value: '見て' } });
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    fireEvent.click(sendButton());
    await waitFor(() => expect(document.querySelector('.it-user.pending .it-ims img')).toBeTruthy());
    items = [...items, user('u2', '見て\n\n/Users/me/.agent-hangar/drops/1-0-phone-chat-1.jpg')];
    await waitFor(() => expect(document.querySelector('.it-user.pending')).toBeNull());
    const bubble = document.querySelector('.it-user') as HTMLElement;
    expect(bubble.textContent).toContain('見て');
    expect(bubble.textContent).not.toContain('drops');
    expect(within(bubble).getAllByRole('img', { name: '画像' })).toHaveLength(1);
  });
});

