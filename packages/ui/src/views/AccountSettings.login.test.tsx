import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AccountDto, AccountsDto } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { presentAccounts } from '../presenters/accounts.ts';
import { ACCOUNT_COLORS, type SettingsProps } from '../presenters/settings.ts';
import { initialStore } from '../store/store.ts';
import { accountsFixture } from '../test/accounts.ts';
import { AccountSettings } from './AccountSettings.tsx';

const NOW = new Date(2026, 9, 6, 12, 0).getTime();
const OUT = { loggedIn: false, email: null, plan: null, orgName: null, checkedAt: 1 };
const URL_ = 'https://claude.ai/oauth/authorize?z-EXAMPLE';

function props(over: Record<string, Partial<AccountDto>>): SettingsProps['accounts'] {
  const dto: AccountsDto = { ...accountsFixture, accounts: accountsFixture.accounts.map((a) => ({ ...a, ...over[a.id] })) };
  return { list: presentAccounts({ ...initialStore(), home: '/Users/taro', accounts: dto }, NOW), colors: ACCOUNT_COLORS };
}
const row = (name: string) => screen.getByRole('button', { name: `${name} の操作` }).closest('li')!;
const running = (login: AccountDto['login']) => ({ a1: { auth: OUT, loginRunning: true, login } });
const mountLogin = (before: Record<string, Partial<AccountDto>>) => {
  const onAction = vi.fn();
  const ui = (p: SettingsProps['accounts']) => <ActionRoot onAction={onAction}><AccountSettings {...p} /></ActionRoot>;
  const view = render(ui(props(before)));
  return { onAction, update: (after: Record<string, Partial<AccountDto>>) => view.rerender(ui(props(after))) };
};

describe('AccountSettings の認証コード（claude auth login の画面の URL）', () => {
  it('URL が読めるまでは出さない', () => {
    mountLogin(running({ method: 'code' }));
    expect(within(row('大学')).queryByRole('link', { name: 'ブラウザで開く' })).toBeNull();
    expect(within(row('大学')).queryByRole('textbox', { name: '認証コード' })).toBeNull();
  });

  it('URL があれば行の下に「ブラウザで開く」と URL のコピー、認証コードの欄と「送信」を出し、送ると account.login.code を出す', () => {
    const { onAction } = mountLogin(running({ method: 'code', verificationUrl: URL_ }));
    const r = row('大学');
    expect(within(r).getByRole('link', { name: 'ブラウザで開く' })).toHaveAttribute('href', URL_);
    expect(within(r).getByRole('button', { name: 'URL をコピー' })).toBeInTheDocument();
    const send = within(r).getByRole('button', { name: '送信' });
    expect(send).toBeDisabled();
    fireEvent.change(within(r).getByRole('textbox', { name: '認証コード' }), { target: { value: ' abc#def ' } });
    fireEvent.click(send);
    expect(onAction.mock.calls).toEqual([[{ type: 'account.login.code', accountId: 'a1', code: 'abc#def', url: URL_ }]]);
    // 「やめる」は今どおり行に残る。
    expect(within(r).getByRole('button', { name: 'キャンセル' })).toBeInTheDocument();
  });

  it('断りの数が増えたら、欄を無効の印にする。書き直すと外れる', () => {
    const { update } = mountLogin(running({ method: 'code', verificationUrl: URL_ }));
    const input = () => within(row('大学')).getByRole('textbox', { name: '認証コード' });
    fireEvent.change(input(), { target: { value: 'bad' } });
    update(running({ method: 'code', verificationUrl: URL_, rejected: 1 }));
    expect(input()).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(input(), { target: { value: 'bad2' } });
    expect(input()).not.toHaveAttribute('aria-invalid');
  });

  it('Codex の確認コードの方法には出さない', () => {
    mountLogin(running({ method: 'deviceCode', verificationUrl: URL_, userCode: 'AB-CD' }));
    expect(screen.queryByRole('textbox', { name: '認証コード' })).toBeNull();
  });
});
