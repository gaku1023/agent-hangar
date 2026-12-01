import { describe, expect, it } from 'vitest';
import { translator } from '@agent-hangar/shared';
import { anywhereKeys, ariaKeyShortcuts, bindingLabel, clientPlatform, displayKeys, isMacClient, keyLabel, KEYMAP, matchKey, terminalKeysLabel, type KeyEventLike } from './keys.ts';
import { LINUX_UA, MAC_UA, setClientUserAgent, WINDOWS_UA } from './test/client.ts';

const ja = translator('ja');
const en = translator('en');
/** 行の説明を日本語で引く。 */
const labelOf = (id: string) => {
  const b = KEYMAP.find((k) => k.id === id);
  return b ? bindingLabel(ja, b) : undefined;
};

describe('キーマップ', () => {
  it('⌘ でも Ctrl でも同じ操作に当たる', () => {
    expect(matchKey({ key: 'b', metaKey: true })).toBe('sidebar.toggle');
    expect(matchKey({ key: 'B', metaKey: true, shiftKey: true })).toBeNull();
    expect(matchKey({ key: 'k', metaKey: true })).toBe('palette.open');
    expect(matchKey({ key: 'k', ctrlKey: true })).toBe('palette.open');
    expect(matchKey({ key: '\\', ctrlKey: true })).toBe('split.toggle');
    expect(matchKey({ key: 'j', ctrlKey: true })).toBe('transcript.toggle');
  });

  it('⌘F はトランスクリプト内を検索する。一覧に「トランスクリプト内を検索」として出る', () => {
    expect(matchKey({ key: 'f', metaKey: true })).toBe('transcript.find');
    expect(matchKey({ key: 'f', ctrlKey: true })).toBe('transcript.find');
    expect(matchKey({ key: 'f' })).toBeNull();
    expect(KEYMAP.find((b) => b.id === 'transcript.find')).toMatchObject({ group: 'session', keys: '⌘F' });
    expect(labelOf('transcript.find')).toBe('トランスクリプト内を検索');
  });

  it('⇧ の有無で新規とクイックセッションを分ける', () => {
    expect(matchKey({ key: 'n', metaKey: true })).toBe('session.new');
    expect(matchKey({ key: 'N', metaKey: true, shiftKey: true })).toBe('session.newScratch');
  });

  it('⌘⇧J は統括のパネルを開け閉めする。⌘J の右パネルとは別で、一覧に載る', () => {
    expect(matchKey({ key: 'J', metaKey: true, shiftKey: true }, { mac: true, terminal: false })).toBe('orchestrator.toggle');
    expect(matchKey({ key: 'J', code: 'KeyJ', metaKey: true, shiftKey: true }, MAC_TERM)).toBe('orchestrator.toggle');
    expect(matchKey({ key: 'j', metaKey: true })).toBe('transcript.toggle');
    expect(KEYMAP.find((b) => b.id === 'orchestrator.toggle')).toMatchObject({ group: 'global', keys: '⌘⇧J', keysOther: '⌃⇧J' });
    expect(labelOf('orchestrator.toggle')).toBe('統括を開く・閉じる');
    expect(bindingLabel(en, KEYMAP.find((b) => b.id === 'orchestrator.toggle')!)).toBe('Toggle orchestrator');
    // macOS の外も ⌘⇧J と同じ Ctrl+Shift+J で、ターミナルの中でも外でも統括。端末の中の右パネルは Ctrl+Alt+J に移した。
    expect(matchKey({ key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true }, WIN_TERM)).toBe('orchestrator.toggle');
    expect(matchKey({ key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true }, { mac: false, terminal: false })).toBe('orchestrator.toggle');
    expect(matchKey({ key: 'j', code: 'KeyJ', ctrlKey: true, altKey: true }, WIN_TERM)).toBe('transcript.toggle');
    expect(matchKey({ key: 'j', code: 'KeyJ', ctrlKey: true }, { mac: false, terminal: false })).toBe('transcript.toggle');
    expect(displayKeys(KEYMAP.find((b) => b.id === 'orchestrator.toggle')!, false)).toBe('Ctrl+Shift+J');
    expect(terminalKeysLabel(KEYMAP.find((b) => b.id === 'transcript.toggle')!, false)).toBe('Ctrl+Alt+J');
    expect(ariaKeyShortcuts('transcript.toggle', false)).toBe('Control+J Control+Alt+J');
  });

  it('⌘W の説明は、閉じるのがフォーカスのあるペインのシェルタブだけだと書く', () => {
    expect(labelOf('tab.close')).toBe('操作中のペインのシェルタブを閉じる（無ければペインを分割から除外）');
  });

  it('文字キーは大小を問わない', () => {
    expect(matchKey({ key: 'W', metaKey: true })).toBe('tab.close');
  });

  it('タブの選択は ⌘1–9 と ⌃⌥1–9 の両方で当たる', () => {
    expect(matchKey({ key: '3', metaKey: true })).toBe('tab.select');
    expect(matchKey({ key: '3', ctrlKey: true, altKey: true })).toBe('tab.select');
    expect(matchKey({ key: '0', metaKey: true })).not.toBe('tab.select');
  });

  it('⌘+ ⌘− ⌘0 で端末の文字の大きさを変える', () => {
    // US 配列の ⌘+ は ⌘⇧= なので、⇧ の有無を問わず = と + の両方で当たる。
    expect(matchKey({ key: '=', metaKey: true })).toBe('terminal.fontBigger');
    expect(matchKey({ key: '+', metaKey: true, shiftKey: true })).toBe('terminal.fontBigger');
    // JIS 配列の + は ; のキーの ⇧ にある。ブラウザと同じく ⇧ 無しの ⌘; でも大きくする。
    expect(matchKey({ key: ';', metaKey: true })).toBe('terminal.fontBigger');
    expect(matchKey({ key: '-', metaKey: true })).toBe('terminal.fontSmaller');
    expect(matchKey({ key: '0', metaKey: true })).toBe('terminal.fontReset');
    expect(matchKey({ key: '0', ctrlKey: true })).toBe('terminal.fontReset');
    // 修飾の無い - や 0 は文字である。
    expect(matchKey({ key: '-' })).toBeNull();
    expect(matchKey({ key: '0' })).toBeNull();
  });

  it('戻ると進むは括弧でも矢印でも当たる', () => {
    expect(matchKey({ key: '[', metaKey: true })).toBe('nav.back');
    expect(matchKey({ key: 'ArrowLeft', metaKey: true })).toBe('nav.back');
    expect(matchKey({ key: ']', metaKey: true })).toBe('nav.forward');
    expect(matchKey({ key: 'ArrowRight', metaKey: true })).toBe('nav.forward');
  });

  it('? と ⌘/ でキーの一覧、/ でパレット', () => {
    expect(matchKey({ key: '?', shiftKey: true })).toBe('shortcuts.open');
    expect(matchKey({ key: '/', metaKey: true })).toBe('shortcuts.open');
    expect(matchKey({ key: '/' })).toBe('palette.open');
  });

  it('修飾の無い文字キーは一覧の中の操作なので、ここでは当たらない', () => {
    expect(matchKey({ key: 'j' })).toBeNull();
    expect(matchKey({ key: 'm' })).toBeNull();
  });

  it('⌥ の付いた組み合わせは、⌃⌥ のタブ切替を除いて当たらない', () => {
    expect(matchKey({ key: 'k', metaKey: true, altKey: true })).toBeNull();
  });

  it('画面の再読み込みは macOS が ⌘R、ほかは F5 と Ctrl+Shift+R。Ctrl+R はターミナルの履歴検索なので取らない', () => {
    const MAC = { mac: true, terminal: false };
    expect(matchKey({ key: 'r', code: 'KeyR', metaKey: true }, MAC)).toBe('app.reload');
    expect(matchKey({ key: 'r', code: 'KeyR', metaKey: true }, { mac: true, terminal: true })).toBe('app.reload');
    expect(matchKey({ key: 'R', code: 'KeyR', metaKey: true, shiftKey: true }, MAC)).toBeNull();
    const W = { mac: false, terminal: false };
    const WT = { mac: false, terminal: true };
    for (const ctx of [W, WT]) {
      expect(matchKey({ key: 'F5', code: 'F5' }, ctx)).toBe('app.reload');
      expect(matchKey({ key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true }, ctx)).toBe('app.reload');
      expect(matchKey({ key: 'r', code: 'KeyR', ctrlKey: true }, ctx)).toBeNull();
    }
    const b = KEYMAP.find((k) => k.id === 'app.reload')!;
    expect(b.group).toBe('global');
    expect(displayKeys(b, true)).toBe('⌘R');
    expect(displayKeys(b, false)).toBe('F5 / Ctrl+Shift+R');
    expect(terminalKeysLabel(b, false)).toBe('Ctrl+Shift+R');
    expect(labelOf('app.reload')).toBe('画面を再読み込み');
  });

  it('同じ打鍵を 2 つの操作に割り当てていない', () => {
    const seen = new Map<string, string>();
    for (const b of KEYMAP) {
      for (const c of b.chords) {
        const sig = `${c.key.toLowerCase()}|${c.mod ? 'mod' : ''}${c.ctrlAlt ? 'ctrlAlt' : ''}|${c.shift ?? 'any'}`;
        expect(seen.get(sig), `${sig} が ${seen.get(sig)} と ${b.id} で重なっている`).toBeUndefined();
        seen.set(sig, b.id);
      }
    }
  });

  it('一覧の上下は矢印でも動くことを一覧に書く', () => {
    expect(KEYMAP.find((b) => b.id === 'list.move')?.keys).toBe('j / k / ↑ / ↓');
    expect(KEYMAP.find((b) => b.id === 'list.state')?.keys).toBe('.');
  });

  it('タブの列とターンの目次の矢印も、セッションの節に載せる', () => {
    const session = KEYMAP.filter((b) => b.group === 'session').map((b) => b.keys);
    expect(session).toContain('← / →');
    expect(session).toContain('j / k / ↑ / ↓');
  });

  it('⌘I で次の入力待ちへ。Ctrl+I でも当たる', () => {
    expect(matchKey({ key: 'i', metaKey: true })).toBe('session.nextWaiting');
    expect(matchKey({ key: 'i', ctrlKey: true })).toBe('session.nextWaiting');
    expect(matchKey({ key: 'I', metaKey: true, shiftKey: true })).toBeNull();
    expect(matchKey({ key: 'i' })).toBeNull();
    expect(KEYMAP.find((b) => b.id === 'session.nextWaiting')).toMatchObject({ group: 'global', keys: '⌘I' });
    expect(labelOf('session.nextWaiting')).toBe('次の要対応へ');
  });

  it('どの行にも表示するキーと説明がある', () => {
    for (const b of KEYMAP) {
      expect(b.keys, b.id).not.toBe('');
      // 日本語と英語の両方に説明があり、鍵のまま返ってはいない。
      expect(bindingLabel(ja, b), b.id).not.toBe(b.labelKey);
      expect(bindingLabel(en, b), b.id).not.toBe(b.labelKey);
      // 引数のディレクトリが残っていない。
      expect(bindingLabel(ja, b), b.id).not.toContain('{');
    }
  });
});

describe('画面を開いている OS', () => {
  it('ブラウザの名乗りから macOS かを読む。名乗りが無ければ macOS とみなす', () => {
    expect(isMacClient(MAC_UA)).toBe(true);
    expect(isMacClient(WINDOWS_UA)).toBe(false);
    expect(isMacClient(LINUX_UA)).toBe(false);
    expect(isMacClient(undefined)).toBe(true);
  });

  it('macOS かどうかは、画面の OS（clientPlatform）と同じ判定から決める', () => {
    for (const ua of [MAC_UA, WINDOWS_UA, LINUX_UA, undefined]) expect(isMacClient(ua)).toBe(clientPlatform(ua) === 'darwin');
    expect(clientPlatform(LINUX_UA)).toBe('linux');
  });

  it('引数を省くと、いまの名乗りを読む', () => {
    expect(isMacClient()).toBe(true);
    setClientUserAgent(WINDOWS_UA);
    expect(isMacClient()).toBe(false);
  });
});

describe('キーの表示', () => {
  it('macOS では記号のまま見せる', () => {
    for (const b of KEYMAP) expect(keyLabel(b.keys, true)).toBe(b.keys);
    expect(keyLabel('⌘↵', true)).toBe('⌘↵');
  });

  it('Windows と Linux では、⌘ を Ctrl に、記号を名前に読み替える', () => {
    expect(keyLabel('⌘K / /', false)).toBe('Ctrl+K / /');
    expect(keyLabel('⌘⇧N', false)).toBe('Ctrl+Shift+N');
    expect(keyLabel('⌘1–⌘9', false)).toBe('Ctrl+1–Ctrl+9');
    expect(keyLabel('⌘[ / ⌘←', false)).toBe('Ctrl+[ / Ctrl+←');
    expect(keyLabel('? / ⌘/', false)).toBe('? / Ctrl+/');
    expect(keyLabel('⌃⌥1–⌃⌥9', false)).toBe('Ctrl+Alt+1–Ctrl+Alt+9');
    expect(keyLabel('⌘↵', false)).toBe('Ctrl+Enter');
    expect(keyLabel('⇧⏎', false)).toBe('Shift+Enter');
    expect(keyLabel('⌥↑', false)).toBe('Alt+↑');
    expect(keyLabel('Esc', false)).toBe('Esc');
    // 修飾を持たない一覧のキーは変わらない。
    expect(keyLabel('j / k / ↑ / ↓', false)).toBe('j / k / ↑ / ↓');
  });

  it('OS を省くと、いまの名乗りで決める', () => {
    expect(keyLabel('⌘B')).toBe('⌘B');
    setClientUserAgent(WINDOWS_UA);
    expect(keyLabel('⌘B')).toBe('Ctrl+B');
  });

  it('表のどの行も、Windows では ⌘ と記号を残さない', () => {
    for (const b of KEYMAP) expect(keyLabel(b.keys, false), b.id).not.toMatch(/[⌘⌃⌥⇧↵⏎]/);
    for (const b of KEYMAP) expect(bindingLabel(ja, b, false), b.id).not.toMatch(/[⌘⌃⌥⇧↵⏎]/);
  });

  it('タブの選択の説明に添える打鍵も、OS の書き方にする', () => {
    const b = KEYMAP.find((k) => k.id === 'tab.select')!;
    expect(bindingLabel(ja, b, true)).toBe('タブを選択（⌃⌥1–⌃⌥9 でも）');
    expect(bindingLabel(ja, b, false)).toBe('タブを選択（Ctrl+Alt+1–Ctrl+Alt+9 でも）');
    expect(bindingLabel(en, b, false)).toBe('Select tab (also Ctrl+Alt+1–Ctrl+Alt+9)');
  });

  // 会話の画面（ターミナルの出ている画面）の Ctrl+B はターミナルへ送る（Root.tsx、#616）。
  // 一覧の説明は書き足さない（「キー」と「ターミナル内」の列で区別がつく）。
  // 吹き出しとパレットには、macOS の外ではどの画面でも効く Ctrl+Shift+B を見せる。macOS の ⌘B はどの画面でも効く。
  it('サイドバーの開閉は、一覧の説明はそのままで、どこでも効く打鍵として macOS の外では Ctrl+Shift+B を見せる', () => {
    const b = KEYMAP.find((k) => k.id === 'sidebar.toggle')!;
    expect(bindingLabel(ja, b, true)).toBe('サイドバーの開閉');
    expect(bindingLabel(ja, b, false)).toBe('サイドバーの開閉');
    expect(bindingLabel(en, b, false)).toBe('Toggle sidebar');
    expect(anywhereKeys(b, true)).toBe('⌘B');
    expect(anywhereKeys(b, false)).toBe('Ctrl+Shift+B');
    // ほかの行は表の打鍵のまま。
    const k = KEYMAP.find((x) => x.id === 'palette.open')!;
    expect(anywhereKeys(k, false)).toBe(displayKeys(k, false));
  });
});

/** Ctrl+Shift の打鍵。key は ⇧ で変わった後の文字、code は物理のキーである（US 配列）。 */
const cs = (key: string, code: string): KeyEventLike => ({ key, code, ctrlKey: true, shiftKey: true });
const WIN_TERM = { mac: false, terminal: true };
const WIN = { mac: false, terminal: false };
const MAC_TERM = { mac: true, terminal: true };

describe('macOS の外のターミナルの中（Ctrl+Shift）', () => {
  it('Ctrl+Shift+<キー> は、ターミナルの外の Ctrl+<キー> と同じ操作に当たる', () => {
    expect(matchKey(cs('K', 'KeyK'), WIN_TERM)).toBe('palette.open');
    expect(matchKey(cs('N', 'KeyN'), WIN_TERM)).toBe('session.new');
    expect(matchKey(cs('I', 'KeyI'), WIN_TERM)).toBe('session.nextWaiting');
    expect(matchKey(cs('<', 'Comma'), WIN_TERM)).toBe('settings.open');
    expect(matchKey(cs('{', 'BracketLeft'), WIN_TERM)).toBe('nav.back');
    expect(matchKey(cs('}', 'BracketRight'), WIN_TERM)).toBe('nav.forward');
    expect(matchKey(cs('B', 'KeyB'), WIN_TERM)).toBe('sidebar.toggle');
    expect(matchKey(cs('?', 'Slash'), WIN_TERM)).toBe('shortcuts.open');
    expect(matchKey(cs('!', 'Digit1'), WIN_TERM)).toBe('tab.select');
    expect(matchKey(cs('(', 'Digit9'), WIN_TERM)).toBe('tab.select');
    expect(matchKey(cs('W', 'KeyW'), WIN_TERM)).toBe('tab.close');
    expect(matchKey(cs('|', 'Backslash'), WIN_TERM)).toBe('split.toggle');
    // J だけは例外で、⌘⇧J にそろえて統括に当てる（右パネルは Ctrl+Alt+J）。
    expect(matchKey(cs('J', 'KeyJ'), WIN_TERM)).toBe('orchestrator.toggle');
  });

  it('ターミナルで使う Ctrl+Shift の打鍵と、Ctrl だけの打鍵はターミナルへ渡す', () => {
    // コピーと貼り付け。
    expect(matchKey(cs('C', 'KeyC'), WIN_TERM)).toBeNull();
    expect(matchKey(cs('V', 'KeyV'), WIN_TERM)).toBeNull();
    // 単語の選択と、Claude Code の取り消し（Ctrl+_ は US 配列の Ctrl+Shift+-）。
    expect(matchKey(cs('ArrowLeft', 'ArrowLeft'), WIN_TERM)).toBeNull();
    expect(matchKey(cs('ArrowRight', 'ArrowRight'), WIN_TERM)).toBeNull();
    expect(matchKey(cs('_', 'Minus'), WIN_TERM)).toBeNull();
    // 文字の大きさは、ターミナルの外へフォーカスを移してから。
    expect(matchKey(cs('+', 'Equal'), WIN_TERM)).toBeNull();
    expect(matchKey(cs(')', 'Digit0'), WIN_TERM)).toBeNull();
    // 本文の検索は、ターミナルが出ているときは受けない。
    expect(matchKey(cs('F', 'KeyF'), WIN_TERM)).toBeNull();
    // 他の文字も渡す。
    expect(matchKey(cs('A', 'KeyA'), WIN_TERM)).toBeNull();
    // Ctrl だけ、Esc、Ctrl+Alt+数字はターミナルのもの。
    expect(matchKey({ key: 'k', code: 'KeyK', ctrlKey: true }, WIN_TERM)).toBeNull();
    expect(matchKey({ key: 'w', code: 'KeyW', ctrlKey: true }, WIN_TERM)).toBeNull();
    expect(matchKey({ key: 'Escape', code: 'Escape' }, WIN_TERM)).toBeNull();
    expect(matchKey({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true }, WIN_TERM)).toBeNull();
  });

  it('クイックセッションは、macOS の外では Ctrl+Alt+N にする。ターミナルの中でも外でも当たる', () => {
    const ctrlAltN = { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true };
    expect(matchKey(ctrlAltN, WIN_TERM)).toBe('session.newScratch');
    expect(matchKey(ctrlAltN, WIN)).toBe('session.newScratch');
    // macOS の外の Ctrl+Shift+N は、ターミナルの外でも新しいセッション（Ctrl+N と同じ）である。
    expect(matchKey(cs('N', 'KeyN'), WIN)).toBe('session.new');
    // macOS は ⌘⇧N のまま。
    expect(matchKey({ key: 'N', code: 'KeyN', metaKey: true, shiftKey: true }, { mac: true, terminal: false })).toBe('session.newScratch');
    expect(matchKey({ key: 'N', code: 'KeyN', metaKey: true, shiftKey: true }, MAC_TERM)).toBe('session.newScratch');
  });

  it('ターミナルの外では、Ctrl+<キー> がいまのまま当たる。US 配列の Ctrl++（Ctrl+Shift+=）は文字の拡大のまま', () => {
    expect(matchKey({ key: 'k', code: 'KeyK', ctrlKey: true }, WIN)).toBe('palette.open');
    expect(matchKey({ key: 'w', code: 'KeyW', ctrlKey: true }, WIN)).toBe('tab.close');
    expect(matchKey(cs('+', 'Equal'), WIN)).toBe('terminal.fontBigger');
    expect(matchKey({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true }, WIN)).toBe('tab.select');
  });

  it('macOS のターミナルの中は、いまのまま ⌘ の付いた打鍵だけを受ける', () => {
    expect(matchKey({ key: 'k', code: 'KeyK', metaKey: true }, MAC_TERM)).toBe('palette.open');
    expect(matchKey({ key: 'k', code: 'KeyK', ctrlKey: true }, MAC_TERM)).toBeNull();
    expect(matchKey(cs('K', 'KeyK'), MAC_TERM)).toBeNull();
  });

  it('code の無い打鍵（試験や古い名乗り）は、key で読む', () => {
    expect(matchKey({ key: 'K', ctrlKey: true, shiftKey: true }, WIN_TERM)).toBe('palette.open');
  });
});

describe('ターミナルの中の打鍵の表示', () => {
  const b = (id: string) => KEYMAP.find((k) => k.id === id)!;
  it('macOS の外では、キーの表のほかに、ターミナルの中の打鍵を Ctrl+Shift で見せる', () => {
    expect(terminalKeysLabel(b('palette.open'), false)).toBe('Ctrl+Shift+K');
    // 欄の幅に収まるよう、数字の範囲は 1 度だけ修飾を書く。
    expect(terminalKeysLabel(b('tab.select'), false)).toBe('Ctrl+Shift+1–9');
    expect(terminalKeysLabel(b('nav.back'), false)).toBe('Ctrl+Shift+[');
    expect(terminalKeysLabel(b('shortcuts.open'), false)).toBe('Ctrl+Shift+/');
    expect(terminalKeysLabel(b('session.newScratch'), false)).toBe('Ctrl+Alt+N');
    // ターミナルへ渡すものは、何も出さない。
    expect(terminalKeysLabel(b('terminal.fontSmaller'), false)).toBeNull();
    expect(terminalKeysLabel(b('transcript.find'), false)).toBeNull();
    expect(terminalKeysLabel(b('overlay.close'), false)).toBeNull();
    // macOS はターミナルの中でも同じ ⌘ なので、別の欄は要らない。
    expect(terminalKeysLabel(b('palette.open'), true)).toBeNull();
  });

  it('クイックセッションの表のキーは、macOS の外では Ctrl+Alt+N', () => {
    expect(displayKeys(b('session.newScratch'), true)).toBe('⌘⇧N');
    expect(displayKeys(b('session.newScratch'), false)).toBe('Ctrl+Alt+N');
    expect(displayKeys(b('palette.open'), false)).toBe('Ctrl+K / /');
  });

  it('表に出すターミナルの中の打鍵は、どれも実際に当たる', () => {
    const code = (k: string) => (/^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : /^\d$/.test(k) ? `Digit${k}` : ({ '[': 'BracketLeft', ']': 'BracketRight', '/': 'Slash', ',': 'Comma', '\\': 'Backslash' } as Record<string, string>)[k]!);
    for (const k of KEYMAP) {
      const label = terminalKeysLabel(k, false);
      if (label === null) continue;
      const [first, last] = label.split('–');
      const prefix = /^Ctrl\+(Shift|Alt)\+/.exec(first!)![0];
      for (const one of last === undefined ? [first!] : [first!, last.startsWith('Ctrl+') ? last : prefix + last]) {
        const alt = one.startsWith('Ctrl+Alt+');
        const key = one.replace(/^Ctrl\+(Shift|Alt)\+/, '');
        const e: KeyEventLike = alt ? { key: key.toLowerCase(), code: code(key), ctrlKey: true, altKey: true } : { key, code: code(key), ctrlKey: true, shiftKey: true };
        expect([k.id, one, matchKey(e, WIN_TERM)]).toEqual([k.id, one, k.id]);
      }
    }
  });

  it('読み上げの打鍵（aria-keyshortcuts）は、macOS は Meta、ほかは Control とターミナルの中の Control+Shift', () => {
    expect(ariaKeyShortcuts('palette.open', true)).toBe('Meta+K');
    expect(ariaKeyShortcuts('palette.open', false)).toBe('Control+K Control+Shift+K');
    expect(ariaKeyShortcuts('split.toggle', false)).toBe('Control+\\ Control+Shift+\\');
    expect(ariaKeyShortcuts('transcript.toggle', true)).toBe('Meta+J');
    // 会話の画面の Ctrl+B はターミナルへ送るので、macOS の外のサイドバーの開閉は、どこでも効く Control+Shift+B だけにする（吹き出しと同じ、#616）。
    expect(ariaKeyShortcuts('sidebar.toggle', false)).toBe('Control+Shift+B');
    expect(ariaKeyShortcuts('sidebar.toggle', true)).toBe('Meta+B');
  });
});

describe('宛先のコピーの打鍵', () => {
  it('macOS は ⌘⇧C で、ターミナルの中でも受ける。⌘C はコピーのまま', () => {
    expect(matchKey({ key: 'C', code: 'KeyC', metaKey: true, shiftKey: true }, { mac: true })).toBe('session.copyAddress');
    expect(matchKey({ key: 'C', code: 'KeyC', metaKey: true, shiftKey: true }, { mac: true, terminal: true })).toBe('session.copyAddress');
    expect(matchKey({ key: 'c', code: 'KeyC', metaKey: true }, { mac: true })).toBeNull();
  });
  it('Windows と Linux は Ctrl+Alt+C で、Ctrl+Shift+C（ターミナルのコピー）は取らない', () => {
    expect(matchKey({ key: 'c', code: 'KeyC', ctrlKey: true, altKey: true }, { mac: false })).toBe('session.copyAddress');
    expect(matchKey({ key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }, { mac: false })).toBeNull();
    expect(matchKey({ key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }, { mac: false, terminal: true })).toBeNull();
    expect(labelOf('session.copyAddress')).toBe('セッションの宛先をコピー');
  });
});

describe('セッション ID のコピーの打鍵', () => {
  it('macOS は ⌘⌥C で、⌥ で文字が変わっても（ç）物理キーで受ける。ターミナルの中でも受ける', () => {
    expect(matchKey({ key: 'ç', code: 'KeyC', metaKey: true, altKey: true }, { mac: true })).toBe('session.copyId');
    expect(matchKey({ key: 'c', code: 'KeyC', metaKey: true, altKey: true }, { mac: true, terminal: true })).toBe('session.copyId');
    // ⌘⇧C は宛先のまま。
    expect(matchKey({ key: 'C', code: 'KeyC', metaKey: true, shiftKey: true }, { mac: true })).toBe('session.copyAddress');
  });
  it('Windows と Linux は Ctrl+Alt+Shift+C で、Ctrl+Alt+C は宛先のまま', () => {
    expect(matchKey({ key: 'C', code: 'KeyC', ctrlKey: true, altKey: true, shiftKey: true }, { mac: false })).toBe('session.copyId');
    expect(matchKey({ key: 'c', code: 'KeyC', ctrlKey: true, altKey: true }, { mac: false })).toBe('session.copyAddress');
    expect(labelOf('session.copyId')).toBe('セッション ID をコピー');
  });
});

describe('画面の分割のキー', () => {
  const MAC = { mac: true, terminal: false };
  const MAC_TERM = { mac: true, terminal: true };
  const OTHER = { mac: false, terminal: false };
  const OTHER_TERM = { mac: false, terminal: true };
  it('macOS は ⌘D、⌘⇧D、⌘⇧W、⌘⇧↵、⌘⌥矢印。ターミナルの中でも受ける', () => {
    for (const ctx of [MAC, MAC_TERM]) {
      expect(matchKey({ key: 'd', code: 'KeyD', metaKey: true }, ctx)).toBe('pane.splitRight');
      expect(matchKey({ key: 'D', code: 'KeyD', metaKey: true, shiftKey: true }, ctx)).toBe('pane.splitDown');
      expect(matchKey({ key: 'W', code: 'KeyW', metaKey: true, shiftKey: true }, ctx)).toBe('pane.remove');
      expect(matchKey({ key: 'Enter', code: 'Enter', metaKey: true, shiftKey: true }, ctx)).toBe('pane.zoom');
      for (const k of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) expect(matchKey({ key: k, code: k, metaKey: true, altKey: true }, ctx)).toBe('pane.focusDir');
    }
  });
  it('⌘W（シェルタブ）、⌘←と⌘→（戻る・進む）、⌘\\ は今のまま', () => {
    expect(matchKey({ key: 'w', code: 'KeyW', metaKey: true }, MAC)).toBe('tab.close');
    expect(matchKey({ key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true }, MAC)).toBe('nav.back');
    expect(matchKey({ key: 'ArrowRight', code: 'ArrowRight', metaKey: true }, MAC)).toBe('nav.forward');
    expect(matchKey({ key: '\\', code: 'Backslash', metaKey: true }, MAC)).toBe('split.toggle');
    expect(matchKey({ key: 'Enter', code: 'Enter', metaKey: true }, MAC)).toBeNull();
  });
  it('macOS の外は Ctrl+Alt+D、Ctrl+Alt+Shift+D、Ctrl+Alt+W、Ctrl+Alt+Enter、Ctrl+Alt+Shift+矢印。ターミナルの中でも受ける', () => {
    for (const ctx of [OTHER, OTHER_TERM]) {
      expect(matchKey({ key: 'd', ctrlKey: true, altKey: true }, ctx)).toBe('pane.splitRight');
      expect(matchKey({ key: 'D', ctrlKey: true, altKey: true, shiftKey: true }, ctx)).toBe('pane.splitDown');
      expect(matchKey({ key: 'w', ctrlKey: true, altKey: true }, ctx)).toBe('pane.remove');
      expect(matchKey({ key: 'Enter', ctrlKey: true, altKey: true }, ctx)).toBe('pane.zoom');
      for (const k of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) expect(matchKey({ key: k, ctrlKey: true, altKey: true, shiftKey: true }, ctx)).toBe('pane.focusDir');
    }
  });
  it('macOS の外で、Ctrl+D（EOF）、Ctrl+Shift+W（シェルタブを閉じる）、Ctrl+Alt+矢印（OS の画面操作）は分割に使わない', () => {
    expect(matchKey({ key: 'd', ctrlKey: true }, OTHER)).toBeNull();
    expect(matchKey({ key: 'd', ctrlKey: true }, OTHER_TERM)).toBeNull();
    expect(matchKey({ key: 'W', code: 'KeyW', ctrlKey: true, shiftKey: true }, OTHER_TERM)).toBe('tab.close');
    expect(matchKey({ key: 'ArrowLeft', ctrlKey: true, altKey: true }, OTHER)).toBeNull();
  });
  it('表の打鍵の書き方は OS ごとに分かれる', () => {
    const row = (id: string) => KEYMAP.find((b) => b.id === id)!;
    expect(displayKeys(row('pane.splitRight'), true)).toBe('⌘D');
    expect(displayKeys(row('pane.splitRight'), false)).toBe('Ctrl+Alt+D');
    expect(displayKeys(row('pane.splitDown'), false)).toBe('Ctrl+Alt+Shift+D');
    expect(displayKeys(row('pane.remove'), false)).toBe('Ctrl+Alt+W');
    expect(displayKeys(row('pane.zoom'), true)).toBe('⌘⇧↵');
    expect(displayKeys(row('pane.zoom'), false)).toBe('Ctrl+Alt+Enter');
    expect(displayKeys(row('pane.focusDir'), false)).toBe('Ctrl+Alt+Shift+←↑→↓');
    expect(displayKeys(row('pane.openRight'), true)).toBe('⌥Click');
    expect(displayKeys(row('pane.openRight'), false)).toBe('Alt+Click');
  });
});
