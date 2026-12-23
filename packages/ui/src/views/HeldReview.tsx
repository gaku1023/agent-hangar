import { useState } from 'react';
import { useEmit } from '../action/chain.tsx';
import type { HeldReview as HeldReviewModel } from '../presenters/home.ts';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';

/**
 * 仮に進んだ質問の見直し（試作の 3-2、案 A）。ホームの行の下にその場で開く。
 * 上から、会話が質問の直前に書いた説明、問い、選択肢（仮に選んだものに紫の印）、「このまま」（仮の答えが決まっていなければ「回答しない」）と「会話を開く」。
 * 1 問なら、別の選択肢を押した時点で change を送る。複数の問いは選び直しをためておき、「変える」で 1 度に送る（変えない問いは今の選択のまま）。
 * 送った後は 2 度送らない。行は held.changed か、送れたあとの Store の更新で消える。
 */
export function HeldReview(props: { card: HeldReviewModel }) {
  const emit = useEmit();
  const t = useT();
  const { card } = props;
  const [picks, setPicks] = useState<(string | null)[]>(() => card.questions.map((q) => q.chosen));
  const [sent, setSent] = useState(false);
  const changed = picks.some((p, i) => p !== card.questions[i]!.chosen);
  const undecided = picks.some((p) => p === null);
  const single = card.questions.length === 1;
  const send = (answers: (string | null)[]) => {
    if (sent || answers.some((a) => a === null)) return;
    setSent(true);
    emit({ type: 'heldAsk.resolve', id: card.id, body: { action: 'change', answers: answers as string[] } });
  };
  const pick = (qi: number, label: string) => {
    if (sent || picks[qi] === label) return;
    const next = picks.map((p, i) => (i === qi ? label : p));
    if (single) { setPicks(next); send(next); return; }
    setPicks(next);
  };
  const keep = () => {
    if (sent) return;
    setSent(true);
    emit({ type: 'heldAsk.resolve', id: card.id, body: { action: 'keep' } });
  };
  return (
    <div className="held-review" role="group" aria-label={t('home.held.region')}>
      {card.context && <blockquote className="held-ctx">{card.context}</blockquote>}
      {card.questions.map((q, qi) => (
        <div key={qi} className="held-q">
          {q.header && <div className="held-qh">{q.header}</div>}
          <div className="held-qt">{q.question}</div>
          <div className="held-opts">
            {q.options.map((o) => {
              const on = picks[qi] === o.label;
              return (
                <button key={o.label} type="button" className="held-opt" aria-pressed={on} data-pick={on ? 'held' : undefined} disabled={sent} onClick={() => pick(qi, o.label)}>
                  <b>{o.label}</b>
                  {o.description && <span>{o.description}</span>}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <div className="held-foot">
        {changed
          ? <button type="button" className="btn btn-sm btn-primary" disabled={sent || undecided} onClick={() => send(picks)}>{t('home.held.change')}</button>
          : undecided ? <button type="button" className="btn btn-sm" disabled={sent} onClick={keep}>{t('home.held.skip')}</button> : <button type="button" className="btn btn-sm held-keep" disabled={sent} onClick={keep}><Icon name="check" />{t('home.held.keep')}</button>}
        <span className="spacer" />
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => emit({ type: 'session.open', id: card.sessionId })}>{t('home.held.openSession')}</button>
      </div>
    </div>
  );
}
