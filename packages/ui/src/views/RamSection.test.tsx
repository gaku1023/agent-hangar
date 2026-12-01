import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BYTES_PER_GB, translator, type RamItem } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { presentRam } from '../presenters/ram.ts';
import { LanguageRoot } from './primitives/language.tsx';
import { RAM_COMMIT_MS, RAM_POLL_MS, RamSection } from './RamSection.tsx';

const GB = BYTES_PER_GB;
const NOW = 1_000_000_000_000;
const t = translator('ja');
const item = (over: Partial<RamItem> & Pick<RamItem, 'id' | 'name'>): RamItem => ({ kind: 'lmstudio', source: 'LM Studio', bytes: GB, owned: true, busy: false, lastUsedAt: NOW - 3 * 60_000, ...over });
const items = [
  item({ id: 'translate', kind: 'translate', name: '翻訳', source: 'MLX', bytes: 2.6 * GB }),
  item({ id: 'lmstudio:a', name: 'qwen3.8-27b', bytes: 16 * GB, busy: true }),
  item({ id: 'engine:vv', kind: 'engine', name: 'VOICEVOX', source: 'エンジン', bytes: 1.4 * GB, owned: false, lastUsedAt: null }),
];
const ramOf = (limitGb: number | null) => presentRam({ physicalBytes: 64 * GB, limitBytes: limitGb === null ? null : limitGb * GB, items, at: NOW }, limitGb, t, NOW);

const mount = (limitGb: number | null) => {
  const onAction = vi.fn();
  const r = render(<LanguageRoot language="ja"><ActionRoot onAction={onAction}><RamSection ram={ramOf(limitGb)} /></ActionRoot></LanguageRoot>);
  return { onAction, ...r, update: (l: number | null) => r.rerender(<LanguageRoot language="ja"><ActionRoot onAction={onAction}><RamSection ram={ramOf(l)} /></ActionRoot></LanguageRoot>) };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('RAM の節', () => {
  it('開いたとき取り直し、開いている間は数秒ごとに取り直す。閉じたら止める', () => {
    const { onAction, unmount } = mount(null);
    const loads = () => onAction.mock.calls.filter((c) => c[0].type === 'ram.load').length;
    expect(loads()).toBe(1);
    act(() => { vi.advanceTimersByTime(RAM_POLL_MS * 2); });
    expect(loads()).toBe(3);
    unmount();
    act(() => { vi.advanceTimersByTime(RAM_POLL_MS * 2); });
    expect(loads()).toBe(3);
  });
  it('合計、行の名前、大きさ、2 行目を出す。段の見出しは付けない', () => {
    mount(null);
    expect(screen.getByText('20.0')).toBeInTheDocument();
    expect(screen.getByText('qwen3.8-27b')).toBeInTheDocument();
    expect(screen.getByText('16.0 GB')).toBeInTheDocument();
    expect(screen.getByText('使用中')).toBeInTheDocument();
    expect(screen.getByText('3 分前')).toBeInTheDocument();
    expect(screen.queryByText('hangar が起動したもの')).toBeNull();
  });
  it('操作は LM Studio が「アンロード」、翻訳が「停止」。外の行には無く、使用中は押せない', () => {
    const { onAction } = mount(null);
    expect(screen.queryByRole('button', { name: /VOICEVOX/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'アンロード qwen3.8-27b' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '停止 翻訳' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'ram.stop', id: 'translate' });
  });
  it('上限なしは「なし」でスイッチは切、スライダーは出ない。上限ありは値とスライダーが出る', () => {
    const { update } = mount(null);
    expect(screen.getByText('なし')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '上限' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryAllByRole('slider').filter((e) => e.tagName === 'INPUT')).toHaveLength(0);
    update(32);
    expect(screen.getAllByText('32 GB').length).toBeGreaterThan(0);
    expect(screen.getByRole('switch', { name: '上限' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryAllByRole('slider').filter((e) => e.tagName === 'INPUT')).toHaveLength(1);
  });
  it('超過のとき、節に data-over が付く', () => {
    const { container, update } = mount(32);
    expect(container.querySelector('[data-over]')).toBeNull();
    update(8);
    expect(container.querySelector('section[data-over]')).not.toBeNull();
  });
  it('スイッチを入れると、物理メモリの半分で上限を保存する。切ると null', () => {
    const { onAction, update } = mount(null);
    fireEvent.click(screen.getByRole('switch', { name: '上限' }));
    act(() => { vi.advanceTimersByTime(RAM_COMMIT_MS + 10); });
    expect(onAction).toHaveBeenCalledWith({ type: 'settings.update', patch: { ramLimitGb: 32 } });
    update(32);
    fireEvent.click(screen.getByRole('switch', { name: '上限' }));
    act(() => { vi.advanceTimersByTime(RAM_COMMIT_MS + 10); });
    expect(onAction).toHaveBeenCalledWith({ type: 'settings.update', patch: { ramLimitGb: null } });
  });
  it('スライダーを動かしている間は送らず、止まってから 1 回だけ送る', () => {
    const { onAction } = mount(32);
    const range = screen.getAllByRole('slider').find((e) => e.tagName === 'INPUT')!;
    fireEvent.change(range, { target: { value: '40' } });
    fireEvent.change(range, { target: { value: '44' } });
    const saves = () => onAction.mock.calls.filter((c) => c[0].type === 'settings.update');
    expect(saves()).toHaveLength(0);
    act(() => { vi.advanceTimersByTime(RAM_COMMIT_MS + 10); });
    expect(saves()).toEqual([[{ type: 'settings.update', patch: { ramLimitGb: 44 } }]]);
  });
  it('バーの上限の線はキーボードで 2 GB ずつ動かせる', () => {
    const { onAction } = mount(32);
    const line = screen.getAllByRole('slider').find((e) => e.tagName !== 'INPUT')!;
    expect(line).toHaveAttribute('aria-valuenow', '32');
    fireEvent.keyDown(line, { key: 'ArrowRight' });
    act(() => { vi.advanceTimersByTime(RAM_COMMIT_MS + 10); });
    expect(onAction).toHaveBeenCalledWith({ type: 'settings.update', patch: { ramLimitGb: 34 } });
  });
});
