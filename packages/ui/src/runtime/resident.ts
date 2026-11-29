/**
 * 常駐の設定と入力待ちの一覧を、デスクトップアプリの Rust 側（Tauri）に頼む口。
 * 設定はRust 側が持つ（<HANGAR_HOME>/shell.json）。サーバが止まっていても読め、ログイン項目の登録はRust 側にしかできないためである。
 * 命令は src-tauri の resident_get、resident_set、resident_waiting で、4177 の main のウィンドウにだけ許される（remote-resident.json）。
 * 古いアプリ本体には命令が無いので、get が投げたら画面は節を出さない。
 */
export type ResidentSettingsValue = { keepRunning: boolean; openAtLogin: boolean };

export type ResidentBridge = {
  get(): Promise<ResidentSettingsValue>;
  /** Rust 側が決めた値（keepRunning をオフにすると openAtLogin も切）を返す。失敗は Error で投げる。 */
  set(next: ResidentSettingsValue): Promise<ResidentSettingsValue>;
};

/** resident_waiting の中身。runtime/notifier.ts の desktop が呼ぶ。 */
export type ResidentWaitingItem = { sessionId: string; title: string };

type TauriWin = { __TAURI_INTERNALS__?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };

function valueOf(r: unknown): ResidentSettingsValue {
  const o = r as Partial<ResidentSettingsValue> | null;
  if (!o || typeof o.keepRunning !== 'boolean' || typeof o.openAtLogin !== 'boolean') throw new Error('resident: unreadable reply');
  return { keepRunning: o.keepRunning, openAtLogin: o.openAtLogin };
}

const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(typeof e === 'string' ? e : 'resident: failed'));

export function createResidentBridge(win: unknown): ResidentBridge | null {
  const internals = (win as TauriWin | null)?.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== 'function') return null;
  const invoke = internals.invoke.bind(internals);
  return {
    get: () => invoke('resident_get').then(valueOf, (e) => { throw asError(e); }),
    set: (next) => invoke('resident_set', { keepRunning: next.keepRunning, openAtLogin: next.openAtLogin }).then(valueOf, (e) => { throw asError(e); }),
  };
}
