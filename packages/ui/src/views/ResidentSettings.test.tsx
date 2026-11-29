import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ResidentBridge } from '../runtime/resident.ts';
import { ResidentSettings } from './ResidentSettings.tsx';
import { ResidentContext } from './residentApi.ts';

function setup(bridge: ResidentBridge | null) {
  return render(<ResidentContext.Provider value={bridge}><ResidentSettings /></ResidentContext.Provider>);
}
const bridgeOf = (v = { keepRunning: false, openAtLogin: false }): ResidentBridge & { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> } => ({
  get: vi.fn(async () => v),
  set: vi.fn(async (n: { keepRunning: boolean; openAtLogin: boolean }) => n),
});

describe('設定の常駐の節', () => {
  it('デスクトップアプリの Rust 側が無ければ何も出さない', () => {
    const { container } = setup(null);
    expect(container.textContent).toBe('');
  });
  it('命令が失敗する古いアプリ本体では節を出さない', async () => {
    const b = { get: vi.fn(async () => { throw new Error('unknown command'); }), set: vi.fn() };
    const { container } = setup(b);
    await act(async () => {});
    expect(b.get).toHaveBeenCalled();
    expect(container.textContent).toBe('');
  });
  it('切のときはスイッチだけで、ログイン時に起動は出さない', async () => {
    setup(bridgeOf());
    expect(await screen.findByRole('switch', { name: 'ウィンドウを閉じてもバックグラウンドで実行' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('switch', { name: 'ログイン時に起動' })).toBeNull();
  });
  it('オンにするとRust 側へ送り、下にログイン時に起動が開く', async () => {
    const b = bridgeOf();
    setup(b);
    fireEvent.click(await screen.findByRole('switch', { name: 'ウィンドウを閉じてもバックグラウンドで実行' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'ログイン時に起動' })).toHaveAttribute('aria-checked', 'false'));
    expect(b.set).toHaveBeenCalledWith({ keepRunning: true, openAtLogin: false });
    fireEvent.click(screen.getByRole('switch', { name: 'ログイン時に起動' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'ログイン時に起動' })).toHaveAttribute('aria-checked', 'true'));
    expect(b.set).toHaveBeenLastCalledWith({ keepRunning: true, openAtLogin: true });
  });
  it('オフにすると、ログイン時に起動も切にして閉じる', async () => {
    const b = bridgeOf({ keepRunning: true, openAtLogin: true });
    setup(b);
    expect(await screen.findByRole('switch', { name: 'ログイン時に起動' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('switch', { name: 'ウィンドウを閉じてもバックグラウンドで実行' }));
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'ログイン時に起動' })).toBeNull());
    expect(b.set).toHaveBeenCalledWith({ keepRunning: false, openAtLogin: false });
  });
  it('Rust 側が断ったら元の値のままにして、断りの文を出す', async () => {
    const b = bridgeOf();
    b.set.mockRejectedValueOnce(new Error('登録できませんでした'));
    setup(b);
    fireEvent.click(await screen.findByRole('switch', { name: 'ウィンドウを閉じてもバックグラウンドで実行' }));
    expect(await screen.findByText('登録できませんでした')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'ウィンドウを閉じてもバックグラウンドで実行' })).toHaveAttribute('aria-checked', 'false');
  });
});
