import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ResidentSettingsValue } from '../runtime/resident.ts';
import { collapseOut, growIn, motionOn } from './primitives/motionKit.ts';
import { SetRow } from './primitives/SetRow.tsx';
import { Switch } from './primitives/Switch.tsx';
import { useT } from './primitives/language.tsx';
import { usePresence } from './primitives/usePresence.ts';
import { ResidentContext } from './residentApi.ts';

/**
 * 設定の「全般」の常駐の節（設計書 2026-11-29-resident-app-design.md）。
 * 「ウィンドウを閉じてもバックグラウンドで実行」をオンにすると、下に「ログイン時に起動」が growIn で開く。オフにすると collapseOut で畳んでから外す。
 * 値はRust 側が持つ。Rust 側が決めた値（オフにすると、ログイン時に起動も切）を答えから読み、断られたら元の値のまま理由を出す。
 * デスクトップアプリの Rust 側が無いとき、Rust 側の命令が無い古いアプリ本体のとき（get が失敗する）は何も出さない。
 */
export function ResidentSettings() {
  const bridge = useContext(ResidentContext);
  const t = useT();
  const [value, setValue] = useState<ResidentSettingsValue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    bridge.get().then((v) => { if (alive) setValue(v); }, () => {});
    return () => { alive = false; };
  }, [bridge]);
  const open = value?.keepRunning === true;
  const sub = usePresence<HTMLDivElement>(open, (el) => (motionOn(el) ? collapseOut(el) : null));
  const wasOpen = useRef(open);
  const live = useRef(false);
  useLayoutEffect(() => {
    if (open && !wasOpen.current && live.current && sub.ref.current) growIn(sub.ref.current);
    wasOpen.current = open;
    live.current = true;
  }, [open, sub.ref]);
  if (!bridge || !value) return null;
  const apply = (next: ResidentSettingsValue) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    bridge.set(next).then(setValue, (e: unknown) => setError(e instanceof Error && e.message ? e.message : t('settings.general.resident.failed'))).finally(() => setBusy(false));
  };
  return (
    <>
      <SetRow title={t('settings.general.resident.keep')} desc={error ?? undefined}
        control={<Switch label={t('settings.general.resident.keep')} checked={value.keepRunning} disabled={busy} onChange={(on) => apply({ keepRunning: on, openAtLogin: on ? value.openAtLogin : false })} />} />
      {sub.mounted && (
        <div ref={sub.ref}>
          <SetRow title={t('settings.general.resident.login')}
            control={<Switch label={t('settings.general.resident.login')} checked={value.openAtLogin} disabled={busy} onChange={(on) => apply({ keepRunning: true, openAtLogin: on })} />} />
        </div>
      )}
    </>
  );
}
