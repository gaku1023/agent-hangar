import { useLayoutEffect, useRef, useState } from 'react';
import { isOpenWithExt, type OpenWithTable } from '@agent-hangar/shared';
import { useEmit } from '../action/chain.tsx';
import { isComposing } from './ime.ts';
import { Icon } from './primitives/Icon.tsx';
import { collapseOut, growIn } from './primitives/motionKit.ts';
import { useT } from './primitives/language.tsx';
import { SetRow } from './primitives/SetRow.tsx';

type Choice = 'os' | 'browser';

/** 入力を拡張子の形（小文字、先頭に点）にそろえる。形が悪ければ null。 */
const extOf = (raw: string): string | null => {
  const v = raw.trim().toLowerCase();
  const ext = v === '' ? '' : v.startsWith('.') ? v : `.${v}`;
  return isOpenWithExt(ext) ? ext : null;
};

/**
 * パスの開き先（拡張子ごと）。表に無い拡張子は OS の既定のアプリで開く。表の値はブラウザだけで、既定のアプリへ戻すのは行を外すこと（null）。
 * 保存は変えた鍵だけの差分（PATCH は到着した鍵だけを替え、null で外す）。
 * 行の追加は growIn、外すのは collapseOut で畳み切ってから送る。
 */
export function OpenWithSettings(props: { table: OpenWithTable }) {
  const emit = useEmit();
  const t = useT();
  const save = (ext: string, to: Choice) => emit({ type: 'settings.update', patch: { openWith: { [ext]: to === 'os' ? null : to } } as never });
  const keys = Object.keys(props.table);
  // 入ってきた行だけ伸ばす。最初の描画で出ている行は動かさない。
  const seen = useRef<Set<string> | null>(null);
  const rowEls = useRef(new Map<string, HTMLElement>());
  useLayoutEffect(() => {
    const before = seen.current;
    seen.current = new Set(keys);
    if (!before) return;
    for (const k of keys) { const el = rowEls.current.get(k); if (!before.has(k) && el) growIn(el); }
  });
  const remove = (ext: string) => {
    const el = rowEls.current.get(ext);
    if (!el) { save(ext, 'os'); return; }
    void collapseOut(el).then(() => save(ext, 'os'));
  };
  const [draft, setDraft] = useState('');
  const [to, setTo] = useState<Choice>('browser');
  const ext = extOf(draft);
  const add = () => {
    if (ext === null) return;
    save(ext, to);
    setDraft('');
  };
  const options = (
    <>
      <option value="os">{t('transcript.localPath.osDefault')}</option>
      <option value="browser">{t('transcript.localPath.browser')}</option>
    </>
  );
  return (
    <SetRow title={t('settings.label.openWith')} control={null}
      below={(
        <div className="openwith">
          {keys.length > 0 && (
            <ul className="openwith-list">
              {keys.map((k) => (
                <li key={k} className="openwith-row" ref={(el) => { if (el) rowEls.current.set(k, el); else rowEls.current.delete(k); }}>
                  <span className="openwith-ext mono">{k}</span>
                  <select className="input" aria-label={k} value={props.table[k]} onChange={(e) => save(k, e.target.value as Choice)}>{options}</select>
                  <button type="button" className="openwith-x" aria-label={t('settings.openWith.remove', { ext: k })} onClick={() => remove(k)}><Icon name="close" /></button>
                </li>
              ))}
            </ul>
          )}
          <div className="openwith-add">
            <input className="input mono" aria-label={t('settings.openWith.ext')} value={draft} spellCheck={false} autoComplete="off" onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !isComposing(e)) { e.preventDefault(); add(); } }} />
            {/* 追加は表に行を足すことなので、既定のアプリ（＝行が無いこと）は並べない。 */}
            <select className="input" aria-label={t('settings.label.openWith')} value={to} onChange={(e) => setTo(e.target.value as Choice)}>
              <option value="browser">{t('transcript.localPath.browser')}</option>
            </select>
            <button type="button" className="btn btn-sm" disabled={ext === null} onClick={add}>{t('settings.openWith.add')}</button>
          </div>
        </div>
      )} />
  );
}
