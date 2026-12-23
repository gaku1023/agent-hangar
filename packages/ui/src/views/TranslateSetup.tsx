import { useLayoutEffect, useRef, useState } from 'react';
import type { TranslateSetupDto } from '@agent-hangar/shared';
import { useEmit } from '../action/chain.tsx';
import { useLanguage, useT } from './primitives/language.tsx';
import { collapseOut, fadeIn, growIn, resizeFrom } from './primitives/motionKit.ts';
import { SetRow } from './primitives/SetRow.tsx';
import { Switch } from './primitives/Switch.tsx';
import { usePresence } from './primitives/usePresence.ts';

const licenseUrl = (lang: string): string => `https://plamo.preferredai.jp/info/plamo-community-license-${lang === 'ja' ? 'ja' : 'en'}`;
const gb = (bytes: number, digits: number): string => `${(bytes / 1e9).toFixed(digits)} GB`;

/**
 * Windows の翻訳の導入（2026-12-24 の試作の A）。ホームの翻訳の行と、設定の翻訳の行の下に同じものを開く。
 * 同意、ダウンロードの進み、中断からの再開を 1 つの箱の中で替え、替わるときは高さを滑らせる。
 */
export function TranslateSetup(props: { setup: TranslateSetupDto; onClose: () => void }) {
  const emit = useEmit();
  const t = useT();
  const lang = useLanguage();
  const s = props.setup;
  const box = useRef<HTMLDivElement>(null);
  const last = useRef<{ state: string; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const prev = last.current;
    if (prev && prev.state !== s.state) { resizeFrom(el, prev.height); fadeIn(el, '--dur-fast'); }
    last.current = { state: s.state, height: el.offsetHeight };
  }, [s.state]);
  if (s.state === 'ready' || s.state === 'unsupported') return null;
  if (s.state === 'none') {
    return (
      <div className="tl-setup" ref={box}>
        <p>{t('home.ready.translate.setup.consent')} <a href={licenseUrl(lang)} target="_blank" rel="noreferrer">PLaMo Community License</a></p>
        <div className="tl-setup-acts">
          <button type="button" className="btn btn-sm btn-primary" onClick={() => emit({ type: 'translate.setup', op: 'start' })}>{t('home.ready.translate.setup.agree', { size: gb(s.total, 1) })}</button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={props.onClose}>{t('common.button.cancel')}</button>
        </div>
      </div>
    );
  }
  const failed = s.state === 'failed';
  const percent = s.total > 0 ? Math.min(100, (s.received / s.total) * 100) : 0;
  return (
    <div className="tl-setup" ref={box}>
      <span className="update-bar" data-failed={failed || undefined} role="progressbar" aria-label={t('home.ready.translate.setup.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}><i style={{ width: `${percent}%` }} /></span>
      <div className="tl-setup-acts">
        <span className="tl-setup-text" role={failed ? 'alert' : undefined} data-failed={failed || undefined}>
          {failed ? t(`home.ready.translate.setup.error.${s.error ?? 'network'}`) : t('home.ready.translate.setup.received', { received: gb(s.received, 2), total: gb(s.total, 2) })}
        </span>
        {failed && <button type="button" className="btn btn-sm btn-primary" onClick={() => emit({ type: 'translate.setup', op: 'start' })}>{t('home.ready.translate.setup.resume')}</button>}
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => { props.onClose(); emit({ type: 'translate.setup', op: 'cancel' }); }}>{t('home.ready.translate.setup.stop')}</button>
      </div>
    </div>
  );
}

/**
 * 設定の「AI の英語を日本語で表示する」の行。Windows で導入がまだなら、スイッチを入れると行の下に導入が開き、済むとサーバが入にする。
 * 導入の状態を持たない PC（Mac、Linux）では、ふつうのスイッチである。
 */
export function TranslateRow(props: { on: boolean; setup?: TranslateSetupDto; onChange: (on: boolean) => void }) {
  const t = useT();
  const s = props.setup;
  const pending = s !== undefined && s.state !== 'ready';
  const [asking, setAsking] = useState(false);
  const open = pending && s.state !== 'unsupported' && (asking || s.state !== 'none');
  const box = usePresence<HTMLDivElement>(open, (el) => collapseOut(el));
  const born = useRef(open);
  useLayoutEffect(() => {
    if (open && !born.current && box.ref.current) growIn(box.ref.current);
    born.current = open;
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const label = t('settings.label.translateEnglish');
  return (
    <SetRow title={label} info={t('settings.general.translateEnglish.info')}
      control={<Switch label={label} checked={props.on && !pending} disabled={pending && s.state !== 'none'} onChange={(next) => { if (pending) setAsking(next); else props.onChange(next); }} />}
      below={box.mounted && s ? <div ref={box.ref}><TranslateSetup setup={s} onClose={() => setAsking(false)} /></div> : undefined} />
  );
}
