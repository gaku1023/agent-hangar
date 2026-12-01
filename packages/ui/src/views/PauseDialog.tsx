import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { GITHUB_REPO_RE, isReturnOn, isReturnTime, returnAtMs, STATE_NOTE_MAX, type OnReminder, type Translate, type WakeOn } from '@agent-hangar/shared';
import { useEmit } from '../action/chain.tsx';
import type { PauseChoice, PauseProps } from '../presenters/pause.ts';
import { isComposing } from './ime.ts';
import { Dialog } from './primitives/Dialog.tsx';
import { useT } from './primitives/language.tsx';
import { collapseOut, fadeIn, growIn, motionOn } from './primitives/motionKit.ts';
import { usePresence } from './primitives/usePresence.ts';

/**
 * 再開する条件の 4 つ。
 * チップの順は w12 のとおり。
 */
const WAKE_WHENS: { when: WakeOn['when']; sentence: 'pause.wake.ciDone' | 'pause.wake.ciFailed' | 'pause.wake.review' | 'pause.wake.merged'; chip: 'pause.wake.when.ciDone' | 'pause.wake.when.ciFailed' | 'pause.wake.when.review' | 'pause.wake.when.merged' }[] = [
  { when: 'ci_done', sentence: 'pause.wake.ciDone', chip: 'pause.wake.when.ciDone' },
  { when: 'ci_failed', sentence: 'pause.wake.ciFailed', chip: 'pause.wake.when.ciFailed' },
  { when: 'review', sentence: 'pause.wake.review', chip: 'pause.wake.when.review' },
  { when: 'merged', sentence: 'pause.wake.merged', chip: 'pause.wake.when.merged' },
];
/**
 * PR の番号（先頭が 0 でない整数）。
 * repo の形は shared の GITHUB_REPO_RE で、サーバと同じ。
 */
const PR_RE = /^[1-9]\d{0,9}$/;
/**
 * 画面で編集中の条件。
 * pr は打ちかけの文字で持つ。
 * picked は自分で選んだ（欄を出す）か、提案のままか。
 */
type WakeDraft = { repo: string; pr: string; when: WakeOn['when']; picked: boolean };
const wakeOf = (d: WakeDraft | null): WakeOn | null => (d && GITHUB_REPO_RE.test(d.repo.trim()) && PR_RE.test(d.pr.trim()) ? { repo: d.repo.trim(), pr: Number(d.pr.trim()), when: d.when } : null);

const BOLT = (
  <svg className="pause-wake-bolt" viewBox="0 0 12 12" aria-hidden="true"><path d="M7 0 1.5 7H5.5L4.5 12 10.5 4.5H6.5z" /></svg>
);

/**
 * 再開する条件のチップ（A4）。
 * 文の 1 枚に「外す」を添える。
 * 自分で選ぶときの repo と PR の欄は、点線の「＋」から出したチップにだけ付く。
 * 入るときは高さを伸ばし（growIn）、外すときは折りたたむ（collapseOut）。
 * 折りたたむ間は外す前の文を出し続ける。
 */
function WakeCard(props: { draft: WakeDraft | null; t: Translate; onChange: (d: WakeDraft) => void; onRemove: () => void; onFieldKey: (e: KeyboardEvent<HTMLInputElement>) => void }) {
  const { t } = props;
  const last = useRef(props.draft);
  if (props.draft) last.current = props.draft;
  const card = usePresence<HTMLDivElement>(props.draft !== null, (el) => (motionOn(el) ? collapseOut(el) : null));
  // 開いたときから居るチップは動かさない。
  // あとから出たときだけ伸ばす。
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    if (props.draft !== null && card.ref.current) growIn(card.ref.current);
    // 出入りの変わり目だけで動かす。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.draft !== null]);
  const d = last.current;
  if (!card.mounted || !d) return null;
  const row = WAKE_WHENS.find((w) => w.when === d.when)!;
  const set = (patch: Partial<WakeDraft>) => props.onChange({ ...d, ...patch });
  return (
    <div ref={card.ref} className="pause-wake" aria-hidden={card.leaving ? true : undefined}>
      <div className="pause-wake-line">
        {BOLT}
        <span className="pause-wake-sentence">{t(row.sentence, { pr: d.pr.trim() })}</span>
        {!d.picked && <span className="pause-wake-repo">{d.repo}</span>}
        <button type="button" className="btn" disabled={card.leaving} onClick={props.onRemove}>{t('pause.wake.remove')}</button>
      </div>
      {d.picked && (
        <div className="pause-wake-fields">
          <input className="input" aria-label={t('pause.wake.repo')} placeholder="owner/repo" value={d.repo} spellCheck={false} autoComplete="off" onChange={(e) => set({ repo: e.target.value })} onKeyDown={props.onFieldKey} />
          <input className="input pause-wake-pr" inputMode="numeric" aria-label={t('pause.wake.pr')} placeholder="#" value={d.pr} spellCheck={false} autoComplete="off" onChange={(e) => set({ pr: e.target.value })} onKeyDown={props.onFieldKey} />
        </div>
      )}
      <div className="pause-chips" role="radiogroup" aria-label={t('pause.wake.when.aria')}>
        {WAKE_WHENS.map((w) => (
          <button key={w.when} type="button" role="radio" aria-checked={d.when === w.when} className="pause-chip pause-wake-chip" onClick={() => set({ when: w.when })}>{t(w.chip)}</button>
        ))}
      </div>
    </div>
  );
}

/**
 * 点線の「＋ イベントで起こす」。
 * チップを外したあとに、薄れて戻ってくる（開いたときから居るものは動かさない）。
 */
function WakeAdd(props: { label: string; animate: boolean; onAdd: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (props.animate && ref.current) fadeIn(ref.current, '--dur-fast'); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <button ref={ref} type="button" className="pause-wake-add" onClick={props.onAdd}>{props.label}</button>;
}

/** チップの打鍵は 1 から数える。 */
const DIGITS = ['1', '2', '3', '4', '5'];
/**
 * 時刻の初期値。今日の夕方は 18:00、ほかは 09:00。
 * 今日の夕方で 18:00 がもう過ぎていれば、次の正時にする。正時が翌日になる 23 時台は 18:00 のままで、過去なので送れない。
 */
const defaultTime = (key: PauseChoice['key'], today: string, now: number) => {
  if (key !== 'today') return '09:00';
  if (returnAtMs(today, '18:00') > now) return '18:00';
  const next = new Date(now).getHours() + 1;
  return next < 24 ? `${String(next).padStart(2, '0')}:00` : '18:00';
};
const AUTO_ICON = (
  <svg className="pause-seg-ico" viewBox="0 0 12 12" aria-hidden="true"><path d="M10 6a4 4 0 1 1-1.2-2.85M10 1.5v2.5H7.5" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
);
const BELL_ICON = (
  <svg className="pause-seg-ico" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 8.5V5.5a3 3 0 0 1 6 0v3l1 1H2zM5 10.5h2" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
);

/** 改行は 1 つの空白にたたみ、前後の空白を落とす。サーバ（sessions/states.ts）の整え方と同じにする。 */
const tidy = (s: string) => s.replace(/\s*[\r\n]+\s*/g, ' ').trim();

/**
 * Paused の入力（B1）。戻る日のチップを 5 つ並べ、下に理由の 1 行を置く。
 * チップは打鍵 1〜5 でも選べる。理由の欄と日付の欄で打った数字はその欄の文字なので、横取りしない。
 * 入力は送るまで外へ出ないので、Mediator ではなくここに持つ（PromoteDialog と同じ）。
 * 時刻は必須で、形になっていなければ送れない（2026-12-01）。チップを選ぶと、打ち直していなければ時刻を合わせる。
 * 会話名の下の二択「自動再開｜通知のみ」は、時刻が来たときの動き（onReminder）を決める。白い下地が横に滑る。
 */
export function PauseDialog(props: PauseProps) {
  const emit = useEmit();
  const t = useT();
  const initial: PauseChoice['key'] = props.choices.find((c) => c.key !== 'pick' && c.returnOn === props.initialReturnOn)?.key ?? 'pick';
  const [choice, setChoice] = useState<PauseChoice['key']>(initial);
  const [picked, setPicked] = useState(initial === 'pick' ? props.initialReturnOn ?? '' : '');
  const [note, setNote] = useState(props.draft);
  const [time, setTime] = useState(props.initialReturnTime || defaultTime(initial, props.today, props.now));
  // 利用者が時刻を打ったら、チップを替えても上書きしない。
  const [timeTouched, setTimeTouched] = useState(props.initialReturnTime !== '');
  const [onReminder, setOnReminder] = useState<OnReminder>(props.initialOnReminder);
  const pickChoice = (key: PauseChoice['key']) => {
    setChoice(key);
    if (!timeTouched) setTime(defaultTime(key, props.today, props.now));
  };
  // 再開する条件（#563）。
  // 点線の「＋」から選ぶ。
  // props.wake が null（クラウド無し）なら出さない。
  const [wake, setWake] = useState<WakeDraft | null>(null);
  const [removed, setRemoved] = useState(false);
  const wakeOn = wakeOf(wake);
  // 送るのは、画面が見せた結果である。
  // 外したなら null、無ければ null（サーバは object のときだけ結び付けを作る）。
  const wakeExtra = props.wake ? { wakeOn } : {};
  const returnOn = choice === 'pick' ? (isReturnOn(picked) ? picked : null) : props.choices.find((c) => c.key === choice)?.returnOn ?? null;
  // 字数は文字単位で数える。サーバと同じ数え方にしないと、通るはずの理由が 400 で返る。
  const text = tidy(note);
  const length = Array.from(text).length;
  // チップがあるのに repo と PR の形が違うときは送れない。
  // 外せば送れる。
  // 選んだ日付と時刻が今より過去なら送れない（サーバも断る）。
  const past = returnOn !== null && isReturnTime(time) && returnAtMs(returnOn, time) <= props.now;
  const canSubmit = returnOn !== null && isReturnTime(time) && !past && length <= STATE_NOTE_MAX && (wake === null || wakeOn !== null);

  const close = () => emit({ type: 'session.pause.close' });
  const submit = () => {
    if (!canSubmit || returnOn === null) return;
    emit({ type: 'session.state.set', id: props.sessionId, status: 'paused', returnOn, returnTime: time, onReminder, ...(text ? { note: text } : {}), ...wakeExtra });
  };

  // チップの打鍵。欄の中の打鍵と、修飾の付いた打鍵は扱わない。
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey) return;
    const c = props.choices[DIGITS.indexOf(e.key)];
    if (!c) return;
    e.preventDefault();
    pickChoice(c.key);
  };
  // Enter で送る。変換中の Enter は確定のための打鍵なので、送信に使わない。
  const onFieldKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || isComposing(e)) return;
    e.preventDefault();
    submit();
  };

  // 理由を打ちかけたまま背景を押し違えても失わないよう、背景では閉じない。
  return (
    <Dialog
      title={t('pause.dialog.title')}
      className="dialog-pause"
      onClose={close}
      closeOnBackdrop={false}
      onKeyDown={onKeyDown}
      footer={<><button type="button" className="btn" onClick={close}>{t('common.button.cancel')}</button><span className="spacer" /><button type="button" className="btn btn-primary" disabled={!canSubmit} onClick={submit}>{t('pause.dialog.action')}</button></>}
    >
      <div className="faint">{props.sessionName}</div>
      <div className="pause-seg" role="radiogroup" aria-label={t('pause.reminder.aria')} data-v={onReminder}>
        <span className="pause-seg-thumb" aria-hidden="true" />
        <button type="button" role="radio" aria-checked={onReminder === 'resume'} onClick={() => setOnReminder('resume')}>{AUTO_ICON}{t('pause.reminder.resume')}</button>
        <button type="button" role="radio" aria-checked={onReminder === 'notify'} onClick={() => setOnReminder('notify')}>{BELL_ICON}{t('pause.reminder.notify')}</button>
      </div>
      <div className="pause-chips" role="radiogroup" aria-label={t('pause.choices.aria')}>
        {props.choices.map((c, i) => (
          <button key={c.key} type="button" role="radio" aria-checked={choice === c.key} className="pause-chip" data-autofocus={c.key === initial ? 'true' : undefined} onClick={() => pickChoice(c.key)}>
            {c.label}<kbd>{i + 1}</kbd>
          </button>
        ))}
      </div>
      {choice === 'pick' && (
        <label className="field">{t('pause.field.date')}
          <input type="date" className="input" min={props.today} value={picked} onChange={(e) => setPicked(e.target.value)} onKeyDown={onFieldKey} />
        </label>
      )}
      {props.wake && (
        <>
          <WakeCard draft={wake} t={t} onChange={setWake} onRemove={() => { setWake(null); setRemoved(true); }} onFieldKey={onFieldKey} />
          {wake === null && <WakeAdd label={t('pause.wake.add')} animate={removed} onAdd={() => setWake({ repo: props.wake!.repo, pr: props.wake!.pr === null ? '' : String(props.wake!.pr), when: 'ci_done', picked: true })} />}
        </>
      )}
      <label className="field pause-time">{t('pause.field.time')}
        <input type="time" className="input" aria-label={t('pause.field.time')} aria-invalid={past ? true : undefined} value={time} required onChange={(e) => { setTime(e.target.value); setTimeTouched(true); }} onKeyDown={onFieldKey} />
      </label>
      <label className="field">{t('pause.field.reason')}
        <input className="input" aria-label={t('pause.field.reason')} value={note} placeholder={t('pause.field.reasonPlaceholder')} onChange={(e) => setNote(e.target.value)} onKeyDown={onFieldKey} />
      </label>
      <div className={length > STATE_NOTE_MAX ? 'error' : 'faint'} aria-live="polite">{t('pause.field.count', { n: length, max: STATE_NOTE_MAX })}</div>
    </Dialog>
  );
}
