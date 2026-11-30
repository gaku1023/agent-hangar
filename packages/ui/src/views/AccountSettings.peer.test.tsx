import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PeerLoginDto } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { presentAccounts } from '../presenters/accounts.ts';
import { ACCOUNT_COLORS, type AccountSettingsProps } from '../presenters/settings.ts';
import type { PeerLoginResult } from '../store/store.ts';
import { initialStore } from '../store/store.ts';
import { accountsFixture } from '../test/accounts.ts';
import { AccountSettings } from './AccountSettings.tsx';

const NOW = new Date(2026, 9, 6, 12, 0).getTime();
const URL_ = 'https://claude.ai/oauth/authorize?z-PEER';
const peer = (over: Partial<PeerLoginDto> = {}): PeerLoginDto => ({ deviceId: 'd1', deviceName: 'MacBook', accountName: '大学', loggedIn: false, email: null, plan: null, running: false, url: null, rejected: 0, reachable: true, ...over });
const list = () => presentAccounts({ ...initialStore(), home: '/Users/taro', accounts: accountsFixture }, NOW);
const props = (peers: PeerLoginDto[], peerResult: PeerLoginResult | null = null): AccountSettingsProps => ({ list: list(), colors: ACCOUNT_COLORS, peers, peerResult });
const result = (n: number, op: PeerLoginResult['op'], outcome: PeerLoginResult['outcome']): PeerLoginResult => ({ deviceId: 'd1', account: '大学', op, n, outcome });
const mount = (p: AccountSettingsProps) => {
  const onAction = vi.fn();
  const ui = (q: AccountSettingsProps) => <ActionRoot onAction={onAction}><AccountSettings {...q} /></ActionRoot>;
  const view = render(ui(p));
  return { onAction, update: (q: AccountSettingsProps) => view.rerender(ui(q)) };
};
const peerRow = (pc: string) => screen.getByText(pc, { selector: '.account-set-dir' }).closest('.account-set-peer') as HTMLElement;
const loginButton = () => within(peerRow('MacBook')).getByRole('button', { name: 'ログイン' });

afterEach(() => { vi.useRealTimers(); });

describe('AccountSettings の別の PC の行', () => {
  it('手元の同じ名前の行の下に、PC の名前と「未ログイン」と「ログイン」の行を並べる', () => {
    mount(props([peer()]));
    const li = screen.getByRole('button', { name: '大学 の操作' }).closest('li')!;
    const r = within(li).getByText('MacBook', { selector: '.account-set-dir' }).closest('.account-set-peer') as HTMLElement;
    expect(within(r).getByText('未ログイン')).toBeInTheDocument();
    expect(within(r).getByRole('button', { name: 'ログイン' })).toBeEnabled();
  });

  it('手元に無い名前は、名前だけの行を手元の行の後に置き、その下に PC の行を置く', () => {
    mount(props([peer({ accountName: '研究室' })]));
    const items = screen.getAllByRole('listitem');
    const last = items[items.length - 1]!;
    expect(within(last).getByText('研究室')).toBeInTheDocument();
    expect(within(last).queryByRole('button', { name: /の操作/ })).toBeNull();
    expect(within(last).getByText('MacBook', { selector: '.account-set-dir' })).toBeInTheDocument();
  });

  it('届かない PC の行は薄くし、ログインを押せなくする', () => {
    const { onAction } = mount(props([peer({ reachable: false })]));
    expect(loginButton()).toBeDisabled();
    fireEvent.click(loginButton());
    expect(onAction).not.toHaveBeenCalled();
    expect(peerRow('MacBook').querySelector('.account-set-row')).toHaveAttribute('data-off', 'true');
  });

  it('ログインを押すと start を頼み、ボタンの中が回る印になって押せない。running と url が届くまで回る', () => {
    const { onAction, update } = mount(props([peer()]));
    fireEvent.click(loginButton());
    expect(onAction.mock.calls).toEqual([[{ type: 'account.peerLogin', deviceId: 'd1', account: '大学', op: 'start' }]]);
    expect(loginButton()).toBeDisabled();
    expect(loginButton().querySelector('.btn-spin')).not.toBeNull();
    // 答えが ok でも、同期で running が届くまでは回ったまま。
    update(props([peer()], result(1, 'start', { ok: true })));
    expect(loginButton().querySelector('.btn-spin')).not.toBeNull();
    expect(screen.queryByRole('textbox', { name: '認証コード' })).toBeNull();
    update(props([peer({ running: true, url: URL_ })], result(1, 'start', { ok: true })));
    const r = peerRow('MacBook');
    expect(within(r).getByRole('button', { name: 'キャンセル' })).toBeEnabled();
    expect(within(r.closest('li')!).getByRole('link', { name: 'ブラウザで開く' })).toHaveAttribute('href', URL_);
  });

  it('running でも url が無い間は、コード欄を出さず回る印のまま', () => {
    const { update } = mount(props([peer()]));
    fireEvent.click(loginButton());
    update(props([peer({ running: true, url: null })]));
    expect(screen.queryByRole('textbox', { name: '認証コード' })).toBeNull();
    expect(loginButton().querySelector('.btn-spin')).not.toBeNull();
  });

  it('断られたら回る印をやめ、行の下に message を赤い 1 行で出し、数秒で消す', () => {
    vi.useFakeTimers();
    const { update } = mount(props([peer()]));
    fireEvent.click(loginButton());
    update(props([peer()], result(1, 'start', { ok: false, reason: 'refused-by-setting', message: 'MacBook は起動を受けない設定です' })));
    expect(loginButton()).toBeEnabled();
    expect(loginButton().querySelector('.btn-spin')).toBeNull();
    expect(screen.getByText('MacBook は起動を受けない設定です')).toHaveClass('account-set-problem');
    act(() => { vi.advanceTimersByTime(7000); });
    expect(screen.queryByText('MacBook は起動を受けない設定です')).toBeNull();
  });

  it('押してから 30 秒、行が running にならなければ回る印をやめる', () => {
    vi.useFakeTimers();
    mount(props([peer()]));
    fireEvent.click(loginButton());
    act(() => { vi.advanceTimersByTime(31_000); });
    expect(loginButton()).toBeEnabled();
    expect(loginButton().querySelector('.btn-spin')).toBeNull();
  });

  it('コードを送ると code を url と一緒に頼む。違うコードの断りは欄の赤い枠線、それ以外の断りは行の下の 1 行', () => {
    const running = peer({ running: true, url: URL_ });
    const { onAction, update } = mount(props([running]));
    fireEvent.change(screen.getByRole('textbox', { name: '認証コード' }), { target: { value: ' abc ' } });
    fireEvent.click(screen.getByRole('button', { name: '送信' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'account.peerLogin', deviceId: 'd1', account: '大学', op: 'code', code: 'abc', url: URL_ }]]);
    update(props([running], result(1, 'code', { ok: false, reason: 'code-rejected', message: 'コードが違います' })));
    expect(screen.getByRole('textbox', { name: '認証コード' })).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('コードが違います')).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: '認証コード' }), { target: { value: 'next' } });
    fireEvent.click(screen.getByRole('button', { name: '送信' }));
    update(props([running], result(2, 'code', { ok: false, reason: 'login-not-running', message: 'ログインが終わっています' })));
    expect(screen.getByText('ログインが終わっています')).toHaveClass('account-set-problem');
  });

  it('行の rejected が増えても欄の赤い枠線になる', () => {
    const { update } = mount(props([peer({ running: true, url: URL_ })]));
    update(props([peer({ running: true, url: URL_, rejected: 1 })]));
    expect(screen.getByRole('textbox', { name: '認証コード' })).toHaveAttribute('aria-invalid', 'true');
  });

  it('キャンセルは cancel を頼む', () => {
    const { onAction } = mount(props([peer({ running: true, url: URL_ })]));
    fireEvent.click(within(peerRow('MacBook')).getByRole('button', { name: 'キャンセル' }));
    expect(onAction.mock.calls).toEqual([[{ type: 'account.peerLogin', deviceId: 'd1', account: '大学', op: 'cancel' }]]);
  });
});
