import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { UiAction } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { OpenWithSettings } from './OpenWithSettings.tsx';

const ui = (table: Record<string, 'browser'>, onAction: (a: UiAction) => void = () => {}) =>
  render(<ActionRoot onAction={onAction}><OpenWithSettings table={table} /></ActionRoot>);
const rows = () => screen.queryAllByRole('listitem');

describe('パスの開き先の欄', () => {
  it('表の行を、拡張子（等幅）と選択と外すボタンで並べる。空なら行は無く、見出しと追加の行だけ', () => {
    const { rerender } = ui({});
    expect(screen.getByText('パスの開き先')).toBeInTheDocument();
    expect(rows()).toHaveLength(0);
    rerender(<ActionRoot onAction={() => {}}><OpenWithSettings table={{ '.pdf': 'browser', '.html': 'browser' }} /></ActionRoot>);
    expect(rows().map((r) => r.querySelector('.openwith-ext')!.textContent)).toEqual(['.pdf', '.html']);
    expect(rows()[0]!.querySelector('.openwith-ext')).toHaveClass('mono');
    const sel = within(rows()[0]!).getByRole('combobox') as HTMLSelectElement;
    expect(sel.value).toBe('browser');
    expect([...sel.options].map((o) => o.textContent)).toEqual(['デフォルトのアプリ', 'ブラウザ']);
    expect(within(rows()[0]!).getByRole('button', { name: '.pdf を解除する' })).toBeInTheDocument();
  });
  it('行の選択を既定のアプリへ変えると、その拡張子を null で外す', () => {
    const onAction = vi.fn();
    ui({ '.pdf': 'browser' }, onAction);
    fireEvent.change(within(rows()[0]!).getByRole('combobox'), { target: { value: 'os' } });
    expect(onAction).toHaveBeenCalledWith({ type: 'settings.update', patch: { openWith: { '.pdf': null } } });
  });
  it('× で外すのも null。畳む動きのあとに送る', async () => {
    const onAction = vi.fn();
    ui({ '.pdf': 'browser' }, onAction);
    fireEvent.click(screen.getByRole('button', { name: '.pdf を解除する' }));
    await vi.waitFor(() => expect(onAction).toHaveBeenCalledWith({ type: 'settings.update', patch: { openWith: { '.pdf': null } } }));
  });
  it('追加の行：拡張子を打って選び、追加で変えた鍵だけを送る。点なし・大文字でも .xxx の小文字にそろえ、送ったら欄を空にする', () => {
    const onAction = vi.fn();
    ui({}, onAction);
    const input = screen.getByRole('textbox', { name: '拡張子' }) as HTMLInputElement;
    const add = screen.getByRole('button', { name: '追加' });
    expect(add).toBeDisabled();
    fireEvent.change(input, { target: { value: 'PDF' } });
    expect(add).toBeEnabled();
    fireEvent.click(add);
    expect(onAction).toHaveBeenCalledWith({ type: 'settings.update', patch: { openWith: { '.pdf': 'browser' } } });
    expect(input.value).toBe('');
  });
  it('拡張子の形が悪いものは追加できない', () => {
    ui({});
    fireEvent.change(screen.getByRole('textbox', { name: '拡張子' }), { target: { value: 'a b' } });
    expect(screen.getByRole('button', { name: '追加' })).toBeDisabled();
  });
  it('Enter でも追加する', () => {
    const onAction = vi.fn();
    ui({}, onAction);
    const input = screen.getByRole('textbox', { name: '拡張子' });
    fireEvent.change(input, { target: { value: '.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAction).toHaveBeenCalledWith({ type: 'settings.update', patch: { openWith: { '.md': 'browser' } } });
  });
});
