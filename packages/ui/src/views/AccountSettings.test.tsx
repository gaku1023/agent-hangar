import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountDto, AccountsDto } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { presentAccounts, presentCodexAccounts } from '../presenters/accounts.ts';
import { ACCOUNT_COLORS, type SettingsProps } from '../presenters/settings.ts';
import { initialStore } from '../store/store.ts';
import { accountsFixture, codexAccountsFixture } from '../test/accounts.ts';
import { AccountSettings } from './AccountSettings.tsx';

const NOW = new Date(2026, 9, 6, 12, 0).getTime();

/** 固定データの 2 件（会社が最初でいま、大学）に、アカウントごとの上書きを重ねて描く形にする。 */
function props(over: Record<string, Partial<AccountDto>> = {}, currentId = 'primary'): SettingsProps['accounts'] {
  const dto: AccountsDto = { ...accountsFixture, currentId, accounts: accountsFixture.accounts.map((a) => ({ ...a, ...over[a.id] })) };
  return { list: presentAccounts({ ...initialStore(), home: '/Users/taro', accounts: dto }, NOW), colors: ACCOUNT_COLORS };
}
const mount = (p: SettingsProps['accounts'] = props()) => {
  const onAction = vi.fn();
  render(<ActionRoot onAction={onAction}><AccountSettings {...p} /></ActionRoot>);
  return onAction;
};
/** 名前を直している間は名前が欄になるので、行は「⋯」の名前から探す。 */
const row = (name: string) => screen.getByRole('button', { name: `${name} の操作` }).closest('li')!;
/** 行の「⋯」を開いて、項目を押す。メニューは body の portal に出る。 */
const choose = (name: string, item: string | RegExp) => {
  fireEvent.click(within(row(name)).getByRole('button', { name: `${name} の操作` }));
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
};

describe('AccountSettings の一覧', () => {
  it('2 件を並べ、いまのアカウントに「いま」を添える。最初のアカウントの文字は行に出さない（外せない理由はメニューが言う）', () => {
    mount();
    expect(screen.getByRole('heading', { name: 'Claude Code のアカウント' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((li) => li.querySelector('.account-set-name')?.textContent)).toEqual(['会社', '大学']);
    expect(within(row('会社')).getByText('現在')).toBeInTheDocument();
    expect(within(row('大学')).queryByText('現在')).toBeNull();
    expect(screen.queryByText('最初のアカウント')).toBeNull();
  });
  it('いまのアカウントが大学なら「いま」は大学に付く', () => {
    mount(props({}, 'a1'));
    expect(within(row('大学')).getByText('現在')).toBeInTheDocument();
    expect(within(row('会社')).queryByText('現在')).toBeNull();
  });
  it('点は 8px の色の点で、名前の前に置き、頭文字の四角い印は作らない', () => {
    mount();
    const dot = row('大学').querySelector('.st-dot');
    expect(dot).toHaveStyle({ color: '#7a4a9e' });
    expect(dot).toHaveAttribute('aria-hidden', 'true');
    expect(document.querySelector('.ac-sq')).toBeNull();
  });
  it('保存先は等幅で、ホームの下なら ~ で始まる形に縮め、下でなければそのまま出す', () => {
    mount(props({ primary: { dir: '/Users/taro/.claude' }, a1: { dir: '/srv/claude-univ' } }));
    expect(within(row('会社')).getByText('~/.claude')).toHaveClass('mono');
    expect(within(row('大学')).getByText('/srv/claude-univ')).toHaveClass('mono');
  });
  it('縮めるのはサーバが返したホームの下だけで、ホームに似た別の保存先（/Users/Shared）は縮めない', () => {
    mount(props({ primary: { dir: '/Users/Shared/.claude' } }));
    expect(within(row('会社')).getByText('/Users/Shared/.claude')).toHaveClass('mono');
  });
  it('1 件だけでも節を出し、追加の入口を持つ（この節だけが追加の入口）', () => {
    mount({ list: props().list.slice(0, 1), colors: ACCOUNT_COLORS });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'アカウントを追加…' })).toBeInTheDocument();
  });
  it('説明は見出しの横の ⓘ に折りたたみ、押すと浮かぶ', () => {
    mount();
    expect(screen.queryByText(/hangar はログイン情報を読み取りません/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code のアカウントの説明' }));
    expect(screen.getByRole('dialog', { name: 'Claude Code のアカウントの説明' })).toHaveTextContent('ログインだけを切り替えます。設定、スキル、履歴は ~/.claude を共有します。hangar はログイン情報を読み取りません。');
  });
});

describe('AccountSettings の状態', () => {
  it('未読は空、未ログインは「未ログイン」と出す', () => {
    mount(props({ primary: { auth: null }, a1: { auth: { loggedIn: false, email: null, plan: null, orgName: null, checkedAt: 1 } } }));
    expect(row('会社').querySelector('.account-set-state')).toHaveTextContent(/^$/);
    expect(row('大学').querySelector('.account-set-state')).toHaveTextContent('未ログイン');
  });
  it('ログイン済みは「プラン・メール」と出す', () => {
    mount();
    expect(row('会社').querySelector('.account-set-state')).toHaveTextContent('Max・taro@example.co.jp');
    expect(row('大学').querySelector('.account-set-state')).toHaveTextContent('Enterprise・taro@example.ac.jp');
  });
  it('ログインし直しの途中は、プランとメールを出したまま「ブラウザで承認してください…」を添える', () => {
    mount(props({ a1: { loginRunning: true } }));
    const state = row('大学').querySelector('.account-set-state')!;
    expect(state).toHaveTextContent('Enterprise・taro@example.ac.jp');
    expect(state).toHaveTextContent('ブラウザで承認してください…');
  });
  it('初めてのログインの途中は「ブラウザで承認してください…」だけを出し、「やめる」を押すと account.login.cancel を出す', () => {
    const onAction = mount(props({ a1: { loginRunning: true, auth: { loggedIn: false, email: null, plan: null, orgName: null, checkedAt: 1 } } }));
    expect(row('大学').querySelector('.account-set-state')).toHaveTextContent(/^ブラウザで承認してください…$/);
    fireEvent.click(within(row('大学')).getByRole('button', { name: 'キャンセル' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'account.login.cancel', accountId: 'a1' }]]);
    // 途中の行には「ログイン」を出さない。
    expect(within(row('大学')).queryByRole('button', { name: 'ログイン' })).toBeNull();
  });
  it('途中でない行には「やめる」を出さない', () => {
    mount();
    expect(screen.queryByRole('button', { name: 'キャンセル' })).toBeNull();
  });
  it('未ログインの行には「ログイン」を直に出し、押すと account.login を出す', () => {
    const onAction = mount(props({ a1: { auth: { loggedIn: false, email: null, plan: null, orgName: null, checkedAt: 1 } } }));
    expect(within(row('会社')).queryByRole('button', { name: 'ログイン' })).toBeNull();
    fireEvent.click(within(row('大学')).getByRole('button', { name: 'ログイン' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'account.login', accountId: 'a1' }]]);
  });
  it('ログイン済みの行は、メニューの「ログインし直す」で account.login を出す', () => {
    const onAction = mount();
    choose('大学', '再ログイン');
    expect(onAction.mock.calls).toEqual([[{ type: 'account.login', accountId: 'a1' }]]);
  });
  it('メニューの「状態を読み直す」で account.refresh を出す', () => {
    const onAction = mount();
    choose('大学', '状態を再読み込み');
    expect(onAction.mock.calls).toEqual([[{ type: 'account.refresh', accountId: 'a1' }]]);
  });
  it('linkProblem があれば、その行の下に注意の色で 1 行出す', () => {
    mount(props({ a1: { linkProblem: 'skills がリンクでなく実体のディレクトリです' } }));
    const problem = within(row('大学')).getByText('skills がリンクでなく実体のディレクトリです');
    expect(problem).toHaveClass('account-set-problem');
    expect(within(row('会社')).queryByText('skills がリンクでなく実体のディレクトリです')).toBeNull();
  });
  it('修復できない注意には「エージェントで調査…」を出し、押すとそのアカウントの事情を渡す', () => {
    const onAction = mount(props({ a1: { linkProblem: 'skills がリンクでなく実体のディレクトリです' } }));
    expect(within(row('会社')).queryByRole('button', { name: 'エージェントで調査…' })).toBeNull();
    fireEvent.click(within(row('大学')).getByRole('button', { name: 'エージェントで調査…' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'investigate.open', op: 'accountLinks', message: 'skills がリンクでなく実体のディレクトリです', agent: 'claude-code', accountId: 'a1' }]]);
  });
  it('「修復…」が出る行には「エージェントで調査…」を出さない', () => {
    mount(props({ a1: { linkConflicts: ['settings.json'], linkProblem: '外れています' } }));
    expect(within(row('大学')).queryByRole('button', { name: 'エージェントで調査…' })).toBeNull();
  });
});

describe('AccountSettings の「修復…」（#513）', () => {
  it('linkConflicts がある行にだけ「修復…」を出し、押すと修復のダイアログを開く操作を出す', () => {
    const onAction = mount(props({ a1: { linkConflicts: ['settings.json'], linkProblem: 'settings.json が共有設定から外れています。残す方を選んで修復してください' } }));
    expect(within(row('会社')).queryByRole('button', { name: '修復…' })).toBeNull();
    fireEvent.click(within(row('大学')).getByRole('button', { name: '修復…' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'linkRepair.open', agent: 'claude-code', accountId: 'a1' }]]);
  });
  it('Codex の一覧では agent を codex にして出す', () => {
    const onAction = vi.fn();
    const dto: AccountsDto = { ...codexAccountsFixture, codex: { ...codexAccountsFixture.codex!, accounts: codexAccountsFixture.codex!.accounts.map((a) => (a.id === 'cw' ? { ...a, linkConflicts: ['config.toml'] } : a)) } };
    const list = presentCodexAccounts({ ...initialStore(), home: '/Users/taro', accounts: dto }, NOW);
    render(<ActionRoot onAction={onAction}><AccountSettings list={list} colors={ACCOUNT_COLORS} agent="codex" /></ActionRoot>);
    fireEvent.click(screen.getByRole('button', { name: '修復…' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'linkRepair.open', agent: 'codex', accountId: 'cw' }]]);
  });
  it('直ったら注意の 1 行と「修復…」が消える', () => {
    const view = render(<ActionRoot onAction={() => {}}><AccountSettings {...props({ a1: { linkConflicts: ['settings.json'], linkProblem: '外れています' } })} /></ActionRoot>);
    expect(screen.getByRole('button', { name: '修復…' })).toBeInTheDocument();
    view.rerender(<ActionRoot onAction={() => {}}><AccountSettings {...props()} /></ActionRoot>);
    expect(screen.queryByRole('button', { name: '修復…' })).toBeNull();
    expect(screen.queryByText('外れています')).toBeNull();
  });
});

describe('AccountSettings の「ログイン」と「やめる」の入れ替わり', () => {
  afterEach(() => { vi.useRealTimers(); });
  const OUT = { loggedIn: false, email: null, plan: null, orgName: null, checkedAt: 1 };
  const mountSwap = (before: Record<string, Partial<AccountDto>>) => {
    const onAction = vi.fn();
    const ui = (p: SettingsProps['accounts']) => <ActionRoot onAction={onAction}><AccountSettings {...p} /></ActionRoot>;
    const view = render(ui(props(before)));
    return { onAction, swap: (after: Record<string, Partial<AccountDto>>) => view.rerender(ui(props(after))) };
  };
  it('「ログイン」を押して「やめる」へ入れ替わった直後は押せず、時間が過ぎると押せる', () => {
    vi.useFakeTimers();
    const { onAction, swap } = mountSwap({ a1: { auth: OUT } });
    fireEvent.click(within(row('大学')).getByRole('button', { name: 'ログイン' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'account.login', accountId: 'a1' }]]);
    swap({ a1: { auth: OUT, loginRunning: true } });
    const stop = within(row('大学')).getByRole('button', { name: 'キャンセル' });
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(onAction).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(599); });
    expect(stop).toBeDisabled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(stop).toBeEnabled();
    fireEvent.click(stop);
    expect(onAction.mock.calls[1]).toEqual([{ type: 'account.login.cancel', accountId: 'a1' }]);
  });
  it('逆向きも同じで、「やめる」を押して「ログイン」へ戻った直後は押せない', () => {
    vi.useFakeTimers();
    const { onAction, swap } = mountSwap({ a1: { auth: OUT, loginRunning: true } });
    expect(within(row('大学')).getByRole('button', { name: 'キャンセル' })).toBeEnabled();
    fireEvent.click(within(row('大学')).getByRole('button', { name: 'キャンセル' }));
    swap({ a1: { auth: OUT } });
    const login = within(row('大学')).getByRole('button', { name: 'ログイン' });
    expect(login).toBeDisabled();
    fireEvent.click(login);
    expect(onAction).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(600); });
    expect(login).toBeEnabled();
  });
  it('はじめから出ているボタンは押せる（入れ替わっていない）', () => {
    mount(props({ a1: { auth: OUT } }));
    expect(within(row('大学')).getByRole('button', { name: 'ログイン' })).toBeEnabled();
  });
});

describe('AccountSettings の名前を変える', () => {
  it('メニューから、その行の名前がその場の入力欄になり、Enter で account.update { name } を出す', () => {
    const onAction = mount();
    choose('大学', '名前を変更');
    const input = within(row('大学')).getByRole('textbox', { name: '大学 の名前' });
    expect(input).toHaveValue('大学');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '研究室' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAction.mock.calls).toEqual([[{ type: 'account.update', accountId: 'a1', name: '研究室' }]]);
    expect(within(row('大学')).queryByRole('textbox')).toBeNull();
  });
  it('欄を出ると、変えていれば保存する', () => {
    const onAction = mount();
    choose('大学', '名前を変更');
    const input = within(row('大学')).getByRole('textbox', { name: '大学 の名前' });
    fireEvent.change(input, { target: { value: '研究室' } });
    fireEvent.blur(input);
    expect(onAction.mock.calls).toEqual([[{ type: 'account.update', accountId: 'a1', name: '研究室' }]]);
  });
  it('Esc ではやめて、何も出さない（欄を出ても保存しない）', () => {
    const onAction = mount();
    choose('大学', '名前を変更');
    const input = within(row('大学')).getByRole('textbox', { name: '大学 の名前' });
    fireEvent.change(input, { target: { value: '研究室' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(onAction).not.toHaveBeenCalled();
    expect(within(row('大学')).queryByRole('textbox')).toBeNull();
    expect(row('大学').querySelector('.account-set-name')).toHaveTextContent('大学');
  });
  it('名前が変わっていなければ、空にしたときは送らずに欄を閉じる', () => {
    const onAction = mount();
    choose('大学', '名前を変更');
    fireEvent.keyDown(within(row('大学')).getByRole('textbox'), { key: 'Enter' });
    expect(onAction).not.toHaveBeenCalled();
    choose('大学', '名前を変更');
    const input = within(row('大学')).getByRole('textbox');
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAction).not.toHaveBeenCalled();
  });
  it('変換中の Enter では確定しない', () => {
    const onAction = mount();
    choose('大学', '名前を変更');
    const input = within(row('大学')).getByRole('textbox');
    fireEvent.change(input, { target: { value: 'けんきゅう' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('AccountSettings の色を変える', () => {
  it('メニューから、5 色の点が並ぶバナーがその行に出て、押すと account.update { color } を出す', () => {
    const onAction = mount();
    expect(within(row('大学')).queryByRole('radiogroup')).toBeNull();
    choose('大学', '色を変更');
    const band = within(row('大学')).getByRole('radiogroup', { name: '大学 の色' });
    const dots = within(band).getAllByRole('radio');
    expect(dots).toHaveLength(5);
    dots.forEach((d, i) => expect(d.querySelector('.st-dot')).toHaveStyle({ color: ACCOUNT_COLORS[i]! }));
    // 選んでいる色（紫）に印が付く。
    expect(dots.filter((d) => d.getAttribute('aria-checked') === 'true')).toHaveLength(1);
    expect(within(band).getByRole('radio', { name: '紫' })).toHaveFocus();
    fireEvent.click(within(band).getByRole('radio', { name: '緑' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'account.update', accountId: 'a1', color: '#2b7048' }]]);
    // 選んだらバナーは閉じる。
    expect(within(row('大学')).queryByRole('radiogroup')).toBeNull();
  });
  it('選んでいる色を押しても何も出さず、バナーを閉じる', () => {
    const onAction = mount();
    choose('大学', '色を変更');
    fireEvent.click(within(row('大学')).getByRole('radio', { name: '紫' }));
    expect(onAction).not.toHaveBeenCalled();
    expect(within(row('大学')).queryByRole('radiogroup')).toBeNull();
  });
  it('Esc で、何も出さずにバナーを閉じる', () => {
    const onAction = mount();
    choose('大学', '色を変更');
    fireEvent.keyDown(within(row('大学')).getByRole('radiogroup'), { key: 'Escape' });
    expect(onAction).not.toHaveBeenCalled();
    expect(within(row('大学')).queryByRole('radiogroup')).toBeNull();
  });
});

describe('AccountSettings の一覧から外す', () => {
  it('最初でないアカウントは、メニューの「一覧から外す」で account.remove を出す（confirmed は付けない）', () => {
    const onAction = mount();
    choose('大学', '登録を解除');
    expect(onAction.mock.calls).toEqual([[{ type: 'account.remove', accountId: 'a1' }]]);
  });
  it('最初のアカウントでは押せず、理由「最初のアカウントは外せません」を添える（項目は消さない）', () => {
    const onAction = mount();
    fireEvent.click(within(row('会社')).getByRole('button', { name: '会社 の操作' }));
    const item = screen.getByRole('menuitem', { name: /登録を解除/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(within(item).getByText('メインアカウントは登録を解除できません')).toBeInTheDocument();
    fireEvent.click(item);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('AccountSettings の追加', () => {
  it('一覧の下に「アカウントを足す…」を置き、押すとダイアログを開く', () => {
    const onAction = mount();
    fireEvent.click(screen.getByRole('button', { name: 'アカウントを追加…' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'account.add.open' }]]);
    // 名前だけの欄は、ダイアログに移した。
    expect(screen.queryByRole('textbox', { name: 'アカウントの名前' })).toBeNull();
  });
});


describe('AccountSettings の Codex の一覧（agent="codex"）', () => {
  const codexList = () => presentCodexAccounts({ ...initialStore(), home: '/Users/taro', accounts: codexAccountsFixture }, NOW);
  const mountCodex = (list = codexList()) => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><AccountSettings agent="codex" list={list} colors={ACCOUNT_COLORS} /></ActionRoot>);
    return onAction;
  };
  it('Codex の見出しとリードで、Codex のアカウントを並べる', () => {
    mountCodex();
    expect(screen.getByRole('heading', { name: 'Codex のアカウント' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((li) => li.querySelector('.account-set-name')?.textContent)).toEqual(['個人', '会社用']);
    fireEvent.click(screen.getByRole('button', { name: 'Codex のアカウントの説明' }));
    expect(screen.getByRole('dialog', { name: 'Codex のアカウントの説明' })).toHaveTextContent('ログインだけを切り替えます。設定と会話の履歴は ~/.codex を共有します。hangar はログイン情報を読み取りません。');
  });
  it('操作は agent を付けて出す', () => {
    const onAction = mountCodex();
    choose('会社用', /再ログイン/);
    expect(onAction.mock.calls.map((c) => c[0])).toContainEqual(expect.objectContaining({ type: 'account.login', accountId: 'cw', agent: 'codex' }));
  });
});
