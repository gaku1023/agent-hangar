import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { UiAction } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { syncFixture } from '../test/syncProps.ts';
import { SyncStatus } from './SyncStatus.tsx';

const show = (badge: { ask?: number }, onAction: (i: UiAction) => void = () => {}) => render(
  <ActionRoot onAction={onAction}>
    <SyncStatus {...syncFixture({ badge: { ask: badge.ask ? { n: badge.ask, label: `確認が必要な設定が ${badge.ask} 件あります` } : null } })} />
  </ActionRoot>,
);

describe('ヘッダの設定の同期のバッジ（P1）', () => {
  it('確認の件数だけをバッジで出す。0 のバッジは出さない', () => {
    show({ ask: 3 });
    expect(screen.getByRole('button', { name: '確認が必要な設定が 3 件あります' })).toHaveAttribute('data-kind', 'ask');
  });
  it('バッジが無い props では何も足さない', () => {
    render(<ActionRoot onAction={() => {}}><SyncStatus {...syncFixture()} /></ActionRoot>);
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('押すと設定の同期の節へ移る', () => {
    const onAction = vi.fn();
    show({ ask: 2 }, onAction);
    fireEvent.click(screen.getByRole('button', { name: /確認が必要な設定/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'nav.go', to: { name: 'settings', at: 'sync' } });
  });
});
