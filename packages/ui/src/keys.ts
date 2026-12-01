import type { MessageKey, MessageParamName, Translate } from '@agent-hangar/shared';

/** 引数を取らない文の鍵。行の説明と群の名前は、引数なしで引くのでこの形にする。 */
type PlainKey = { [K in MessageKey]: [MessageParamName<K>] extends [never] ? K : never }[MessageKey];
/** 打鍵（keys）だけを引数に取る文の鍵。説明の中に別の打鍵を添える行が使う。 */
type KeysKey = { [K in MessageKey]: [MessageParamName<K>] extends ['keys'] ? K : never }[MessageKey];

/**
 * アプリのキーの表。
 * 照合もヘルプの表示もこの 1 つの配列から引くので、覚え書きと実装がずれない。
 * 一覧の中の j や k のように、画面の中の部品が自分で処理するものは打鍵を持たない行として並べる。
 * 行の説明は文ではなく辞書の鍵（`shortcuts.key.*`）で持ち、見せるときに言語で引く。
 */

export type KeyId =
  | 'palette.open' | 'app.reload' | 'session.new' | 'session.newScratch' | 'orchestrator.toggle' | 'session.nextWaiting' | 'settings.open' | 'shortcuts.open' | 'sidebar.toggle'
  | 'nav.back' | 'nav.forward' | 'overlay.close'
  | 'tab.select' | 'tab.close' | 'split.toggle' | 'transcript.toggle' | 'transcript.find' | 'session.copyAddress' | 'session.copyId' | 'tab.move' | 'turn.move'
  | 'pane.splitRight' | 'pane.splitDown' | 'pane.remove' | 'pane.focusDir' | 'pane.zoom' | 'pane.openRight'
  | 'terminal.fontBigger' | 'terminal.fontSmaller' | 'terminal.fontReset'
  | 'list.move' | 'list.open' | 'list.terminal' | 'list.editor' | 'list.state'
  | 'todo.move' | 'todo.toggle' | 'todo.edit' | 'todo.remove' | 'todo.reorder' | 'todo.reject' | 'todo.add' | 'todo.undo';

export type KeyGroup = 'global' | 'session' | 'list' | 'todo';

/**
 * 1 つの打鍵。
 * `mod` は ⌘ と Ctrl のどちらでもよいことを表す。macOS では素のブラウザが ⌘ を渡さない場面があり、Windows と Linux では Ctrl が ⌘ の役をするためである。
 * `shift` を書かない行は ⇧ の有無を問わない。`?` のように ⇧ でしか打てない文字があるからである。
 */
export type KeyChord = {
  key: string; mod?: boolean; ctrlAlt?: boolean; shift?: boolean;
  /**
   * mod に ⌥ を重ねる（⌘⌥C）。macOS の ⌥ は文字を変える（⌥C は ç）ので、この打鍵だけは文字でなく物理キー（code）で当てる。
   */
  alt?: boolean;
  /** その OS でだけ受ける。mac は macOS だけ、other は Windows と Linux だけ。書かなければどちらでも受ける。 */
  os?: 'mac' | 'other';
  /** macOS の外で、ターミナルにフォーカスがあっても受ける（Ctrl+Shift の層とは別の打鍵、Ctrl+Alt+N）。 */
  inTerminal?: boolean;
};

/**
 * 表の 1 行。also は説明に添える別の打鍵（⌃⌥1–⌃⌥9）で、あれば labelKey は打鍵を引数に取る文になる。
 * 打鍵の表示は keys も also も macOS の記号で書き、見せるときに keyLabel で OS の書き方にする。
 * keysOther は macOS の外で keys の代わりに見せる打鍵である（割り当てが OS で違う行だけ）。
 * terminal は macOS の外で、ターミナルにフォーカスがある間に使う打鍵（⌃⇧K など）。書いた行だけが Ctrl+Shift の層で当たる。
 */
export type KeyBinding = { id: KeyId; group: KeyGroup; keys: string; keysOther?: string; terminal?: string; chords: KeyChord[];
  /**
   * macOS の外で、ターミナルの出ている画面（会話の画面）では keys の Ctrl の打鍵が効かず、terminal の打鍵だけが効く行。
   * いまはサイドバーの開閉（Ctrl+B）だけで、Root.tsx がその Ctrl+B をターミナルへ送る（#616）。
   * 吹き出しとパレットには、どの画面でも効く terminal の打鍵を出す（anywhereKeys）。
   */
  ctrlToTerminal?: true } & ({ labelKey: PlainKey; also?: undefined } | { labelKey: KeysKey; also: string });

/** 照合に使う打鍵の形。KeyboardEvent をそのまま渡せる。code は物理のキーで、⇧ で変わる前の文字を読むのに使う。 */
export type KeyEventLike = { key: string; code?: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean };

const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const ARROWS = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];

export const KEYMAP: KeyBinding[] = [
  // / も同じパレットを開く。ヘッダーの入口が打つ欄ではなく押す錠剤になったので、欄へ移る打鍵は無い。
  { id: 'palette.open', group: 'global', keys: '⌘K / /', terminal: '⌃⇧K', labelKey: 'shortcuts.key.paletteOpen', chords: [{ key: 'k', mod: true, shift: false }, { key: '/', shift: false }] },
  { id: 'session.new', group: 'global', keys: '⌘N', terminal: '⌃⇧N', labelKey: 'shortcuts.key.sessionNew', chords: [{ key: 'n', mod: true, shift: false }] },
  // macOS の外では Ctrl+Shift+N がターミナルの中の新しいセッション（Ctrl+N と同じ）になるので、クイックセッションは Ctrl+Alt+N にする。
  // Ctrl+Alt+N は xterm が ESC と ^N を送るだけで、Claude Code も readline も使っていないので、ターミナルの中でも受ける。
  { id: 'session.newScratch', group: 'global', keys: '⌘⇧N', keysOther: '⌃⌥N', terminal: '⌃⌥N', labelKey: 'shortcuts.key.sessionNewQuick', chords: [{ key: 'n', mod: true, shift: true, os: 'mac' }, { key: 'n', ctrlAlt: true, os: 'other', inTerminal: true }] },
  // 統括のパネルの開閉。⌘J（右パネル）に ⇧ を足した形で、macOS の外も同じ Ctrl+Shift+J にする（ターミナルの中でも受ける）。
  // そのため macOS の外では、ターミナルの中の右パネルの開閉を Ctrl+Shift の層から外し、Ctrl+Alt+J にしている（transcript.toggle）。
  { id: 'orchestrator.toggle', group: 'global', keys: '⌘⇧J', keysOther: '⌃⇧J', terminal: '⌃⇧J', labelKey: 'shortcuts.key.orchestratorToggle', chords: [{ key: 'j', mod: true, shift: true, inTerminal: true }] },
  // ⌘I は、macOS の既定、Chrome（⌥⌘I や ⇧⌘I とは別）、Tauri の既定のメニュー、xterm、Claude Code のどれも使っていない。
  // ⌘ 付きなので、ターミナルにフォーカスがあっても Root に到達する。I は「入力（input）待ち」の頭文字である。
  { id: 'session.nextWaiting', group: 'global', keys: '⌘I', terminal: '⌃⇧I', labelKey: 'shortcuts.key.sessionNextWaiting', chords: [{ key: 'i', mod: true, shift: false }] },
  { id: 'settings.open', group: 'global', keys: '⌘,', terminal: '⌃⇧,', labelKey: 'shortcuts.key.settingsOpen', chords: [{ key: ',', mod: true, shift: false }] },
  { id: 'nav.back', group: 'global', keys: '⌘[ / ⌘←', terminal: '⌃⇧[', labelKey: 'shortcuts.key.navBack', chords: [{ key: '[', mod: true, shift: false }, { key: 'ArrowLeft', mod: true, shift: false }] },
  { id: 'nav.forward', group: 'global', keys: '⌘] / ⌘→', terminal: '⌃⇧]', labelKey: 'shortcuts.key.navForward', chords: [{ key: ']', mod: true, shift: false }, { key: 'ArrowRight', mod: true, shift: false }] },
  // 会話の画面（ターミナルの出ている画面）の Ctrl+B は、開閉せずにターミナルへ送る（Root.tsx、#616）。
  // Claude Code の「ctrl+b to run in background」と psmux・tmux の prefix を、ターミナルの外で打ったときにサイドバーが閉じないようにするためである。
  // ⌘B（macOS）と Ctrl+Shift+B（ほかの OS）は、どの画面でも開閉する。
  { id: 'sidebar.toggle', group: 'global', keys: '⌘B', terminal: '⌃⇧B', labelKey: 'shortcuts.key.sidebarToggle', ctrlToTerminal: true, chords: [{ key: 'b', mod: true, shift: false }] },
  { id: 'shortcuts.open', group: 'global', keys: '? / ⌘/', terminal: '⌃⇧/', labelKey: 'shortcuts.key.shortcutsOpen', chords: [{ key: '?' }, { key: '/', mod: true }] },
  // 画面全体を読み直す。動いている Claude と tmux は止まらず、ターミナルはつなぎ直すだけである（サーバの pty/relay.ts は attach の口だけを閉じる）。
  // macOS は ⌘R。ほかは F5 と Ctrl+Shift+R で、Ctrl+R はターミナルの履歴検索（readline と Claude Code）なので取らない。
  // F5 と Ctrl+Shift+R はターミナルの中でも受ける。xterm は F5 を ESC [15~ として送るが、ターミナルの中の F5 を使うアプリは少ない。
  { id: 'app.reload', group: 'global', keys: '⌘R', keysOther: 'F5 / ⌃⇧R', terminal: '⌃⇧R', labelKey: 'shortcuts.key.appReload', chords: [{ key: 'r', mod: true, shift: false, os: 'mac' }, { key: 'F5', os: 'other', inTerminal: true }, { key: 'r', mod: true, shift: true, os: 'other', inTerminal: true }] },
  { id: 'overlay.close', group: 'global', keys: 'Esc', labelKey: 'shortcuts.key.overlayClose', chords: [{ key: 'Escape' }] },
  { id: 'tab.select', group: 'session', keys: '⌘1–⌘9', terminal: '⌃⇧1–9', labelKey: 'shortcuts.key.tabSelect', also: '⌃⌥1–⌃⌥9', chords: [...digits.map((d) => ({ key: d, mod: true, shift: false })), ...digits.map((d) => ({ key: d, ctrlAlt: true }))] },
  { id: 'tab.close', group: 'session', keys: '⌘W', terminal: '⌃⇧W', labelKey: 'shortcuts.key.tabClose', chords: [{ key: 'w', mod: true, shift: false }] },
  { id: 'split.toggle', group: 'session', keys: '⌘\\', terminal: '⌃⇧\\', labelKey: 'shortcuts.key.splitToggle', chords: [{ key: '\\', mod: true, shift: false }] },
  // ターミナルの中は Ctrl+Alt+J。Ctrl+Shift+J は macOS の ⌘⇧J にそろえて統括に使う。
  { id: 'transcript.toggle', group: 'session', keys: '⌘J', terminal: '⌃⌥J', labelKey: 'shortcuts.key.transcriptToggle', chords: [{ key: 'j', mod: true, shift: false }, { key: 'j', ctrlAlt: true, shift: false, os: 'other', inTerminal: true }] },
  // セッションの宛先（別の Claude に渡す 1 行）をコピーする。macOS の ⌘⇧C は、xterm も Claude Code も使っていない。
  // ほかの OS の Ctrl+Shift+C はターミナルのコピーなので取らず、Ctrl+Alt+C にする（ターミナルの外だけで受ける）。
  { id: 'session.copyAddress', group: 'session', keys: '⌘⇧C', keysOther: '⌃⌥C', labelKey: 'shortcuts.key.sessionCopyAddress', chords: [{ key: 'c', mod: true, shift: true, os: 'mac' }, { key: 'c', ctrlAlt: true, shift: false, os: 'other' }] },
  // claude -r に渡す Claude Code のセッション ID だけをコピーする。宛先の打鍵に ⌥（ほかの OS は ⇧）を足した形にする。
  { id: 'session.copyId', group: 'session', keys: '⌘⌥C', keysOther: '⌃⌥⇧C', labelKey: 'shortcuts.key.sessionCopyId', chords: [{ key: 'c', mod: true, alt: true, os: 'mac' }, { key: 'c', ctrlAlt: true, shift: true, os: 'other' }] },
  // 終わったセッションのトランスクリプトが出ているときだけ受ける。ターミナルが出ているときは奪わない（Root.tsx）。
  { id: 'transcript.find', group: 'session', keys: '⌘F', labelKey: 'shortcuts.key.transcriptFind', chords: [{ key: 'f', mod: true, shift: false }] },
  // 画面の分割（別のセッションを並べる）。macOS は ⌘D と ⌘⇧D（右と下に空のペイン）、⌘⇧W（操作中のペインを外す）、⌘⌥矢印（隣へ）、⌘⇧↩（最大化と解除）で、ターミナルの中でも受ける。
  // ⌘ の付いた打鍵は xterm も Claude Code も使っていない。⌘W（シェルタブを閉じる）は ⇧ の有無で分かれ、⌘⇧W は表のどの行とも重ならない。
  // ⌘← と ⌘→（戻る・進む）は ⌥ が付かないので、⌘⌥ の矢印と重ならない（hits が ⌥ の有無で分ける）。
  // macOS の外は ⌃⌥ の組にそろえる（クイックセッションの Ctrl+Alt+N、宛先の Ctrl+Alt+C と同じ流儀）。
  // Ctrl+D はターミナルの EOF、Ctrl+Shift+W は表のタブを閉じる（ターミナルの中の層）なので、どちらも取らない。
  // Ctrl+Alt+矢印は Windows のグラフィックドライバの画面回転と Linux のデスクトップ切替に取られやすいので、矢印だけは ⇧ を足した Ctrl+Alt+Shift+矢印にする。
  // 分割の打鍵は、ターミナルにフォーカスがある間が使う時間の大半なので、ほかの OS でもターミナルの中で受ける（inTerminal）。xterm は Ctrl+Alt+文字を ESC と制御文字で送るだけで、Claude Code も readline も使っていない。
  { id: 'pane.splitRight', group: 'session', keys: '⌘D', keysOther: '⌃⌥D', labelKey: 'shortcuts.key.paneSplitRight', chords: [{ key: 'd', mod: true, shift: false, os: 'mac' }, { key: 'd', ctrlAlt: true, shift: false, os: 'other', inTerminal: true }] },
  { id: 'pane.splitDown', group: 'session', keys: '⌘⇧D', keysOther: '⌃⌥⇧D', labelKey: 'shortcuts.key.paneSplitDown', chords: [{ key: 'd', mod: true, shift: true, os: 'mac' }, { key: 'd', ctrlAlt: true, shift: true, os: 'other', inTerminal: true }] },
  { id: 'pane.remove', group: 'session', keys: '⌘⇧W', keysOther: '⌃⌥W', labelKey: 'shortcuts.key.paneRemove', chords: [{ key: 'w', mod: true, shift: true, os: 'mac' }, { key: 'w', ctrlAlt: true, shift: false, os: 'other', inTerminal: true }] },
  { id: 'pane.focusDir', group: 'session', keys: '⌘⌥←↑→↓', keysOther: '⌃⌥⇧←↑→↓', labelKey: 'shortcuts.key.paneFocusDir', chords: [...ARROWS.map((k) => ({ key: k, mod: true, alt: true, os: 'mac' as const })), ...ARROWS.map((k) => ({ key: k, ctrlAlt: true, shift: true, os: 'other' as const, inTerminal: true }))] },
  { id: 'pane.zoom', group: 'session', keys: '⌘⇧↵', keysOther: '⌃⌥↵', labelKey: 'shortcuts.key.paneZoom', chords: [{ key: 'Enter', mod: true, shift: true, os: 'mac' }, { key: 'Enter', ctrlAlt: true, shift: false, os: 'other', inTerminal: true }] },
  // ⌥クリック（ほかは Alt+クリック）は打鍵ではなく、行のクリックの修飾である（views/Sidebar.tsx と views/SessionRows.tsx）。
  { id: 'pane.openRight', group: 'session', keys: '⌥Click', labelKey: 'shortcuts.key.paneOpenRight', chords: [] },
  { id: 'tab.move', group: 'session', keys: '← / →', labelKey: 'shortcuts.key.tabMove', chords: [] },
  { id: 'turn.move', group: 'session', keys: 'j / k / ↑ / ↓', labelKey: 'shortcuts.key.turnMove', chords: [] },
  // 文字の大きさは、macOS の外のターミナルの中では受けない（terminal を書かない）。Ctrl+Shift+- は Claude Code の取り消し（Ctrl+_）だからである。
  // US 配列の ⌘+ は ⌘⇧= なので = と + の両方で受ける。JIS 配列の + は ; のキーにあり、ブラウザと同じく ⌘; でも受ける。
  { id: 'terminal.fontBigger', group: 'session', keys: '⌘+', labelKey: 'shortcuts.key.terminalFontBigger', chords: [{ key: '+', mod: true }, { key: '=', mod: true }, { key: ';', mod: true }] },
  { id: 'terminal.fontSmaller', group: 'session', keys: '⌘−', labelKey: 'shortcuts.key.terminalFontSmaller', chords: [{ key: '-', mod: true }] },
  { id: 'terminal.fontReset', group: 'session', keys: '⌘0', labelKey: 'shortcuts.key.terminalFontReset', chords: [{ key: '0', mod: true, shift: false }] },
  { id: 'list.move', group: 'list', keys: 'j / k / ↑ / ↓', labelKey: 'shortcuts.key.listMove', chords: [] },
  { id: 'list.open', group: 'list', keys: 'Enter', labelKey: 'shortcuts.key.listOpen', chords: [] },
  { id: 'list.terminal', group: 'list', keys: 'o', labelKey: 'shortcuts.key.listTerminal', chords: [] },
  { id: 'list.editor', group: 'list', keys: 'e', labelKey: 'shortcuts.key.listEditor', chords: [] },
  { id: 'list.state', group: 'list', keys: '.', labelKey: 'shortcuts.key.listStatus', chords: [] },
  // TODO の欄（プロジェクトの画面の右の欄）は、欄の行にフォーカスがある間だけ自分で受ける（views/TodoList.tsx）。
  { id: 'todo.move', group: 'todo', keys: 'j / k / ↑ / ↓', labelKey: 'shortcuts.key.todoMove', chords: [] },
  { id: 'todo.toggle', group: 'todo', keys: 'Space / x', labelKey: 'shortcuts.key.todoToggle', chords: [] },
  { id: 'todo.edit', group: 'todo', keys: 'Enter', labelKey: 'shortcuts.key.todoEdit', chords: [] },
  { id: 'todo.remove', group: 'todo', keys: '⌫', keysOther: 'Backspace', labelKey: 'shortcuts.key.todoRemove', chords: [] },
  { id: 'todo.reorder', group: 'todo', keys: '⌥↑ / ⌥↓', labelKey: 'shortcuts.key.todoReorder', also: '⌥⌘↑ / ⌥⌘↓', chords: [] },
  { id: 'todo.reject', group: 'todo', keys: 'r', labelKey: 'shortcuts.key.todoReject', chords: [] },
  { id: 'todo.add', group: 'todo', keys: 'a', labelKey: 'shortcuts.key.todoAdd', chords: [] },
  { id: 'todo.undo', group: 'todo', keys: '⌘Z', labelKey: 'shortcuts.key.todoUndo', chords: [] },
];

export const GROUP_KEY: Record<KeyGroup, PlainKey> = { global: 'shortcuts.group.global', session: 'shortcuts.group.session', list: 'shortcuts.group.list', todo: 'shortcuts.group.todo' };

/** 物理のキー（code）から、⇧ を押す前の文字を読む。US 配列の位置で読み、知らないキーは key のまま。 */
const CODE_KEY: Record<string, string> = { Slash: '/', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Comma: ',', Period: '.', Equal: '=', Minus: '-', Semicolon: ';', Quote: "'", Backquote: '`' };
function baseKey(e: KeyEventLike): string {
  const c = e.code ?? '';
  if (/^Key[A-Z]$/.test(c)) return c.slice(3).toLowerCase();
  if (/^Digit\d$/.test(c)) return c.slice(5);
  return CODE_KEY[c] ?? e.key.toLowerCase();
}

/**
 * macOS の外の Ctrl+Shift の層。ターミナルの中で Hangar に送る打鍵で、ターミナルの外でも同じ操作になる。
 * 当たるのは表に Ctrl+Shift（⌃⇧）の terminal を書いた行の、⌘（Ctrl）の打鍵だけで、矢印は入れない（ターミナルと入力欄の単語の選択である）。
 * terminal が Ctrl+Alt の行（右パネルの開閉）は、この層ではなく inTerminal の打鍵で当てる。
 */
function shiftLayer(e: KeyEventLike): KeyId | null {
  if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return null;
  const k = baseKey(e);
  for (const b of KEYMAP) {
    if (b.terminal === undefined || !b.terminal.startsWith('⌃⇧')) continue;
    if (b.chords.some((c) => c.mod && c.shift !== true && c.os === undefined && !c.key.startsWith('Arrow') && c.key === k)) return b.id;
  }
  return null;
}

function hits(c: KeyChord, e: KeyEventLike): boolean {
  if (c.alt) return e.code === (c.key.length === 1 ? `Key${c.key.toUpperCase()}` : c.key) && (!!e.metaKey || !!e.ctrlKey) && !!e.altKey && (c.shift === undefined || c.shift === !!e.shiftKey);
  if (c.key.toLowerCase() !== e.key.toLowerCase()) return false;
  if (c.shift !== undefined && c.shift !== !!e.shiftKey) return false;
  // ⌃⌥ の組み合わせは、素のブラウザが ⌘1–⌘9 を渡さないときの逃げ道なので、この 1 通りだけを認める。
  if (c.ctrlAlt) return !!e.ctrlKey && !!e.altKey && !e.metaKey;
  if (c.mod) return (!!e.metaKey || !!e.ctrlKey) && !e.altKey;
  return !e.metaKey && !e.ctrlKey && !e.altKey;
}

/**
 * 画面を開いている PC の OS（Node の process.platform の値）。
 * hangar の画面は、サーバと同じ PC のブラウザか WebView で開くので、ブラウザの名乗りから読む。
 * 名乗りに Windows があれば win32、Macintosh か Mac OS X があるか名乗りが無ければ darwin、ほか（ブラウザで開いた Linux など）は linux とする。
 * 打鍵と表示（⌘ か Ctrl か）、tmux の入れ方、通知の案内は、どれもこの 1 つの判定から決める。
 */
export function clientPlatform(userAgent: string | undefined = globalThis.navigator?.userAgent): 'darwin' | 'win32' | 'linux' {
  if (userAgent === undefined) return 'darwin';
  if (/Windows/.test(userAgent)) return 'win32';
  return /Macintosh|Mac OS X/.test(userAgent) ? 'darwin' : 'linux';
}

/** 画面を開いている PC が macOS か。clientPlatform と同じ判定である。 */
export function isMacClient(userAgent: string | undefined = globalThis.navigator?.userAgent): boolean {
  return clientPlatform(userAgent) === 'darwin';
}

/** macOS の外での、記号の読み替え。修飾は「名前+」にして、次のキーへつなぐ。 */
const NAMED: Record<string, string> = { '⌘': 'Ctrl+', '⌃': 'Ctrl+', '⌥': 'Alt+', '⇧': 'Shift+', '↵': 'Enter', '⏎': 'Enter' };

/**
 * 表と画面に書くキーを、画面を開いている OS の書き方にする。
 * 表と辞書は macOS の記号で書き（⌘K、⌘⇧N、⌃⌥1）、Windows と Linux ではここで Ctrl+K、Ctrl+Shift+N、Ctrl+Alt+1 にする。
 * 照合は `mod` が ⌘ と Ctrl の両方で受けるので、見せ方だけを変える。
 */
export function keyLabel(text: string, mac: boolean = isMacClient()): string {
  return mac ? text : text.replace(/[⌘⌃⌥⇧↵⏎]/g, (c) => NAMED[c]!);
}

/** 行の説明。添える打鍵も OS の書き方にする。 */
export function bindingLabel(t: Translate, b: KeyBinding, mac: boolean = isMacClient()): string {
  return b.also === undefined ? t(b.labelKey) : t(b.labelKey, { keys: keyLabel(b.also, mac) });
}

/** 照合の前提。mac は画面を開いている PC が macOS か、terminal はターミナルにフォーカスがあるか。 */
export type MatchContext = { mac?: boolean; terminal?: boolean };

/** 打鍵に当たる操作を返す。当たらなければ null。 */
export function matchKey(e: KeyEventLike, ctx: MatchContext = {}): KeyId | null {
  const mac = ctx.mac ?? isMacClient();
  if (!mac) {
    const layered = shiftLayer(e);
    if (layered) return layered;
  }
  if (ctx.terminal) {
    // ターミナルの中の打鍵はターミナルのものである。macOS は ⌘ の付いたものだけ、ほかは Ctrl+Shift の層と inTerminal の打鍵だけを受ける。
    if (mac && !e.metaKey) return null;
    if (!mac) {
      for (const b of KEYMAP) for (const c of b.chords) if (c.inTerminal && c.os !== 'mac' && hits(c, e)) return b.id;
      return null;
    }
  }
  for (const b of KEYMAP) {
    for (const c of b.chords) {
      if ((c.os === 'mac' && !mac) || (c.os === 'other' && mac)) continue;
      if (hits(c, e)) return b.id;
    }
  }
  return null;
}

/** 表のキーの欄に出す打鍵。macOS の外で割り当てが違う行は、そちらを出す。 */
export function displayKeys(b: KeyBinding, mac: boolean = isMacClient()): string {
  return mac ? b.keys : keyLabel(b.keysOther ?? b.keys, false);
}

/**
 * どの画面でも効く打鍵。パレットの行とボタンの吹き出しに出す。
 * macOS の外で、ターミナルの出ている画面では Ctrl の打鍵が効かない行（ctrlToTerminal）は、terminal の打鍵を出す。
 */
export function anywhereKeys(b: KeyBinding, mac: boolean = isMacClient()): string {
  return !mac && b.ctrlToTerminal && b.terminal ? keyLabel(b.terminal, false) : displayKeys(b, mac);
}

/** macOS の外で、ターミナルの中で使う打鍵。macOS は同じ ⌘ の打鍵なので null、ターミナルへ渡す行も null。 */
export function terminalKeysLabel(b: KeyBinding, mac: boolean = isMacClient()): string | null {
  return mac || b.terminal === undefined ? null : keyLabel(b.terminal, false);
}

/** ⌘（Ctrl）の打鍵の key を、aria-keyshortcuts のキーの名前にする。 */
const ariaKey = (k: string): string => (k.length === 1 ? k.toUpperCase() : k);

/**
 * ボタンの aria-keyshortcuts。macOS は Meta+<キー>、ほかは Control+<キー> と、ターミナルの中の Control+Shift+<キー>（右パネルの開閉だけは Control+Alt+<キー>）を空白で並べる。
 */
export function ariaKeyShortcuts(id: KeyId, mac: boolean = isMacClient()): string {
  const b = KEYMAP.find((k) => k.id === id)!;
  const c = b.chords.find((x) => x.mod && x.shift !== true && x.os === undefined)!;
  const k = ariaKey(c.key);
  if (mac) return `Meta+${k}`;
  // 会話の画面で Ctrl の打鍵がターミナルへ渡る行は、どこでも効く Control+Shift だけを書く（吹き出しの anywhereKeys と同じ）。
  if (b.ctrlToTerminal && b.terminal !== undefined) return `Control+Shift+${k}`;
  if (b.terminal === undefined) return `Control+${k}`;
  return b.terminal.startsWith('⌃⌥') ? `Control+${k} Control+Alt+${k}` : `Control+${k} Control+Shift+${k}`;
}

/**
 * title に書く打鍵。glyph は macOS の記号で書いた打鍵（⌘J）。
 * macOS の外でターミナルの中の打鍵がある行は、「Ctrl+J、ターミナルの中では Ctrl+Shift+J」のように両方を書く。
 */
export function shortcutHint(t: Translate, id: KeyId, glyph: string, mac: boolean = isMacClient()): string {
  const b = KEYMAP.find((k) => k.id === id)!;
  const terminal = terminalKeysLabel(b, mac);
  return terminal === null ? keyLabel(glyph, mac) : t('shortcuts.hint.inTerminal', { keys: keyLabel(glyph, mac), terminal });
}
