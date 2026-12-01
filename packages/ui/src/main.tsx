import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles/tokens.css';
import './styles/base.css';
import './styles/workbench.css';
import './styles/split.css';
import './styles/panes.css';
import './styles/rows.css';
import './styles/home.css';
import './styles/away.css';
import './styles/session.css';
import './styles/strip.css';
import './styles/transcript.css';
import './styles/palette.css';
import './styles/settings.css';
import './styles/ram.css';
import './styles/configSync.css';
import './styles/readiness.css';
import './styles/sync.css';
import './styles/controls.css';
import './styles/notices.css';
import './styles/cloudMember.css';
import './styles/resume.css';
import './styles/git.css';
import './styles/schedules.css';
import './styles/peerChat.css';
import './styles/orchestrator.css';
import './styles/voiceSettings.css';
import { Root } from './Root.tsx';
import { createApi } from './runtime/api.ts';
import { stripEntryToken } from './runtime/entryToken.ts';
import { createHashLocation } from './runtime/hashLocation.ts';
import { createRuntime } from './runtime/runtime.ts';
import { RELEASE_NOTES } from './lib/releaseNotesBundle.ts';
import { createSafeStorage } from './runtime/safeStorage.ts';
import { createDesktopBridge } from './runtime/desktop.ts';
import { createResidentBridge } from './runtime/resident.ts';
import { FONT_SIZE_KEY, createTerminalHost } from './runtime/terminals.ts';
import { createWs } from './runtime/ws.ts';
import { createXterm, type TermPathLinks } from './runtime/xterm.ts';
import { revealKey } from './runtime/localPaths.ts';
import { createOpenMenu } from './runtime/openMenu.ts';
import { translatorOf } from './presenters/i18n.ts';
import { FOCUS_IDS, focusSoon } from './runtime/focusSoon.ts';
import { clickThrough } from './runtime/clickThrough.ts';
import { suppressNativeMenu } from './runtime/nativeMenu.ts';
import { openAnchorInShell } from './runtime/anchorLinks.ts';
import { hangarActionOf, type HangarLink } from './runtime/hangarLink.ts';
import { linkOpener } from './runtime/terminalLinks.ts';
import { tabAlive } from './store/store.ts';
import { createPresent } from './runtime/present.ts';
import { FILE_DROP_EVENT, handleFileDrop } from './runtime/fileDrop.ts';
import { holdPageAwake, pickNotifier, type BrowserEnv, type DesktopEnv, type LockEnv } from './runtime/notifier.ts';

// トークン付きの URL で開かれたときは、サーバがもうクッキーを配り終えている。
// 履歴に鍵を残さないよう、ここで URL から消す。ハッシュの経路は残す。
stripEntryToken(location.href, (u) => history.replaceState(null, '', u));

// デスクトップアプリのページは、ウィンドウを最小化しても凍らせない。入力待ちの通知は、このページが WebSocket で受けて Rust 側へ渡すからである（runtime/notifier.ts）。
// 右クリックの WebKit の既定のメニュー（Back と Reload）も、デスクトップアプリの中では出さない（runtime/nativeMenu.ts）。ブラウザでは残す。
// 外へのリンクは Rust 側に既定のブラウザで開かせる。Rust 側のウィンドウは新しいウィンドウの求めを受けない（runtime/anchorLinks.ts）。
// 部品が伝わりを止めるラベル（一覧の PR のラベル）もあるので、捕捉の段で受ける。
if (typeof (window as unknown as Partial<DesktopEnv>).__TAURI_INTERNALS__?.invoke === 'function') {
  holdPageAwake(navigator as unknown as LockEnv);
  document.addEventListener('contextmenu', (e) => suppressNativeMenu(e, () => window.getSelection()?.toString() ?? ''));
}
// 外へのリンクは Rust 側に既定のブラウザで開かせる。hangar 自身のリンクは、デスクトップ版でもブラウザで開いた UI でも、いまのペインでその会話を開く。
const shell = typeof (window as unknown as Partial<DesktopEnv>).__TAURI_INTERNALS__?.invoke === 'function' ? createDesktopBridge(window) : null;
const shellOpen = shell?.openLink ? linkOpener({ openLink: shell.openLink }) : null;
// runtime は下で作るが、呼ばれるのは押された後なので、そのときには出来ている。
const openHangar = (link: HangarLink) => runtime.emit(hangarActionOf(link));
for (const type of ['click', 'auxclick'] as const) document.addEventListener(type, (e) => { openAnchorInShell(e, shellOpen, openHangar); }, true);

const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
const api = createApi();
// ターミナルの接続は React の外で持つ。
// 画面を行き来してもバッファとスクロール位置が残る。
// 文字の大きさは端末ごとの一時の好みなので、この端末の localStorage に置き、同期しない。読み書きの失敗は TerminalHost が吸う。
// 端末の中のローカルのパス。タブの会話はストアから引く（runtime は下で作るが、呼ばれるのは描いた後）。
// SSH のシェルタブ（remoteTabs）は別の PC の中なので、聞かずに空を返す。
const termPathLinks = (tabId: string): TermPathLinks => {
  const sessionOf = () => { const s = runtime.getStore(); return tabId in s.remoteTabs ? null : s.tabs[tabId]?.sessionId ?? null; };
  return {
    resolve: async (paths) => { const id = sessionOf(); return id ? (await api.resolveLocalPaths(id, paths)).paths : []; },
    open: (path, mode) => { const id = sessionOf(); if (id) runtime.emit({ type: 'localPath.open', sessionId: id, path, mode }); },
    labels: () => { const t = translatorOf(runtime.getStore()); return { reveal: t(revealKey()), run: t('transcript.localPath.run') }; },
    menu: (x, y, path, onClose) => { const id = sessionOf(); if (!id) { onClose(); return; } void createOpenMenu({ api, emit: runtime.emit, t: translatorOf(runtime.getStore()) })({ x, y, sessionId: id, path, onClose }); },
  };
};
const terminals = createTerminalHost({
  wsUrl: (tab) => `${wsProto}://${location.host}/ws/pty?tab=${encodeURIComponent(tab)}`,
  createTerminal: (tab) => createXterm(openHangar, termPathLinks(tab)),
  fontSize: { load: () => JSON.parse(localStorage.getItem(FONT_SIZE_KEY) ?? 'null'), save: (px) => localStorage.setItem(FONT_SIZE_KEY, JSON.stringify(px)) },
  // 自動でつなぎ直す前に、そのタブがストアの上でまだ生きているかを確かめる。
  // runtime は下で作るが、呼ばれるのは切れた後なので、そのときには出来ている。
  alive: (tab) => tabAlive(runtime.getStore(), tab),
});
// Hangar.app に落としたファイルは、落とした位置の端末にパスとして渡す。
window.addEventListener(FILE_DROP_EVENT, (e) => { handleFileDrop((e as CustomEvent).detail, { hit: (x, y) => document.elementFromPoint(x, y), paste: terminals.paste, focus: terminals.focus }); });
// 直前に押した要素。行を開いたときに、どの行から広げるかを決めるのに使う。
// 前の押下で広げないように、押してから短い間だけ有効にする。
const PRESS_FRESH_MS = 1000;
let pressed: { el: Element; at: number } | null = null;
window.addEventListener('pointerdown', (e) => { if (e.target instanceof Element) pressed = { el: e.target, at: performance.now() }; }, true);
// 行が見えているか。.main の枠のうち、浮いているヘッダと切断のバナーより下を見える範囲とする。
// 仮想の一覧は先読みの行を枠の外にも描くので、一覧のスクロールの枠とも重ねて見る。
const visibleInMain = (el: Element): boolean => {
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  const main = document.querySelector('.main');
  if (!main) return true;
  const box = main.getBoundingClientRect();
  let top = box.top;
  for (const cover of document.querySelectorAll('.header, .conn-banner')) top = Math.max(top, cover.getBoundingClientRect().bottom);
  let bottom = box.bottom;
  const list = el.closest('.list-scroll');
  if (list) { const lr = list.getBoundingClientRect(); top = Math.max(top, lr.top); bottom = Math.min(bottom, lr.bottom); }
  return r.bottom > top && r.top < bottom && r.right > box.left && r.left < box.right;
};
const present = createPresent({
  startViewTransition: typeof document.startViewTransition === 'function' ? (update) => document.startViewTransition(update) : undefined,
  reducedMotion: () => matchMedia('(prefers-reduced-motion: reduce)').matches,
  flushSync,
  root: document,
  pressed: () => (pressed && performance.now() - pressed.at < PRESS_FRESH_MS ? pressed.el : null),
  focused: () => document.activeElement,
  visible: visibleInMain,
});
// 遷移のコピーに当たったクリックは、遷移を終わらせて下の部品へ通す。
document.addEventListener('click', (e) => clickThrough(e, { root: document.documentElement, skip: present.skip, hit: (x, y) => document.elementFromPoint(x, y) }), true);
const runtime = createRuntime({
  api,
  ws: (h) => createWs({ url: `${wsProto}://${location.host}/ws`, ...h }),
  location: createHashLocation(history, location, (cb) => { window.addEventListener('hashchange', cb); return () => window.removeEventListener('hashchange', cb); }),
  storage: createSafeStorage(() => localStorage),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  // サーバの配信は 1 コマ（約 16ms）ぶん溜めてまとめて当てる。プロジェクトの配り直しのように何十件も続けて到着しても、描き直しは 1 回で済む。
  // requestAnimationFrame は隠れたウィンドウで止まり、入力待ちの知らせが遅れるので使わない。
  batchServerEvents: (fn) => { window.setTimeout(fn, 16); },
  terminals,
  // ダイアログは状態が変わった次の描画で現れる。画面の移り変わりで包むと描き替えがさらに遅れるので、現れるまで次の描画ごとに探す。
  focus: (t) => focusSoon(() => document.getElementById(FOCUS_IDS[t]), (cb) => { requestAnimationFrame(cb); }),
  // ウィンドウに戻ってきたら他端末の変更を引く。間引きはサーバ側で行う。
  onWindowFocus: (cb) => { window.addEventListener('focus', cb); return () => window.removeEventListener('focus', cb); },
  // ウィンドウが前面を離れたら、見ている会話の知らせを外す。
  onWindowBlur: (cb) => { window.addEventListener('blur', cb); return () => window.removeEventListener('blur', cb); },
  // ページを閉じる間際（アプリを閉じる、再読み込み）。WebKit は beforeunload を出さないことがあるので pagehide も聞く。
  onPageHide: (cb) => {
    window.addEventListener('pagehide', cb);
    window.addEventListener('beforeunload', cb);
    return () => { window.removeEventListener('pagehide', cb); window.removeEventListener('beforeunload', cb); };
  },
  // ページが見える状態に戻ったら、通知の許可を読み直す（focus が来ない戻り方もある）。
  onWindowVisible: (cb) => {
    const h = () => { if (document.visibilityState === 'visible') cb(); };
    document.addEventListener('visibilitychange', h);
    return () => document.removeEventListener('visibilitychange', h);
  },
  // ページが隠れたら、ほかの PC の会話の監視を外す。
  onWindowHidden: (cb) => {
    const h = () => { if (document.visibilityState === 'hidden') cb(); };
    document.addEventListener('visibilitychange', h);
    return () => document.removeEventListener('visibilitychange', h);
  },
  present,
  // 入力待ちをウィンドウの外へ知らせる。
  // デスクトップの Rust 側では macOS の通知と Dock のバッジ、ブラウザでは Web Notification を使う。
  notifier: pickNotifier(window as unknown as Partial<DesktopEnv> & BrowserEnv),
  // デスクトップアプリの中なら、ログを開くと再起動を Rust 側に頼める。ブラウザでは null になる。
  desktop: createDesktopBridge(window),
  releaseNotes: RELEASE_NOTES,
});
runtime.start();
createRoot(document.getElementById('root')!).render(<Root runtime={runtime} api={api} terminals={terminals} resident={createResidentBridge(window)} />);
