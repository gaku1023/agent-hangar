import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import type { SessionRowProps } from '../presenters/row.ts';
import { SessionRows } from './SessionRows.tsx';

const row = (id: string, over: Partial<SessionRowProps> = {}): SessionRowProps => ({ id, name: 'n' + id, oneLiner: 'one', projectName: 'alpha', live: null, aside: false, stateLabel: '', summaryState: null, model: '', effort: '', when: '3 分前', whenAbs: '2026-09-01 10:00', filesChanged: 0, prUrl: null, hasTranscript: true, cost: '', runId: null, transcript: 'present', state: null, returnOn: null, returnTime: null, overdueDays: null, returnDue: false, returnPastMin: null, setBy: null, ...over });
const rowsEl = (id: string) => screen.getByText('n' + id).closest('[role="row"]') as HTMLElement;
const mount = (rows: SessionRowProps[], onAction = vi.fn()) => ({ ...render(<ActionRoot onAction={onAction}><SessionRows rows={rows} height={600} variant="project" /></ActionRoot>), onAction });

describe('一覧の入れ子', () => {
  it('子の行は深さの印を持ち、字下げの幅と線の本数をそれで決める。行の高さは変えない', () => {
    mount([row('p', { nest: { depth: 0, toggle: { open: true, dots: [] } } }), row('c', { nest: { depth: 1, toggle: null } }), row('x')]);
    expect(rowsEl('c').getAttribute('data-depth')).toBe('1');
    expect(rowsEl('c').style.getPropertyValue('--depth')).toBe('1');
    expect(rowsEl('x').hasAttribute('data-depth')).toBe(false);
  });
  it('子を持つ行だけに開閉の位置がある。押すと sidebar.fold を出し、行は開かない', () => {
    const { onAction } = mount([row('p', { nest: { depth: 0, toggle: { open: true, dots: [] } } }), row('c', { nest: { depth: 1, toggle: null } })]);
    expect(document.querySelectorAll('.row-fold')).toHaveLength(1);
    const btn = rowsEl('p').querySelector('.row-fold') as HTMLElement;
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(btn);
    expect(onAction).toHaveBeenCalledWith({ type: 'sidebar.fold', key: 'spawn:p', open: false });
    expect(onAction).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session.open' }));
  });
  it('折りたたんだ行は名前の右に子孫ごとの丸を並べる', () => {
    mount([row('p', { nest: { depth: 0, toggle: { open: false, dots: [{ live: 'busy', aside: false, reason: null }, { live: null, aside: false, reason: null }] } } })]);
    expect([...rowsEl('p').querySelectorAll('.row-kidot')].map((d) => d.getAttribute('data-status'))).toEqual(['busy', 'ended']);
    expect(rowsEl('p').querySelector('.row-fold')).toHaveAttribute('aria-expanded', 'false');
  });
  it('← で折りたたみ、→ で開く（カーソルの行）', () => {
    const { onAction } = mount([row('p', { nest: { depth: 0, toggle: { open: true, dots: [] } } })]);
    const r = rowsEl('p');
    act(() => r.focus());
    fireEvent.keyDown(r, { key: 'ArrowRight' });
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.keyDown(r, { key: 'ArrowLeft' });
    expect(onAction).toHaveBeenCalledWith({ type: 'sidebar.fold', key: 'spawn:p', open: false });
  });
});

describe('ミュートの子のまとめのチップ', () => {
  const dot = (live: 'busy' | 'waiting' | null) => ({ live, aside: false, reason: null });
  const parent = (open: boolean, n = 3) => row('p', { nest: { depth: 0, toggle: null, muted: { open, count: n, dots: Array.from({ length: n }, (_, i) => dot(i === 0 ? 'busy' : null)) } } });
  it('親の行に 1 つだけ置き、丸（子の状態）と数と開閉の状態を持つ。ラベルは件数つき', () => {
    mount([parent(false), row('x')]);
    const chips = document.querySelectorAll('.row-mutekids');
    expect(chips).toHaveLength(1);
    const chip = rowsEl('p').querySelector('.row-mutekids') as HTMLElement;
    expect(chip).toHaveAttribute('aria-expanded', 'false');
    expect(chip.getAttribute('aria-label')).toContain('3');
    expect([...chip.querySelectorAll('.dot')].map((d) => d.getAttribute('data-status'))).toEqual(['busy', 'ended', 'ended']);
    expect(chip.querySelector('.row-mutekids-n')).toHaveTextContent('3');
  });
  it('丸は 6 つまでで、数は全部を数える', () => {
    mount([parent(false, 19)]);
    const chip = rowsEl('p').querySelector('.row-mutekids') as HTMLElement;
    expect(chip.querySelectorAll('.dot')).toHaveLength(6);
    expect(chip.querySelector('.row-mutekids-n')).toHaveTextContent('19');
  });
  it('押すと、閉じていれば開く操作を、開いていれば閉じる操作を出す。行は開かない', () => {
    const closed = mount([parent(false)]);
    fireEvent.click(rowsEl('p').querySelector('.row-mutekids') as HTMLElement);
    expect(closed.onAction).toHaveBeenCalledWith({ type: 'sidebar.fold', key: 'spawn-muted:p', open: false });
    expect(closed.onAction).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session.open' }));
    closed.unmount();
    const opened = mount([parent(true)]);
    fireEvent.click(rowsEl('p').querySelector('.row-mutekids') as HTMLElement);
    expect(opened.onAction).toHaveBeenCalledWith({ type: 'sidebar.fold', key: 'spawn-muted:p', open: true });
  });
  it('ミュートの子が無い行にはチップを置かない', () => {
    mount([row('p', { nest: { depth: 0, toggle: { open: true, dots: [] } } })]);
    expect(document.querySelector('.row-mutekids')).toBeNull();
  });
});
