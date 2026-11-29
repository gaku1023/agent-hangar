import { describe, expect, it } from 'vitest';
import type { RunDto, SettingsDto } from '@agent-hangar/shared';
import { initialStore, type Store } from '../store/store.ts';
import { initialUpdate, type UpdatePhase, type UpdateState } from '../store/update.ts';
import { parseNote } from '../lib/releaseNotes.ts';
import { presentUpdateCard, presentUpdateSection, presentWhatsNew } from './update.ts';

const NOW = new Date(2026, 9, 10, 9, 12).getTime();
const MIN = 60_000;
const up = (phase: UpdatePhase, over: Partial<UpdateState> = {}): UpdateState => ({ ...initialUpdate(), supported: true, current: '1.4.2', phase, ...over });
const storeOf = (update: UpdateState, over: Partial<Store> = {}): Store => ({ ...initialStore(), bootstrapped: true, update, ...over });
const run = (id: string, sessionId: string, endedAt: number | null = null) => ({ id, sessionId, endedAt }) as unknown as RunDto;
const en = { language: 'en' } as unknown as SettingsDto;

describe('presentUpdateCard：右下の通知カード', () => {
  it('新しいバージョンが無いとき、Rust 側が updater を持たないときは通知カードを出さない', () => {
    expect(presentUpdateCard(storeOf(up({ kind: 'latest' })))).toBeNull();
    expect(presentUpdateCard(storeOf({ ...up({ kind: 'available', version: '1.5.0' }), supported: false }))).toBeNull();
  });

  it('新しいバージョンがあれば、版といまの版を言い、取得とあとでを置く', () => {
    const c = presentUpdateCard(storeOf(up({ kind: 'available', version: '1.5.0' })))!;
    expect(c).toMatchObject({ kind: 'available', tone: 'info', head: '更新あり', title: 'Hangar 1.5.0 を利用できます', detail: '現在のバージョンは 1.4.2 です。', progress: null });
    expect(c.actions).toEqual([
      { label: 'ダウンロードしてインストール', action: { type: 'update.download' }, primary: true },
      { label: 'あとで', action: { type: 'update.dismiss' }, primary: false },
    ]);
  });

  it('取得中は同じ通知カードの中で進みを出し、操作は置かない', () => {
    const c = presentUpdateCard(storeOf(up({ kind: 'downloading', version: '1.5.0', done: 62, total: 100 })))!;
    expect(c).toMatchObject({ kind: 'downloading', head: 'ダウンロード中', title: 'Hangar 1.5.0', progress: { percent: 62, label: '62%' }, actions: [] });
    // 大きさが分からないときは、割合を出さずに取得中とだけ言う。
    expect(presentUpdateCard(storeOf(up({ kind: 'downloading', version: '1.5.0', done: 10, total: null }))))!.toMatchObject({ progress: { percent: null, label: 'ダウンロード中…' } });
  });

  it('準備ができたら、実行中のセッションが止まらないことを言い、再起動して更新とあとでだけを置く', () => {
    const store = storeOf(up({ kind: 'ready', version: '1.5.0' }), { runs: { r1: run('r1', 's1'), r2: run('r2', 's2'), r3: run('r3', 's3', 5) } });
    const c = presentUpdateCard(store)!;
    expect(c).toMatchObject({ kind: 'ready', tone: 'ok', head: 'インストール準備完了', title: '再起動して 1.5.0 に更新', detail: '実行中のセッション 2 件は停止しません。再起動のあと、続きから表示します。' });
    expect(c.actions).toEqual([
      { label: '再起動して更新', action: { type: 'update.install' }, primary: true },
      { label: 'あとで', action: { type: 'update.dismiss' }, primary: false },
    ]);
    // 実行中のセッションが無ければ、数を言わない。
    expect(presentUpdateCard(storeOf(up({ kind: 'ready', version: '1.5.0' })))!.detail).toBe('再起動すると、新しいバージョンで開きます。');
  });

  it('インストール中は操作を置かない', () => {
    expect(presentUpdateCard(storeOf(up({ kind: 'installing', version: '1.5.0' }))))!.toMatchObject({ kind: 'installing', head: 'インストール中', actions: [] });
  });

  it('失敗したら、いまの版が変わらないことと理由を言い、もう一度試すと閉じるを置く', () => {
    const c = presentUpdateCard(storeOf(up({ kind: 'failed', step: 'install', version: '1.5.0', reason: 'signature' })))!;
    expect(c).toMatchObject({ kind: 'failed', tone: 'err', head: '更新に失敗', title: 'インストールできませんでした', detail: '現在のバージョン 1.4.2 は変わりません。署名を確認できませんでした。' });
    expect(c.actions).toEqual([
      { label: 'もう一度試す', action: { type: 'update.download' }, primary: true },
      { label: '閉じる', action: { type: 'update.dismiss' }, primary: false },
    ]);
    expect(presentUpdateCard(storeOf(up({ kind: 'failed', step: 'download', version: '1.5.0', reason: 'network' }))))!.toMatchObject({ title: 'ダウンロードできませんでした' });
  });

  // Smart App Control などに止められたら、手で入れる道としてリリースページを先に置く（#617）。
  it('アプリの制御に止められたら、手で入れるよう言い、リリースページを開くを先に置く', () => {
    const c = presentUpdateCard(storeOf(up({ kind: 'failed', step: 'install', version: '1.5.0', reason: 'blocked' })))!;
    expect(c.detail).toBe('現在のバージョン 1.4.2 は変わりません。Smart App Control などにブロックされた可能性があります。手動で更新してください。');
    expect(c.actions).toEqual([
      { label: 'リリースページを開く', href: 'https://github.com/gaku1023/agent-hangar/releases/tag/v1.5.0', primary: true },
      { label: 'もう一度試す', action: { type: 'update.download' }, primary: false },
      { label: '閉じる', action: { type: 'update.dismiss' }, primary: false },
    ]);
    const e = presentUpdateCard(storeOf(up({ kind: 'failed', step: 'install', version: '1.5.0', reason: 'blocked' }), { settings: en }))!;
    expect(e.detail).toBe("You're still on 1.4.2. Smart App Control or a similar policy may have blocked the update. Run the installer manually.");
    expect(e.actions[0]).toMatchObject({ label: 'Open release page', href: 'https://github.com/gaku1023/agent-hangar/releases/tag/v1.5.0' });
  });

  it('閉じた版の通知カードは出さない', () => {
    expect(presentUpdateCard(storeOf(up({ kind: 'available', version: '1.5.0' }, { dismissed: '1.5.0' })))).toBeNull();
  });

  it('英語でも組める', () => {
    const c = presentUpdateCard(storeOf(up({ kind: 'available', version: '1.5.0' }), { settings: en }))!;
    expect(c).toMatchObject({ head: 'Update available', title: 'Hangar 1.5.0 is available' });
  });
});

describe('presentUpdateSection：設定の「Hangar について」の更新の段', () => {
  it('最新なら、版と最終確認の時刻、最新の通知カードを出す', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'latest' }, { checkedAt: NOW - 5 * MIN })), NOW);
    expect(p).toMatchObject({ supported: true, badge: { text: '最新', tone: 'ok' }, version: { title: 'バージョン 1.4.2', sub: '最終確認：5 分前', checkLabel: '更新を確認', checkDisabled: false }, pending: null });
    expect(p.notify).toEqual({ on: true, info: '自動ではインストールしません。' });
    expect(p.tocState).toBe('最新');
  });

  it('確認中はボタンを押せず、通知オフなら通知カードは通知オフにする', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'checking' }, { notify: false })), NOW);
    expect(p).toMatchObject({ badge: { text: '通知オフ', tone: 'off' }, version: { sub: '確認中…', checkLabel: '確認中…', checkDisabled: true } });
    // 切っているかはスイッチと見出しの通知カード（通知オフ）で読めるので、言い直しの文は持たない。
    expect(p.notify).toEqual({ on: false, info: '自動ではインストールしません。' });
  });

  it('まだ確認していなければ、そう言う', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'unknown' })), NOW);
    expect(p.version.sub).toBe('まだ確認していません');
    expect(p.badge).toBeNull();
    expect(p.tocState).toBe('バージョン 1.4.2');
  });

  it('確認に失敗したら、理由を版の行に出す', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'failed', step: 'check', version: null, reason: 'network' })), NOW);
    expect(p.version.sub).toBe('確認できませんでした。ネットワークまたは配布元に接続できませんでした。');
    expect(p.pending).toBeNull();
  });

  it('新しいバージョンがあれば、閉じていても節には出す', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'available', version: '1.5.0' }, { dismissed: '1.5.0', checkedAt: NOW })), NOW);
    expect(p.badge).toEqual({ text: '新しいバージョンあり', tone: 'info' });
    expect(p.pending).toMatchObject({ title: 'Hangar 1.5.0 を利用できます', actions: [{ label: 'ダウンロードしてインストール', action: { type: 'update.download' }, primary: true }] });
  });

  it('取得中は確認を押せず、進みを出す', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'downloading', version: '1.5.0', done: 1, total: 4 })), NOW);
    expect(p.version.checkDisabled).toBe(true);
    expect(p.pending).toMatchObject({ progress: { percent: 25 }, actions: [] });
  });

  it('準備ができたら再起動待ちの通知カードと、再起動して更新を出す', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'ready', version: '1.5.0' })), NOW);
    expect(p.badge).toEqual({ text: '再起動待ち', tone: 'warn' });
    expect(p.pending?.actions).toEqual([{ label: '再起動して更新', action: { type: 'update.install' }, primary: true }]);
  });

  it('アプリの制御に止められたら、節にもリリースページを開くを先に出す', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'failed', step: 'install', version: '1.5.0', reason: 'blocked' })), NOW);
    expect(p.pending?.actions).toEqual([
      { label: 'リリースページを開く', href: 'https://github.com/gaku1023/agent-hangar/releases/tag/v1.5.0', primary: true },
      { label: 'もう一度試す', action: { type: 'update.download' }, primary: false },
    ]);
  });

  it('取得の失敗は失敗の通知カードにし、もう一度試すを出す', () => {
    const p = presentUpdateSection(storeOf(up({ kind: 'failed', step: 'download', version: '1.5.0', reason: 'other' })), NOW);
    expect(p.badge).toEqual({ text: '失敗', tone: 'stop' });
    expect(p.pending?.actions).toEqual([{ label: 'もう一度試す', action: { type: 'update.download' }, primary: true }]);
  });

  it('Rust 側が updater を持たないとき（ブラウザ）は、デスクトップのアプリで確認すると言う', () => {
    const p = presentUpdateSection(storeOf(initialUpdate()), NOW);
    expect(p.supported).toBe(false);
    expect(p.unsupported).toBe('更新の確認はデスクトップアプリで行います。');
  });
});

describe('リリースノート', () => {
  const NOTE_150 = '## 更新の前に\n\nすべての PC を 1.5.0 に上げてください。\n\n## 足したこと\n\n### 一つ目\n\n### 二つ目\n\n### 三つ目\n\n### 四つ目\n';
  const bundled = [
    parseNote('1.4.2', '# Hangar 1.4.2\n\n## 直したこと\n\n- 直した。\n'),
    parseNote('1.4.1', '# Hangar 1.4.1\n\n## 上げる前に\n\nWorker を入れ替えてください。\n\n## 足したこと\n\n- 足した。\n'),
    parseNote('1.4.0', '# Hangar 1.4.0\n\n## 足したこと\n\n- 古い。\n'),
  ];
  const withNotes = (phase: UpdatePhase, over: Partial<UpdateState> = {}) => up(phase, { notes: bundled, seenNotes: '1.4.2', ...over });

  it('新しいバージョンの通知カードに、目録のノートの注意と要点を 3 つまで載せ、ノートを読むで設定の「Hangar について」の節へ移す', () => {
    const c = presentUpdateCard(storeOf(withNotes({ kind: 'available', version: '1.5.0' }, { foundNotes: { version: '1.5.0', text: NOTE_150 } })))!;
    expect(c.before).toBe('すべての PC を 1.5.0 に上げてください。');
    expect(c.points).toEqual(['一つ目', '二つ目', '三つ目']);
    expect(c.actions[0]).toEqual({ label: 'ノートを読む', action: { type: 'nav.go', to: { name: 'settings', at: 'about' } }, primary: false, link: true });
  });

  it('目録にノートが無ければ、注意も要点もノートを読むも出さない', () => {
    const c = presentUpdateCard(storeOf(withNotes({ kind: 'available', version: '1.5.0' })))!;
    expect(c).toMatchObject({ before: null, points: [] });
    expect(c.actions.map((a) => a.label)).toEqual(['ダウンロードしてインストール', 'あとで']);
  });

  it('更新したあとは、見た版より新しいバージョンの要点と注意を 1 枚にまとめる', () => {
    const c = presentWhatsNew(storeOf(withNotes({ kind: 'latest' }, { seenNotes: '1.4.0' })))!;
    expect(c).toMatchObject({ head: '更新しました', title: 'Hangar 1.4.2 になりました', before: 'Worker を入れ替えてください。', points: ['直した。', '足した。'], sub: '1.4.1 の分も含みます' });
    expect(c.actions).toEqual([
      { label: '閉じる', action: { type: 'update.notesClose' }, primary: false },
      { label: 'すべて読む', action: { type: 'update.notesRead' }, primary: true },
    ]);
  });

  it('いまの版を見ていれば、更新後の通知カードは出さない', () => {
    expect(presentWhatsNew(storeOf(withNotes({ kind: 'latest' })))).toBeNull();
  });

  it('設定の節に、見つけた版といまの版までのノートを新しい順に並べ、見つけた版といまの版を開いておく', () => {
    const p = presentUpdateSection(storeOf(withNotes({ kind: 'available', version: '1.5.0' }, { foundNotes: { version: '1.5.0', text: NOTE_150 } })), NOW);
    expect(p.notes.map((n) => [n.version, n.tag, n.open, n.before !== null])).toEqual([
      ['1.5.0', '新しいバージョン', true, true],
      ['1.4.2', '使用中', true, false],
      ['1.4.1', null, false, true],
      ['1.4.0', null, false, false],
    ]);
    expect(p.notes[1]!.body).toBe('## 直したこと\n\n- 直した。');
    expect(p.notes[1]).toMatchObject({ points: ['直した。'], count: '1 件' });
    expect(p.notes[2]).toMatchObject({ before: 'Worker を入れ替えてください。', points: ['足した。'] });
  });

  it('rc を使っていても、その rc が目指す版を使用中として、それまでのノートを並べる', () => {
    const p = presentUpdateSection(storeOf(withNotes({ kind: 'latest' }, { current: '1.4.2-rc.1' })), NOW);
    expect(p.notes.map((n) => [n.version, n.tag, n.open])).toEqual([
      ['1.4.2', '使用中', true],
      ['1.4.1', null, false],
      ['1.4.0', null, false],
    ]);
  });

  it('rc から正式版が見つかったら、その版は新しいバージョンとして 1 行だけ出す', () => {
    const p = presentUpdateSection(storeOf(withNotes({ kind: 'available', version: '1.4.2' }, { current: '1.4.2-rc.1', foundNotes: { version: '1.4.2', text: NOTE_150 } })), NOW);
    expect(p.notes.map((n) => [n.version, n.tag])).toEqual([
      ['1.4.2', '新しいバージョン'],
      ['1.4.1', null],
      ['1.4.0', null],
    ]);
  });

  it('更新後の通知カードで読みに来たら、その通知カードで見せた版を開いておく', () => {
    const p = presentUpdateSection(storeOf(withNotes({ kind: 'latest' }, { notesOpen: ['1.4.2', '1.4.1'] })), NOW);
    expect(p.notes.filter((n) => n.open).map((n) => n.version)).toEqual(['1.4.2', '1.4.1']);
  });
});
