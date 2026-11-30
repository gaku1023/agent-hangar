import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import { presentAccounts } from '../presenters/accounts.ts';
import { initialStore } from '../store/store.ts';
import { syncFixture } from '../test/syncProps.ts';
import { accountsFixture } from '../test/accounts.ts';
import { applyFold, chooseFoldLevel, FOLD_LEVELS } from './headerFold.ts';
import { Shell } from './Shell.tsx';

/** 段ごとの要る幅を表で与える。何段目を測ったかも記録する。 */
const table = (needs: number[]) => {
  const asked: number[] = [];
  return { asked, need: (level: number) => { asked.push(level); return needs[level]!; } };
};
const NEEDS = [1000, 950, 900, 850, 800, 760, 720, 680, 640, 400];

describe('chooseFoldLevel（どこまで折りたたむか）', () => {
  it('折りたたまずに収まるなら折りたたまない', () => {
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 1200, current: 0, slack: 24 })).toBe(0);
  });
  it('収まるまで、優先度の低い段から順に折りたたむ', () => {
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 870, current: 0, slack: 24 })).toBe(3);
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 850, current: 0, slack: 24 })).toBe(3);
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 849, current: 0, slack: 24 })).toBe(4);
  });
  it('どの段でも収まらなければ、いちばん奥まで折りたたむ', () => {
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 100, current: 0, slack: 24 })).toBe(9);
  });
  it('中身が伸びて今の段で収まらなくなったら、ウィンドウの幅が同じでも次の段へ進む', () => {
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 830, current: 3, slack: 24 })).toBe(4);
  });
  // 戻すのは、戻した段がゆとりを持って収まるときだけにする。ちょうどの幅で行き来すると、見た目がぴくぴくする。
  it('広がっても、ゆとりの分が空くまでは戻さない', () => {
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 860, current: 4, slack: 24 })).toBe(4);
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 874, current: 4, slack: 24 })).toBe(3);
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 2000, current: 4, slack: 24 })).toBe(0);
  });
  it('ゆとりの分だけ空けば、一度に何段でも戻す', () => {
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 930, current: 6, slack: 24 })).toBe(2);
  });
  // 測るたびにレイアウトを再構成するので、要らない段は測らない。
  it('答えを決めるのに要る段だけを測る', () => {
    const t = table(NEEDS);
    chooseFoldLevel({ ...t, levels: 9, available: 1200, current: 0, slack: 24 });
    expect(t.asked).toEqual([0]);
    const u = table(NEEDS);
    chooseFoldLevel({ ...u, levels: 9, available: 870, current: 1, slack: 24 });
    expect(Math.max(...u.asked)).toBe(3);
  });
  // 隠れている間や、配置を測れない環境（jsdom）では、幅が 0 と出る。そのときは今の段を保つ。
  it('使える幅を測れないときは、今の段を保つ', () => {
    expect(chooseFoldLevel({ ...table(NEEDS), levels: 9, available: 0, current: 2, slack: 24 })).toBe(2);
  });
});

const usage = { fiveHour: 48, sevenDay: 12, fiveHourResets: null, sevenDayResets: null, updatedLabel: '3 分前' };
const sync = syncFixture({ pending: '未送信の変更 6', sweepPending: '未送信のトランスクリプト 44', skipped: '送信に失敗したトランスクリプト 2' });
const props = { away: { on: false, ring: null }, live: { count: 0, ids: [], rows: [], groups: [], pins: [] }, history: { back: false, forward: false }, sidebarCollapsed: false, sidebarWidth: 208, wide: false, nav: [], foot: [], conn: { visible: false, staleLabel: '', retryLabel: '', hard: false, desktop: false }, index: { phase: 'idle' as const, done: 0, total: 0 }, indexLabel: '索引 10 / 200 件', usage, sync, notices: { rows: [], unread: 0, keys: [], label: '通知' }, account: null, newSession: {} };
/** アカウントが 2 件あるときのヘッダ。計器は shown（会社）の値で作る。 */
const accountList = presentAccounts({ ...initialStore(), accounts: accountsFixture }, 0);
const withAccount = { ...props, account: { shown: accountList[0]!, list: accountList, sessionId: null, working: false } };
const renderShell = (account = false) => render(<ActionRoot onAction={() => {}}><Shell {...(account ? withAccount : props)} overlays={null}><div /></Shell></ActionRoot>);

/**
 * 部品と、それが折りたたまれる最初の段。
 * 段 n では、ここで n 以下の段に書いた部品がすべて折りたたまれ、それより奥の部品は折りたたまれない。
 */
const ORDER: [string, number][] = [
  ['.progress', 1],
  ['.sync-count', 2],
  ['.away-label', 3],
  ['.search-pill-label', 4],
  ['.search-kbd', 4],
  ['.search-pill-hint', 4],
  ['.sync-label-text', 5],
  ['.new-session .btn-label', 6],
  // 使用量の棒は、文字の部品を全部折りたたんでから折りたたむ（2026-11-30）。
  ['.gauge-bar', 7],
  ['.gauges', 8],
];
/** アカウントがあるときだけ現れる部品で、折りたたむもの。名前は折りたたまず末尾を縮めるので、無い。 */
const ACCOUNT_ORDER: [string, number][] = [];
/** どの段でも折りたたまない部品。 */
const KEPT = ['.search-pill', '.sync', '.sync-label', '.sync-dot', '.sync-skipped', '.gauge-key', '.gauge-num', '.new-session', '.away'];
/** アカウントがあるとき、どの段でも折りたたまない部品。エージェントの印と、アカウントの色の名前は、いちばん奥の段でも残る。 */
const ACCOUNT_KEPT = ['.account-switch', '.account-face-agent', '.account-name', '.account-caret'];

describe('applyFold（段ごとに付く折りたたんだ印）', () => {
  it('段の数は、折りたたむ部品の組の数である', () => {
    expect(FOLD_LEVELS).toBe(8);
  });
  // アカウントが 1 件以下のときは、ヘッダに account の部品が無く、段は何も折りたたまない。ほかの部品の順は変わらない。
  for (const account of [false, true]) {
    const order = account ? [...ORDER, ...ACCOUNT_ORDER] : ORDER;
    const kept = account ? [...KEPT, ...ACCOUNT_KEPT] : KEPT;
    for (let level = 0; level <= 8; level++) {
      it(`${account ? 'アカウントあり' : 'アカウントなし'}・段 ${level} では、その段までの部品にだけ印が付く`, () => {
        const { container } = renderShell(account);
        const row = container.querySelector<HTMLElement>('.header-row')!;
        applyFold(row, level);
        for (const [sel, at] of order) {
          const els = row.querySelectorAll(sel);
          expect(els.length, sel).toBeGreaterThan(0);
          for (const el of els) expect(el.hasAttribute('data-folded'), `${sel} @${level}`).toBe(at <= level);
        }
        for (const sel of kept) for (const el of row.querySelectorAll(sel)) expect(el.hasAttribute('data-folded'), `${sel} @${level}`).toBe(false);
        if (!account) expect(row.querySelector('[class*="account-"]')).toBeNull();
      });
    }
  }
  it('段を戻すと印を外す', () => {
    const { container } = renderShell(true);
    const row = container.querySelector<HTMLElement>('.header-row')!;
    applyFold(row, 8);
    applyFold(row, 0);
    expect(row.querySelectorAll('[data-folded]')).toHaveLength(0);
  });
});

describe('折りたたんでも読める', () => {
  // 件数を折りたたんでも、同期の文の title から読める。文そのものを折りたたんでも、点だけのリンクが残り、押せば設定へ行ける。
  it('同期のリンクは点を含み、title に状態と件数を持つ', () => {
    renderShell();
    const link = screen.getByRole('link', { name: '同期 1 分前' });
    expect(link).toHaveAttribute('title', '同期 1 分前、未送信の変更 6、未送信のトランスクリプト 44、送信に失敗したトランスクリプト 2（クリックして同期の設定を開く）');
    expect(link.querySelector('.sync-dot')).not.toBeNull();
  });
  it('件数が無いときは title に足さない', () => {
    render(<ActionRoot onAction={() => {}}><Shell {...props} sync={syncFixture()} overlays={null}><div /></Shell></ActionRoot>);
    expect(screen.getByRole('link', { name: '同期 1 分前' })).toHaveAttribute('title', '同期 1 分前（クリックして同期の設定を開く）');
  });
  it('最終更新は文字で出さず、ゲージの title から読める', () => {
    renderShell();
    expect(screen.getByRole('meter', { name: '5 時間の使用率' }).closest('.gauge')).toHaveAttribute('title', '5 時間の使用率 48%、最終更新 3 分前');
    expect(screen.getByRole('meter', { name: '週の使用率' }).closest('.gauge')).toHaveAttribute('title', '週の使用率 12%、最終更新 3 分前');
  });
});

describe('アカウントの名前は折りたたまない', () => {
  it('いちばん奥の段でも、名前はアカウントの色のまま残る', () => {
    const { container } = renderShell(true);
    const row = container.querySelector<HTMLElement>('.header-row')!;
    applyFold(row, FOLD_LEVELS);
    const face = screen.getByRole('button', { name: /^アカウントを切り替え（現在は 会社/ });
    expect(face.querySelector('.account-name')).not.toHaveAttribute('data-folded');
    expect(face.querySelector('.account-name')).toHaveStyle({ color: '#2a57b8' });
  });
  it('アカウントがあるとき、計器は全体が 1 つのボタンの中にある', () => {
    renderShell(true);
    const face = screen.getByRole('button', { name: /^アカウントを切り替え（現在は 会社/ });
    expect(face.querySelectorAll('.gauge')).toHaveLength(2);
    expect(face.querySelector('.gauge-updated')).toBeNull();
  });
  it('アカウントがあって値が無いときも、切り替えのボタンを出し、値が無いと言う', () => {
    const noValue = { ...withAccount, usage: { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, updatedLabel: null } };
    render(<ActionRoot onAction={() => {}}><Shell {...noValue} overlays={null}><div /></Shell></ActionRoot>);
    const face = screen.getByRole('button', { name: /^アカウントを切り替え（現在は 会社/ });
    expect(face).toHaveTextContent('未取得');
    expect(screen.queryByRole('link', { name: /使用率/ })).toBeNull();
  });
  it('アカウントが無くて値も無いときは、今までどおり設定へ行くリンクを出す', () => {
    const noValue = { ...props, usage: { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, updatedLabel: null } };
    render(<ActionRoot onAction={() => {}}><Shell {...noValue} overlays={null}><div /></Shell></ActionRoot>);
    expect(screen.getByRole('link', { name: '使用率 未取得' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /アカウントを切り替え/ })).toBeNull();
  });
});

describe('useHeaderFold（測って折りたたむ）', () => {
  let roCallbacks: (() => void)[] = [];
  afterEach(() => { vi.unstubAllGlobals(); roCallbacks = []; });

  /** 行の幅を available にし、右の塊の右端を「畳んだ段ごとに 60px ずつ縮む」ように見せる。 */
  const fakeLayout = (row: HTMLElement, width: () => number) => {
    Object.defineProperty(row, 'clientWidth', { configurable: true, get: width });
    row.getBoundingClientRect = () => ({ left: 0, right: width(), width: width(), top: 0, bottom: 0, height: 0, x: 0, y: 0, toJSON() {} });
    const end = row.lastElementChild as HTMLElement;
    end.getBoundingClientRect = () => {
      const folded = new Set([...row.querySelectorAll('[data-folded]')].map((el) => el.getAttribute('data-fold-at')));
      const right = 1000 - 60 * folded.size;
      return { left: 0, right, width: right, top: 0, bottom: 0, height: 0, x: 0, y: 0, toJSON() {} };
    };
  };

  it('はみ出す間は段を進め、広がったら戻す。測る印は残さない', () => {
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { roCallbacks.push(cb); } observe() {} disconnect() {} });
    let width = 0;
    const { container } = renderShell(true);
    const row = container.querySelector<HTMLElement>('.header-row')!;
    expect(row).toHaveAttribute('data-fold-level', '0');
    fakeLayout(row, () => width);
    width = 820;
    act(() => { for (const cb of roCallbacks) cb(); });
    // 折りたたんだ段の数だけ、行が 60px ずつ縮む。1000 − 60 × 段 ≤ 820 になる最初の段は 3 である（段 3 では索引、同期の件数、「任せる」の文字を折りたたむ）。
    expect(row).toHaveAttribute('data-fold-level', '3');
    expect(row.querySelector('.sync-count')).toHaveAttribute('data-folded');
    expect(row.querySelector('.away-label')).toHaveAttribute('data-folded');
    expect(row.querySelector('.gauge-bar')).not.toHaveAttribute('data-folded');
    expect(row.querySelector('.search-pill-label')).not.toHaveAttribute('data-folded');
    expect(row).not.toHaveAttribute('data-fold-measuring');
    width = 1100;
    act(() => { for (const cb of roCallbacks) cb(); });
    expect(row).toHaveAttribute('data-fold-level', '0');
    expect(row.querySelectorAll('[data-folded]')).toHaveLength(0);
  });
});
