import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AskCardModel } from '../presenters/peerChat.ts';
import { AskCard } from './AskCard.tsx';
import { LanguageRoot } from './primitives/language.tsx';

const model = (over: Partial<AskCardModel> = {}): AskCardModel => ({
  askId: 'a1', askKind: 'question', title: '質問', header: null, input: null,
  options: [], multi: false, allowText: true, secret: false, textKind: null, min: null, max: null,
  answered: null, hostOnly: null, pending: false, locked: false, ...over,
});
function mount(row: AskCardModel, extra: { onOpenTerminal?: () => void } = {}) {
  const onAnswer = vi.fn();
  const r = render(<LanguageRoot language="ja"><AskCard row={row} onAnswer={onAnswer} {...extra} /></LanguageRoot>);
  return { onAnswer, ...r, update: (next: AskCardModel) => r.rerender(<LanguageRoot language="ja"><AskCard row={next} onAnswer={onAnswer} {...extra} /></LanguageRoot>) };
}

describe('AskCard（確認の部品）', () => {
  it('理由は命令の下に出す。命令と同じ文なら出さない', () => {
    const { container, update } = mount(model({ askKind: 'permission', input: 'echo hi > a.txt', reason: 'テスト用のファイルを作るため' }));
    const why = container.querySelector('.pchat-ask-why')!;
    expect(why).toHaveTextContent('テスト用のファイルを作るため');
    expect(container.querySelector('.pchat-ask-input')!.compareDocumentPosition(why) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    update(model({ askKind: 'permission', input: 'echo hi > a.txt', reason: 'echo hi > a.txt' }));
    expect(container.querySelector('.pchat-ask-why')).toBeNull();
    update(model({ askKind: 'permission', input: 'ls' }));
    expect(container.querySelector('.pchat-ask-why')).toBeNull();
  });

  it('許可せず中断（key が cancel）の選択肢だけ危険の印を付ける', () => {
    const { container } = mount(model({ askKind: 'permission', allowText: false, options: [{ key: 'once', label: '許可' }, { key: 'cancel', label: '許可せず中断' }] }));
    expect(screen.getByRole('button', { name: '許可せず中断' })).toHaveAttribute('data-danger', 'true');
    expect(screen.getByRole('button', { name: '許可' })).not.toHaveAttribute('data-danger');
    expect(container.querySelectorAll('[data-danger]')).toHaveLength(1);
  });

  it('header は問いの上に出す', () => {
    const { container } = mount(model({ header: 'API キー', input: 'キーを入れてください' }));
    const head = container.querySelector('.pchat-ask-header')!;
    expect(head).toHaveTextContent('API キー');
    expect(head.compareDocumentPosition(container.querySelector('.pchat-ask-input')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('header が無ければ見出しの行を出さない', () => {
    expect(mount(model()).container.querySelector('.pchat-ask-header')).toBeNull();
  });

  it('secret の欄は password にして、答えは text で送る', () => {
    const { onAnswer } = mount(model({ secret: true }));
    const input = screen.getByLabelText('他の答えを書く') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input).toHaveAttribute('autocomplete', 'off');
    fireEvent.change(input, { target: { value: 'sk-1' } });
    fireEvent.click(screen.getByRole('button', { name: '答える' }));
    expect(onAnswer).toHaveBeenCalledWith('a1', [], 'sk-1');
  });

  it('secret でない欄は text のまま', () => {
    mount(model());
    expect((screen.getByLabelText('他の答えを書く') as HTMLInputElement).type).toBe('text');
  });

  it('integer の欄は、合わない入力では送れない（Enter でも送れない）', () => {
    const { onAnswer } = mount(model({ textKind: 'integer', min: 1, max: 5 }));
    const input = screen.getByLabelText('他の答えを書く') as HTMLInputElement;
    const send = screen.getByRole('button', { name: '答える' });
    for (const bad of ['abc', '2.5', '0', '6']) {
      fireEvent.change(input, { target: { value: bad } });
      expect(send, bad).toBeDisabled();
      expect(input, bad).toHaveAttribute('aria-invalid', 'true');
      fireEvent.keyDown(input, { key: 'Enter' });
    }
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '3' } });
    expect(send).toBeEnabled();
    expect(input).not.toHaveAttribute('aria-invalid');
    fireEvent.click(send);
    expect(onAnswer).toHaveBeenCalledWith('a1', [], '3');
  });

  it('number の欄は小数を通し、範囲の外は送れない', () => {
    mount(model({ textKind: 'number', min: 0, max: 1 }));
    const input = screen.getByLabelText('他の答えを書く');
    fireEvent.change(input, { target: { value: '0.25' } });
    expect(screen.getByRole('button', { name: '答える' })).toBeEnabled();
    fireEvent.change(input, { target: { value: '1.5' } });
    expect(screen.getByRole('button', { name: '答える' })).toBeDisabled();
  });

  it('答えられない確認は、openTerminal を渡すと選択肢を出さず「ターミナルを開く」ボタンを出す', () => {
    const onOpenTerminal = vi.fn();
    const { container } = mount(model({ askKind: 'permission', options: [{ key: 'once', label: '1 回だけ許可' }], allowText: false, hostOnly: '案内' }), { onOpenTerminal });
    expect(container.querySelector('.pchat-opt')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'ターミナルを開く' }));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.pchat-ask-hostonly')).toBeNull();
  });

  it('答えられない確認は、openTerminal が無ければ今の案内の一行のまま', () => {
    const { container } = mount(model({ allowText: false, hostOnly: 'Mac の画面で答えると進みます' }));
    expect(container.querySelector('.pchat-ask-hostonly')).toHaveTextContent('Mac の画面で答えると進みます');
    expect(screen.queryByRole('button', { name: 'ターミナルを開く' })).toBeNull();
  });

  it('答えると選択肢が閉じ、答えの記録が出る', async () => {
    const { container, update } = mount(model({ askKind: 'permission', options: [{ key: 'once', label: '1 回だけ許可', description: 'この実行だけ' }], allowText: false }));
    expect(container.querySelector('.pchat-opt-desc')).toHaveTextContent('この実行だけ');
    update(model({ askKind: 'permission', options: [{ key: 'once', label: '1 回だけ許可' }], allowText: false, answered: 'Mac で許可' }));
    expect(container.querySelector('.pchat-ans')).toHaveTextContent('Mac で許可');
    expect(container.querySelector('.pchat-ask')).toHaveAttribute('data-done', 'true');
    await waitFor(() => expect(container.querySelector('.pchat-opt')).toBeNull());
  });

  describe('ログインのコード（loginUrl）', () => {
    const URL_ = 'https://claude.ai/oauth/authorize?z-EXAMPLEexampleEXAMPLE0123456789';
    const login = (over: Partial<AskCardModel> = {}) => model({ title: 'ログイン', loginUrl: URL_, rejected: 0, ...over });

    it('1 行目は「ブラウザで開く」の主ボタン（URL への外部リンク）と URL をコピーするボタン。2 行目はコード欄と「送信」', () => {
      const { container } = mount(login());
      const open = screen.getByRole('link', { name: 'ブラウザで開く' });
      expect(open).toHaveAttribute('href', URL_);
      expect(open).toHaveAttribute('target', '_blank');
      expect(open.getAttribute('rel')).toContain('noopener');
      expect(open).toHaveClass('btn-primary');
      expect(screen.getByRole('button', { name: 'URL をコピー' })).toBeInTheDocument();
      expect(screen.getByPlaceholderText('認証コード')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '送信' })).toBeDisabled();
      // 選択肢も、補助の説明も出さない。URL の文字そのものも出さない（配置で見せる）。
      expect(container.querySelector('.pchat-opt')).toBeNull();
      expect(container.querySelector('.pchat-ask-input')).toBeNull();
      expect(container.textContent).not.toContain('https://');
      const rows = container.querySelectorAll('.pchat-login-row');
      expect(rows).toHaveLength(2);
      expect(rows[0]!.contains(open)).toBe(true);
      expect(rows[1]!.contains(screen.getByPlaceholderText('認証コード'))).toBe(true);
    });

    it('URL をコピーするボタンは、クリップボードに URL を書く', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      mount(login());
      fireEvent.click(screen.getByRole('button', { name: 'URL をコピー' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(URL_));
    });

    it('コードを書くと送れる。「送信」でも Enter でも、空白を除いたコードを text で送る', () => {
      const { onAnswer } = mount(login());
      const input = screen.getByPlaceholderText('認証コード');
      fireEvent.change(input, { target: { value: ' abc#state ' } });
      fireEvent.click(screen.getByRole('button', { name: '送信' }));
      expect(onAnswer).toHaveBeenCalledWith('a1', [], 'abc#state');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onAnswer).toHaveBeenCalledTimes(2);
    });

    it('IME の確定中の Enter では送らない。空のときも送らない', () => {
      const { onAnswer } = mount(login());
      const input = screen.getByPlaceholderText('認証コード');
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.change(input, { target: { value: 'abc' } });
      fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it('送っている間（pending）は押せず、欄も無効', () => {
      mount(login({ pending: true }));
      expect(screen.getByPlaceholderText('認証コード')).toBeDisabled();
    });

    it('コードが断られたら（rejected が増える）、欄を aria-invalid にする。書き直すと外れる', () => {
      const { update } = mount(login());
      const input = screen.getByPlaceholderText('認証コード');
      expect(input).not.toHaveAttribute('aria-invalid');
      update(login({ rejected: 1 }));
      expect(input).toHaveAttribute('aria-invalid', 'true');
      fireEvent.change(input, { target: { value: 'x' } });
      expect(input).not.toHaveAttribute('aria-invalid');
    });

    it('最初から rejected が付いていても、揺れず無効の印も付けない（画面を開いただけで断った扱いにしない）', () => {
      mount(login({ rejected: 2 }));
      expect(screen.getByPlaceholderText('認証コード')).not.toHaveAttribute('aria-invalid');
    });

    it('済むと「ログインしました」の記録に替わる', () => {
      const { update } = mount(login());
      update(login({ answered: 'ログインしました' }));
      expect(screen.getByText('ログインしました')).toBeInTheDocument();
    });
  });
});
