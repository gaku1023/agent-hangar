import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TranslateSetupDto } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { LanguageRoot } from './primitives/language.tsx';
import { TranslateRow } from './TranslateSetup.tsx';

const dto = (state: TranslateSetupDto['state'], over: Partial<TranslateSetupDto> = {}): TranslateSetupDto => ({ state, received: 0, total: 1_838_360_534, ...over });
const mount = (setup: TranslateSetupDto | undefined, on = false) => {
  const onAction = vi.fn();
  const onChange = vi.fn();
  const ui = (s: TranslateSetupDto | undefined, o: boolean) => <LanguageRoot language="ja"><ActionRoot onAction={onAction}><TranslateRow on={o} setup={s} onChange={onChange} /></ActionRoot></LanguageRoot>;
  const r = render(ui(setup, on));
  return { onAction, onChange, set: (s: TranslateSetupDto, o = false) => { r.rerender(ui(s, o)); } };
};

describe('設定の翻訳の行（Windows の導入）', () => {
  it('導入の状態が無い PC では、ふつうのスイッチである', () => {
    const { onChange } = mount(undefined);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('導入がまだなら、設定を変えずに同意を開き、同意するとダウンロードを始める', () => {
    const { onAction, onChange } = mount(dto('none'), true);
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'PLaMo Community License' }).getAttribute('href')).toMatch(/license-ja$/);
    fireEvent.click(screen.getByRole('button', { name: '同意してダウンロード（1.8 GB）' }));
    expect(onAction.mock.calls[0]![0]).toEqual({ type: 'translate.setup', op: 'start' });
  });

  it('進みを出し、中断したら理由と再開を出し、済んだら閉じてスイッチを入にする', () => {
    const { onAction, set } = mount(dto('downloading', { received: 919_180_267 }));
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
    expect(screen.getByText('0.92 GB / 1.84 GB')).toBeTruthy();
    set(dto('failed', { received: 919_180_267, error: 'network' }));
    expect(screen.getByRole('alert').textContent).toBe('ダウンロードが中断しました');
    fireEvent.click(screen.getByRole('button', { name: '再開' }));
    expect(onAction.mock.calls.at(-1)![0]).toEqual({ type: 'translate.setup', op: 'start' });
    set(dto('ready'), true);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  it('中止を押すと中止を頼む', () => {
    const { onAction } = mount(dto('downloading'));
    fireEvent.click(screen.getByRole('button', { name: '中止' }));
    expect(onAction.mock.calls[0]![0]).toEqual({ type: 'translate.setup', op: 'cancel' });
  });
});
