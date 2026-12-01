// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Translate, UiAction } from '@agent-hangar/shared';
import { createOpenMenu, showOpenMenu } from './openMenu.ts';

afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers(); });

const labels = { osDefault: 'デフォルトのアプリ', browser: 'ブラウザ', reveal: 'Finder で表示', remember: (ext: string) => `次回から ${ext} も` };
const targets = (current: 'os' | 'browser', over: { osDefault?: { name: string } | null; browser?: { name: string } | null } = {}) => ({ current, osDefault: over.osDefault === undefined ? { name: 'プレビュー' } : over.osDefault, browser: over.browser === undefined ? { name: 'Google Chrome' } : over.browser });
const menu = () => document.querySelector<HTMLElement>('.open-menu');
const rows = () => [...document.querySelectorAll<HTMLElement>('.open-menu-row')];
const show = (o: Partial<Parameters<typeof showOpenMenu>[0]> = {}) => {
  const open = vi.fn(); const reveal = vi.fn(); const remember = vi.fn();
  showOpenMenu({ x: 40, y: 100, ext: '.pdf', targets: targets('os'), labels, open, reveal, remember, ...o });
  return { open, reveal, remember };
};

describe('showOpenMenu', () => {
  it('そのパスの位置に、デフォルトのアプリ、ブラウザ、Finder で表示の順に並べ、今の開き先に ✓ を付ける', () => {
    show();
    expect(menu()!.style.left).toBe('40px');
    expect(rows().map((r) => r.querySelector('.open-menu-name')!.textContent)).toEqual(['プレビュー', 'Google Chrome', 'Finder で表示']);
    expect(rows().map((r) => r.querySelector('.open-menu-chk')!.textContent)).toEqual(['✓', '', '']);
  });
  it('アプリの名前が分からないときは、デフォルトのアプリとブラウザの語で出す。今の開き先がブラウザなら ✓ は下の行', () => {
    show({ targets: targets('browser', { osDefault: null, browser: null }) });
    expect(rows().map((r) => r.querySelector('.open-menu-name')!.textContent)).toEqual(['デフォルトのアプリ', 'ブラウザ', 'Finder で表示']);
    expect(rows().map((r) => r.querySelector('.open-menu-chk')!.textContent)).toEqual(['', '✓', '']);
  });
  it('今の開き先を押すと、その先で 1 回開いて閉じる。次回からの行は出ない', async () => {
    const h = show();
    rows()[0]!.click();
    expect(h.open).toHaveBeenCalledWith('os');
    expect(document.querySelector('.open-menu-remember')).toBeNull();
    await vi.waitFor(() => expect(menu()).toBeNull());
  });
  it('今と違う先を押すと、その先で開き、メニューは閉じずに「次回から {ext} も」とその先の名前のボタンが伸びる。ボタンで覚えさせて閉じる', async () => {
    const h = show();
    rows()[1]!.click();
    expect(h.open).toHaveBeenCalledWith('browser');
    expect(menu()).not.toBeNull();
    const rem = document.querySelector<HTMLElement>('.open-menu-remember')!;
    expect(rem.textContent).toBe('次回から .pdf もGoogle Chrome');
    rem.querySelector('button')!.click();
    expect(h.remember).toHaveBeenCalledWith('.pdf', 'browser');
    await vi.waitFor(() => expect(menu()).toBeNull());
  });
  it('ブラウザから既定のアプリへ変えたときも同じ。覚えさせるのは os', () => {
    const h = show({ targets: targets('browser') });
    rows()[0]!.click();
    expect(h.open).toHaveBeenCalledWith('os');
    document.querySelector<HTMLElement>('.open-menu-remember button')!.click();
    expect(h.remember).toHaveBeenCalledWith('.pdf', 'os');
  });
  it('次回からの行が出たあとも、今の開き先の行を押せば、その先で開いて閉じる', async () => {
    const h = show();
    rows()[1]!.click();
    rows()[0]!.click();
    expect(h.open).toHaveBeenLastCalledWith('os');
    await vi.waitFor(() => expect(menu()).toBeNull());
  });
  it('次回からの行は 5 秒で、メニューごと閉じる', async () => {
    vi.useFakeTimers();
    show();
    rows()[1]!.click();
    vi.advanceTimersByTime(4900);
    expect(menu()).not.toBeNull();
    vi.advanceTimersByTime(200);
    vi.useRealTimers();
    await vi.waitFor(() => expect(menu()).toBeNull());
  });
  it('Finder で表示を押すと reveal で閉じる。Esc と外側の押下でも閉じ、新しく出すと前のは閉じる', async () => {
    const h = show();
    rows()[2]!.click();
    expect(h.reveal).toHaveBeenCalled();
    await vi.waitFor(() => expect(menu()).toBeNull());
    show();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await vi.waitFor(() => expect(menu()).toBeNull());
    show();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await vi.waitFor(() => expect(menu()).toBeNull());
    show(); show();
    await vi.waitFor(() => expect(document.querySelectorAll('.open-menu')).toHaveLength(1));
  });
});

describe('createOpenMenu', () => {
  const t = ((k: string, p?: Record<string, unknown>) => (k === 'transcript.localPath.remember' ? `次回から ${p?.ext} も` : k)) as unknown as Translate;
  const api = (over: { ext?: string | null } = {}) => ({ openTargets: vi.fn(async () => ({ ext: over.ext === undefined ? '.pdf' : over.ext, current: 'os' as const, osDefault: { name: 'プレビュー' }, browser: { name: 'Google Chrome' } })) });
  it('開き先を聞いてメニューを出し、押した先を localPath.open の withApp に、覚えさせるのを settings.update の openWith に渡す', async () => {
    const emit = vi.fn<(a: UiAction) => void>();
    const a = api();
    const go = createOpenMenu({ api: a, emit, t });
    await go({ x: 1, y: 2, sessionId: 's1', path: '/d/a.pdf' });
    expect(a.openTargets).toHaveBeenCalledWith('s1', '/d/a.pdf');
    rows()[1]!.click();
    expect(emit).toHaveBeenCalledWith({ type: 'localPath.open', sessionId: 's1', path: '/d/a.pdf', mode: 'open', withApp: 'browser' });
    document.querySelector<HTMLElement>('.open-menu-remember button')!.click();
    expect(emit).toHaveBeenLastCalledWith({ type: 'settings.update', patch: { openWith: { '.pdf': 'browser' } } });
  });
  it('既定のアプリを覚えさせるのは null（外す）。Finder で表示は mode reveal', async () => {
    const emit = vi.fn<(a: UiAction) => void>();
    const a = { openTargets: vi.fn(async () => ({ ext: '.pdf', current: 'browser' as const, osDefault: null, browser: null })) };
    await createOpenMenu({ api: a, emit, t })({ x: 1, y: 2, sessionId: 's1', path: '/d/a.pdf' });
    rows()[0]!.click();
    document.querySelector<HTMLElement>('.open-menu-remember button')!.click();
    expect(emit).toHaveBeenLastCalledWith({ type: 'settings.update', patch: { openWith: { '.pdf': null } } });
    await vi.waitFor(() => expect(menu()).toBeNull());
    await createOpenMenu({ api: a, emit, t })({ x: 1, y: 2, sessionId: 's1', path: '/d/a.pdf' });
    rows()[2]!.click();
    expect(emit).toHaveBeenLastCalledWith({ type: 'localPath.open', sessionId: 's1', path: '/d/a.pdf', mode: 'reveal' });
  });
  it('拡張子が無い（サーバが ext を返さない）か、聞くのに失敗したら、何も出さない', async () => {
    const emit = vi.fn();
    await createOpenMenu({ api: api({ ext: null }), emit, t })({ x: 1, y: 2, sessionId: 's1', path: '/d/a.pdf' });
    expect(menu()).toBeNull();
    await createOpenMenu({ api: { openTargets: vi.fn(async () => { throw new Error('x'); }) }, emit, t })({ x: 1, y: 2, sessionId: 's1', path: '/d/a.pdf' });
    expect(menu()).toBeNull();
  });
  it('閉じたら onClose を 1 度呼ぶ。メニューを出さなかったときも呼ぶ（右クリックしたパスの印を外すため）', async () => {
    const onClose = vi.fn();
    await createOpenMenu({ api: api(), emit: vi.fn(), t })({ x: 1, y: 2, sessionId: 's1', path: '/d/a.pdf', onClose });
    expect(onClose).not.toHaveBeenCalled();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    const none = vi.fn();
    await createOpenMenu({ api: api({ ext: null }), emit: vi.fn(), t })({ x: 1, y: 2, sessionId: 's1', path: '/d/a.pdf', onClose: none });
    expect(none).toHaveBeenCalledTimes(1);
    const fail = vi.fn();
    await createOpenMenu({ api: { openTargets: vi.fn(async () => { throw new Error('x'); }) }, emit: vi.fn(), t })({ x: 1, y: 2, sessionId: 's1', path: '/d/a.pdf', onClose: fail });
    expect(fail).toHaveBeenCalledTimes(1);
  });
});
