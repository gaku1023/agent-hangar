import { useEffect, useRef } from 'react';
import { useEmit } from '../action/chain.tsx';
import type { AwayProps } from '../presenters/away.ts';
import { foldAt } from './headerFold.ts';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';

/** 輪の円周（r=6 の 2πr）。styles/away.css の stroke-dasharray と同じ値。 */
const RING_PATH = 'M8 2 a6 6 0 1 1 0 12 a6 6 0 1 1 0 -12';

/**
 * ヘッダーの「任せる」ボタン（試作の 4 節、案 A）。点灯中は紫（aria-pressed）。
 * 答え待ちで時計が進んでいる間は、ボタンの輪が予定の時刻へ向かって線形に満ちる。
 * 輪は CSS の動きで描く。総量を duration に、経過を負の delay にして、描き直しても今の位置から続ける。
 * 点灯の間は、ウィンドウの打鍵とポインタの押下（capture）を 1 回だけ拾って away.back を送る（戻った印）。
 * このボタン自身の操作は拾わない。xterm の打鍵もウィンドウまで届くので、ここで拾える。
 */
export function AwayButton(props: AwayProps) {
  const emit = useEmit();
  const t = useT();
  const emitRef = useRef(emit);
  emitRef.current = emit;
  useEffect(() => {
    if (!props.on) return;
    const stop = () => {
      window.removeEventListener('keydown', onInput, true);
      window.removeEventListener('pointerdown', onInput, true);
    };
    const onInput = (e: Event) => {
      if (e.target instanceof Element && e.target.closest('[data-away-toggle]')) return;
      stop();
      emitRef.current({ type: 'away.back' });
    };
    window.addEventListener('keydown', onInput, true);
    window.addEventListener('pointerdown', onInput, true);
    return stop;
  }, [props.on]);
  const ring = props.ring;
  return (
    <button type="button" className="btn away" data-away-toggle="" aria-pressed={props.on} data-held={props.held ? 'true' : undefined} aria-label={t('header.away.label')} onClick={() => emit({ type: 'away.toggle' })}>
      <Icon name="away" />
      <span className="away-label" aria-hidden="true" data-fold-at={foldAt('away-label')}>{t('header.away.label')}</span>
      {ring && (
        <svg key={ring.key} className="away-ring" viewBox="0 0 16 16" aria-hidden="true">
          <path className="track" d={RING_PATH} />
          <path className="arc" d={RING_PATH} pathLength={100} style={{ animationDuration: `${ring.total}ms`, animationDelay: `-${ring.elapsed}ms` }} />
        </svg>
      )}
    </button>
  );
}
