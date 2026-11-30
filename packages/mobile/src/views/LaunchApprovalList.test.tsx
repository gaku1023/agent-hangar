// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AskError } from '../ask.ts';
import { launchApprovalRowsOf, type LaunchApprovalRow } from '../inbox.ts';
import type { Keyring, Pairing } from '../store.ts';
import { LaunchApprovalList } from './LaunchApprovalList.tsx';

afterEach(cleanup);

const row = (o: Partial<LaunchApprovalRow> = {}): LaunchApprovalRow => ({
  id: 'l1', from: '調べ役', device: null, title: 'x をアンロードしてロードしますか？', body: 'メモリが足りません。', hint: null, state: 'pending', deviceId: 'pc', alive: true,
  choices: [{ id: 'unload', label: 'アンロードしてロード', choice: { unload: ['i1'] }, primary: true }, { id: 'skip', label: 'そのまま開始', choice: { skip: true }, primary: false }],
  ...o,
});
const show = (rows: LaunchApprovalRow[], ask: Parameters<typeof LaunchApprovalList>[0]['ask'], onAnswered = vi.fn()) =>
  render(<LaunchApprovalList rows={rows} pairing={{} as Pairing} keys={new Map() as unknown as Keyring} ask={ask} onAnswered={onAnswered} />);

describe('スマホの起動の承認待ち', () => {
  it('行が無ければ何も描かない', () => {
    expect(show([], vi.fn()).container.firstChild).toBeNull();
  });
  it('依頼元、PC の名前、見出し、本文を出す', () => {
    show([row({ device: '別の PC' })], vi.fn());
    expect(screen.getByText('x をアンロードしてロードしますか？')).toBeTruthy();
    expect(screen.getByText('メモリが足りません。')).toBeTruthy();
    expect(screen.getByText('調べ役')).toBeTruthy();
    expect(screen.getByText('別の PC')).toBeTruthy();
  });
  it('答えのボタンで choice を送り、読み直す', async () => {
    const ask = vi.fn(async () => ({ launchApproval: 'launched' as const })); const onAnswered = vi.fn();
    show([row()], ask, onAnswered);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'アンロードしてロード' })); });
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ id: 'l1' }), { choice: { unload: ['i1'] } });
    expect(onAnswered).toHaveBeenCalled();
  });
  it('中止で cancel を送る', async () => {
    const ask = vi.fn(async () => ({ launchApproval: 'cancelled' as const }));
    show([row()], ask);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '中止' })); });
    expect(ask).toHaveBeenCalledWith(expect.anything(), { cancel: true });
  });
  it('起動中の行は答えのボタンを出さない', () => {
    show([row({ state: 'launching', choices: [] })], vi.fn());
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('PC が見えないときは押せず、つながらない答えは理由を出す', async () => {
    show([row({ alive: false })], vi.fn());
    expect((screen.getByRole('button', { name: '中止' }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    const ask = vi.fn(async () => { throw new AskError('pc-offline'); });
    show([row()], ask);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '中止' })); });
    expect(screen.getByText('PC につながっていません')).toBeTruthy();
  });
});

describe('受信箱の起動の承認待ちの行', () => {
  it('形の合う行だけを PC の印つきで読む', () => {
    const rows = launchApprovalRowsOf([
      { id: 'a', from: null, device: 'B', title: 't', body: 'b', hint: null, state: 'launching', choices: [] },
      { id: '', title: 't' },
      { id: 'c', title: 't', body: 'b', state: 'pending', choices: [{ id: 'skip', label: 'そのまま開始', choice: { skip: true }, primary: false }, { id: 'bad' }] },
    ], 'pc', true);
    expect(rows.map((r) => r.id)).toEqual(['a', 'c']);
    expect(rows[0]).toMatchObject({ device: 'B', state: 'launching', deviceId: 'pc', alive: true });
    expect(rows[1]!.choices).toHaveLength(1);
  });
  it('配列でなければ空', () => {
    expect(launchApprovalRowsOf(undefined, 'pc', true)).toEqual([]);
  });
});
