import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import type { HeldReview as HeldReviewModel } from '../presenters/home.ts';
import { HeldReview } from './HeldReview.tsx';
import { LanguageRoot } from './primitives/language.tsx';

const one: HeldReviewModel = {
  id: 'h1', sessionId: 's1', context: '検索結果を新しい順にも並べられるようにしました。',
  questions: [{ header: '並びの既定', question: '既定の並びは？', options: [{ label: '一致順', description: '今のまま' }, { label: '新しい順', description: null }], chosen: '一致順' }],
};
const two: HeldReviewModel = {
  ...one,
  questions: [...one.questions, { header: null, question: '画像の幅は？', options: [{ label: '720px', description: null }, { label: '960px', description: null }], chosen: '720px' }],
};
const unset: HeldReviewModel = { ...one, questions: [{ ...one.questions[0]!, chosen: null }] };
const mixed: HeldReviewModel = { ...two, questions: [two.questions[0]!, { ...two.questions[1]!, chosen: null }] };
const mount = (m: HeldReviewModel) => {
  const onAction = vi.fn();
  render(<LanguageRoot language="ja"><ActionRoot onAction={onAction}><HeldReview card={m} /></ActionRoot></LanguageRoot>);
  return onAction;
};

describe('HeldReview（仮に進んだ質問の見直し）', () => {
  it('直前の説明、見出し、問い、選択肢を出し、仮に選んだものに印を付ける', () => {
    mount(one);
    expect(screen.getByText('検索結果を新しい順にも並べられるようにしました。')).toBeInTheDocument();
    expect(screen.getByText('並びの既定')).toBeInTheDocument();
    expect(screen.getByText('既定の並びは？')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /一致順/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /新しい順/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('今のまま')).toBeInTheDocument();
  });
  it('説明が無ければ引用の欄を出さない', () => {
    mount({ ...one, context: null });
    expect(document.querySelector('.held-ctx')).toBeNull();
  });
  it('「このまま」は keep を送る', () => {
    const onAction = mount(one);
    fireEvent.click(screen.getByRole('button', { name: 'このまま' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'heldAsk.resolve', id: 'h1', body: { action: 'keep' } });
  });
  it('別の選択肢を押すと、1 問なら change をすぐ送る。仮の選択肢を押しても送らない', () => {
    const onAction = mount(one);
    fireEvent.click(screen.getByRole('button', { name: /一致順/ }));
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /新しい順/ }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ type: 'heldAsk.resolve', id: 'h1', body: { action: 'change', answers: ['新しい順'] } });
    // 送った後は 2 度送らない。
    fireEvent.click(screen.getByRole('button', { name: /一致順/ }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });
  it('複数の問いは、選び直した分をためて「変える」で送る（変えない問いは今の選択）', () => {
    const onAction = mount(two);
    expect(screen.queryByRole('button', { name: '変更を送信' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /960px/ }));
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'このまま' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '変更を送信' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'heldAsk.resolve', id: 'h1', body: { action: 'change', answers: ['一致順', '960px'] } });
  });
  it('「会話を開く」は会話の画面を開く', () => {
    const onAction = mount(one);
    fireEvent.click(screen.getByRole('button', { name: '会話を開く' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.open', id: 's1' });
  });
  it('chosen が null の問いは紫の枠を出さず、1 問なら選択肢を押すと change を送る', () => {
    const onAction = mount(unset);
    expect(document.querySelector('[data-pick="held"]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'このまま' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /一致順/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'heldAsk.resolve', id: 'h1', body: { action: 'change', answers: ['一致順'] } });
  });
  it('仮の答えが無ければ「回答しない」で keep を送る', () => {
    const onAction = mount(unset);
    fireEvent.click(screen.getByRole('button', { name: '回答しない' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'heldAsk.resolve', id: 'h1', body: { action: 'keep' } });
  });
  it('複数の問いで 1 つでも null なら、選ぶまで「このまま」を出さない', () => {
    const onAction = mount(mixed);
    expect(screen.queryByRole('button', { name: 'このまま' })).toBeNull();
    expect(screen.queryByRole('button', { name: '変更を送信' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /960px/ }));
    fireEvent.click(screen.getByRole('button', { name: '変更を送信' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'heldAsk.resolve', id: 'h1', body: { action: 'change', answers: ['一致順', '960px'] } });
  });
});
