import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import type { PauseProps } from '../presenters/pause.ts';
import { PauseDialog } from './PauseDialog.tsx';

const props = (over: Partial<PauseProps> = {}): PauseProps => ({
  sessionId: 's1', sessionName: 'Worker の CPU 超過', from: 'menu', draft: '', initialReturnOn: '2026-10-02', initialOnReminder: 'resume', initialReturnTime: '', today: '2026-10-01', now: new Date(2026, 9, 1, 8, 0).getTime(), wake: null,
  choices: [
    { key: 'today', label: '今日の夕方', returnOn: '2026-10-01' }, { key: 'tomorrow', label: '明日', returnOn: '2026-10-02' },
    { key: 'monday', label: '月曜', returnOn: '2026-10-05' }, { key: 'nextWeek', label: '来週', returnOn: '2026-10-08' },
    { key: 'pick', label: '日付を選択…', returnOn: null },
  ],
  ...over,
});
const mount = (p: PauseProps = props(), onAction = vi.fn()) => {
  const r = render(<ActionRoot onAction={onAction}><PauseDialog {...p} /></ActionRoot>);
  return { onAction, unmount: r.unmount };
};
const radio = (name: RegExp) => screen.getByRole('radio', { name });
const submit = () => screen.getByRole('button', { name: 'Paused にする' });

describe('PauseDialog（B1）', () => {
  it('チップを押すか 1〜5 で戻る日を選び、理由を添えて Paused にする', () => {
    const { onAction } = mount();
    expect(radio(/^明日/)).toHaveAttribute('aria-checked', 'true');
    // 開いたときのフォーカスは選んであるチップにあるので、数字がそのまま効く。
    expect(document.activeElement).toBe(radio(/^明日/));
    fireEvent.keyDown(document.activeElement!, { key: '4' });
    expect(radio(/^来週/)).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(radio(/^月曜/));
    fireEvent.change(screen.getByLabelText('理由'), { target: { value: '  本番の数字を見る ' } });
    fireEvent.click(submit());
    expect(onAction).toHaveBeenCalledWith({ type: 'session.state.set', id: 's1', status: 'paused', returnOn: '2026-10-05', returnTime: '09:00', onReminder: 'resume', note: '本番の数字を見る' });
  });
  // Review Focus 5：欄で打った数字は欄の文字。変換中の Enter は変換の確定。
  it('理由の欄で打った数字はチップを切り替えず、変換中の Enter では送らない', () => {
    const { onAction } = mount();
    const input = screen.getByLabelText('理由');
    act(() => input.focus());
    fireEvent.keyDown(input, { key: '1' });
    expect(radio(/^明日/)).toHaveAttribute('aria-checked', 'true');
    fireEvent.change(input, { target: { value: '確認' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onAction).toHaveBeenCalledWith({ type: 'session.state.set', id: 's1', status: 'paused', returnOn: '2026-10-02', returnTime: '09:00', onReminder: 'resume', note: '確認' });
  });
  it('「日付を選択…」は日付の欄を出し、日を入れるまで送れない', () => {
    const { onAction } = mount();
    fireEvent.click(radio(/^日付を選択/));
    expect(submit()).toBeDisabled();
    const date = screen.getByLabelText('リマインダーの日付');
    expect(date).toHaveAttribute('min', '2026-10-01');
    fireEvent.change(date, { target: { value: '2026-10-20' } });
    expect(submit()).toBeEnabled();
    fireEvent.click(submit());
    expect(onAction).toHaveBeenCalledWith({ type: 'session.state.set', id: 's1', status: 'paused', returnOn: '2026-10-20', returnTime: '09:00', onReminder: 'resume' });
  });
  it('チップに無い日で開いたら「日付を選択…」にその日を入れておく', () => {
    mount(props({ initialReturnOn: '2026-10-20' }));
    expect(radio(/^日付を選択/)).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('リマインダーの日付')).toHaveValue('2026-10-20');
  });
  it('日付なしのチップは無い', () => {
    mount();
    expect(screen.queryByRole('radio', { name: /日付なし/ })).toBeNull();
    expect(screen.getAllByRole('radio', { name: /^(今日の夕方|明日|月曜|来週|日付を選択)/ })).toHaveLength(5);
  });
  it('時刻が形になっていなければ送れず、ラベルに（任意）は付かない', () => {
    const { onAction } = mount();
    const time = screen.getByLabelText('リマインダーの時刻');
    expect(time).toHaveValue('09:00');
    fireEvent.change(time, { target: { value: '' } });
    expect(submit()).toBeDisabled();
    fireEvent.change(time, { target: { value: '07:30' } });
    fireEvent.click(submit());
    expect(onAction).toHaveBeenLastCalledWith({ type: 'session.state.set', id: 's1', status: 'paused', returnOn: '2026-10-02', returnTime: '07:30', onReminder: 'resume' });
  });
  it('チップを選ぶと時刻を合わせる（今日の夕方は 18:00）。打った時刻は替えても上書きしない', () => {
    mount();
    const time = screen.getByLabelText('リマインダーの時刻');
    fireEvent.click(radio(/^今日の夕方/));
    expect(time).toHaveValue('18:00');
    fireEvent.click(radio(/^月曜/));
    expect(time).toHaveValue('09:00');
    fireEvent.change(time, { target: { value: '06:15' } });
    fireEvent.click(radio(/^今日の夕方/));
    expect(time).toHaveValue('06:15');
  });
  it('選んだ日付と時刻が今より過去なら送れない。今より後なら送れる', () => {
    const { onAction } = mount(props({ now: new Date(2026, 9, 1, 10, 0).getTime() }));
    fireEvent.click(radio(/^今日の夕方/));
    const time = screen.getByLabelText('リマインダーの時刻');
    fireEvent.change(time, { target: { value: '10:00' } });
    expect(submit()).toBeDisabled();
    expect(time).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(time, { target: { value: '10:01' } });
    expect(submit()).toBeEnabled();
    expect(time).not.toHaveAttribute('aria-invalid');
    fireEvent.click(radio(/^明日/));
    fireEvent.change(time, { target: { value: '08:00' } });
    expect(submit()).toBeEnabled();
    fireEvent.click(submit());
    expect(onAction).toHaveBeenLastCalledWith(expect.objectContaining({ returnOn: '2026-10-02', returnTime: '08:00' }));
    fireEvent.click(radio(/^日付を選択/));
    fireEvent.change(screen.getByLabelText('リマインダーの日付'), { target: { value: '2026-09-30' } });
    expect(submit()).toBeDisabled();
  });
  it('今日の夕方の既定の時刻 18:00 が過ぎていれば、次の正時にする。正時が翌日になる時間帯は 18:00 のままで送れない', () => {
    mount(props({ now: new Date(2026, 9, 1, 19, 30).getTime() }));
    fireEvent.click(radio(/^今日の夕方/));
    expect(screen.getByLabelText('リマインダーの時刻')).toHaveValue('20:00');
    expect(submit()).toBeEnabled();
  });
  it('23 時台に今日の夕方を選ぶと、既定の時刻は過去のままで送れない', () => {
    mount(props({ now: new Date(2026, 9, 1, 23, 30).getTime() }));
    fireEvent.click(radio(/^今日の夕方/));
    expect(screen.getByLabelText('リマインダーの時刻')).toHaveValue('18:00');
    expect(submit()).toBeDisabled();
  });
  it('props の時刻があればそれを初期値にする', () => {
    mount(props({ initialReturnTime: '21:05' }));
    expect(screen.getByLabelText('リマインダーの時刻')).toHaveValue('21:05');
  });
  it('二択は既定が自動再開で、選んだ値を onReminder として送る', () => {
    const { onAction } = mount();
    const group = screen.getByRole('radiogroup', { name: 'リマインダーの動き' });
    expect(group).toBeInTheDocument();
    expect(radio(/^自動再開/)).toHaveAttribute('aria-checked', 'true');
    expect(radio(/^通知のみ/)).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(radio(/^通知のみ/));
    expect(radio(/^通知のみ/)).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(submit());
    expect(onAction).toHaveBeenLastCalledWith(expect.objectContaining({ onReminder: 'notify' }));
  });
  it('開いたときの二択は props の値', () => {
    mount(props({ initialOnReminder: 'notify' }));
    expect(radio(/^通知のみ/)).toHaveAttribute('aria-checked', 'true');
  });
  it('Esc と「キャンセル」で閉じる', () => {
    const { onAction } = mount();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(onAction).toHaveBeenLastCalledWith({ type: 'session.pause.close' });
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  // #563 A4：自分で選ぶときは点線の「＋」から。
  describe('再開する条件（A4）', () => {
    const wake = (over: Partial<NonNullable<PauseProps['wake']>> = {}) => ({ repo: 'acme/app', pr: 567, ...over });

    it('plus opens pr and condition picker from a draft', () => {
      const { onAction } = mount(props({ wake: wake({ repo: 'acme/app', pr: 570 }) }));
      expect(screen.queryByRole('radio', { name: 'CI 失敗' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '＋ イベントで再開' }));
      expect(screen.getByLabelText('repo')).toHaveValue('acme/app');
      expect(screen.getByLabelText('PR')).toHaveValue('570');
      expect(screen.getByText('PR #570 の CI が終わったら')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('PR'), { target: { value: '571' } });
      fireEvent.click(screen.getByRole('radio', { name: 'マージ' }));
      fireEvent.click(submit());
      expect(onAction).toHaveBeenLastCalledWith({ type: 'session.state.set', id: 's1', status: 'paused', returnOn: '2026-10-02', returnTime: '09:00', onReminder: 'resume', wakeOn: { repo: 'acme/app', pr: 571, when: 'merged' } });
    });
    it('a repo made only of dots is not a valid pick', () => {
      mount(props({ wake: wake({ repo: '', pr: null }) }));
      fireEvent.click(screen.getByRole('button', { name: '＋ イベントで再開' }));
      fireEvent.change(screen.getByLabelText('PR'), { target: { value: '12' } });
      for (const bad of ['../x', './x', 'x/..', 'x/.']) {
        fireEvent.change(screen.getByLabelText('repo'), { target: { value: bad } });
        expect(submit()).toBeDisabled();
      }
      fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'x/.github' } });
      expect(submit()).toBeEnabled();
    });
    it('the condition group has its own name', () => {
      mount(props({ wake: wake() }));
      fireEvent.click(screen.getByRole('button', { name: '＋ イベントで再開' }));
      expect(screen.getByRole('radiogroup', { name: '再開の条件' })).toBeInTheDocument();
    });
    it('a picked card that is not a valid repo and PR blocks sending, and removing it unblocks', () => {
      mount(props({ wake: wake({ repo: '', pr: null }) }));
      fireEvent.click(screen.getByRole('button', { name: '＋ イベントで再開' }));
      expect(submit()).toBeDisabled();
      fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'acme/app' } });
      fireEvent.change(screen.getByLabelText('PR'), { target: { value: '12' } });
      expect(submit()).toBeEnabled();
      fireEvent.change(screen.getByLabelText('PR'), { target: { value: '0' } });
      expect(submit()).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: '解除' }));
      expect(submit()).toBeEnabled();
    });
    it('sends wakeOn null on set when the picked card was removed', () => {
      const { onAction } = mount(props({ wake: wake() }));
      fireEvent.click(screen.getByRole('button', { name: '＋ イベントで再開' }));
      fireEvent.click(screen.getByRole('button', { name: '解除' }));
      fireEvent.click(submit());
      expect(onAction).toHaveBeenLastCalledWith({ type: 'session.state.set', id: 's1', status: 'paused', returnOn: '2026-10-02', returnTime: '09:00', onReminder: 'resume', wakeOn: null });
    });
    it('hidden without cloud', () => {
      const { onAction } = mount(props({ wake: null }));
      expect(screen.queryByRole('button', { name: '＋ イベントで再開' })).toBeNull();
      expect(screen.queryByRole('button', { name: '解除' })).toBeNull();
      fireEvent.click(submit());
      expect(onAction.mock.calls.at(-1)![0]).not.toHaveProperty('wakeOn');
    });
  });
});
