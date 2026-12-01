import type { LocalPathOpenWith, OpenTargetsDto, Translate, UiAction } from '@agent-hangar/shared';
import { revealKey } from './localPaths.ts';
import { fadeOut, growIn } from '../views/primitives/motionKit.ts';

/**
 * パスの右クリックのメニュー（本文と端末の両方で使う。端末は React の外なので、DOM を直に組む）。
 * 行は、既定のアプリ、ブラウザ、区切り、Finder で表示。今の開き先に ✓ を付ける。
 * 今と違う先を押すとその先で 1 回開き、メニューの下に「次回から {ext} も」とその先の名前のボタンが伸びる。
 * 外を押す、Esc、5 秒で閉じる。同時に出るのは 1 つだけ。
 */
let current: (() => void) | null = null;

/** 次回からの行を出しておく長さ。 */
export const REMEMBER_MS = 5000;

export type OpenMenuInput = {
  x: number;
  y: number;
  ext: string;
  targets: Pick<OpenTargetsDto, 'current' | 'osDefault' | 'browser'>;
  labels: { osDefault: string; browser: string; reveal: string; remember: (ext: string) => string };
  open(withApp: LocalPathOpenWith): void;
  reveal(): void;
  remember(ext: string, to: LocalPathOpenWith): void;
  doc?: Document;
  rememberMs?: number;
  /** 閉じたとき（押した、外を押した、Esc、時間切れ、次のメニューに替わった）に 1 度呼ぶ。 */
  onClose?: () => void;
};

export function showOpenMenu(o: OpenMenuInput): () => void {
  current?.();
  const doc = o.doc ?? document;
  const menu = doc.createElement('div');
  menu.className = 'open-menu';
  menu.setAttribute('role', 'menu');
  menu.style.left = `${Math.round(o.x)}px`;
  menu.style.top = `${Math.round(o.y + 4)}px`;
  const mk = (tag: string, cls: string, text?: string) => { const e = doc.createElement(tag); e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const row = (check: boolean, name: string, onPress: () => void) => {
    const b = mk('button', 'open-menu-row') as HTMLButtonElement;
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    const icon = mk('span', 'open-menu-ic', [...name][0] ?? '');
    icon.setAttribute('aria-hidden', 'true');
    b.append(mk('span', 'open-menu-chk', check ? '✓' : ''), icon, mk('span', 'open-menu-name', name));
    b.addEventListener('click', onPress);
    return b;
  };
  const apps: { to: LocalPathOpenWith; name: string }[] = [
    { to: 'os', name: o.targets.osDefault?.name ?? o.labels.osDefault },
    { to: 'browser', name: o.targets.browser?.name ?? o.labels.browser },
  ];
  let remember: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const showRemember = (to: LocalPathOpenWith, name: string) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(close, o.rememberMs ?? REMEMBER_MS);
    const old = remember;
    remember = null;
    if (old) old.remove();
    const box = mk('div', 'open-menu-remember');
    const line = mk('div', 'open-menu-remember-row');
    const btn = mk('button', 'btn btn-sm', name) as HTMLButtonElement;
    btn.type = 'button';
    btn.addEventListener('click', () => { o.remember(o.ext, to); close(); });
    line.append(mk('span', 'open-menu-remember-label', o.labels.remember(o.ext)), btn);
    box.append(mk('div', 'open-menu-sep'), line);
    menu.append(box);
    remember = box;
    growIn(box);
  };
  for (const a of apps) {
    menu.append(row(o.targets.current === a.to, a.name, () => {
      o.open(a.to);
      if (a.to === o.targets.current) { close(); return; }
      showRemember(a.to, a.name);
    }));
  }
  menu.append(mk('div', 'open-menu-sep'));
  menu.append(row(false, o.labels.reveal, () => { o.reveal(); close(); }));
  const away = (e: Event) => { if (!menu.contains(e.target as Node)) close(); };
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    if (current === close) current = null;
    doc.removeEventListener('pointerdown', away, true);
    doc.removeEventListener('keydown', esc, true);
    void fadeOut(menu).then(() => menu.remove());
    o.onClose?.();
  }
  doc.body.append(menu);
  growIn(menu);
  doc.addEventListener('pointerdown', away, true);
  doc.addEventListener('keydown', esc, true);
  current = close;
  return close;
}

export type OpenMenuDeps = {
  api: { openTargets(sessionId: string, path: string): Promise<OpenTargetsDto> };
  emit: (action: UiAction) => void;
  t: Translate;
};

/**
 * 右クリックの口。そのファイルの今の開き先とアプリの名前をサーバに聞いて、メニューを出す。
 * 拡張子が無いパス（サーバが ext を返さない）と、聞くのに失敗したときは、何も出さない（onClose はすぐ呼ぶ）。
 * 開くのは localPath.open（withApp 付き）、覚えさせるのは settings.update の openWith（os は null で外す）。
 */
export function createOpenMenu(deps: OpenMenuDeps): (o: { x: number; y: number; sessionId: string; path: string; onClose?: () => void }) => Promise<void> {
  return async ({ x, y, sessionId, path, onClose }) => {
    let targets: OpenTargetsDto;
    try { targets = await deps.api.openTargets(sessionId, path); } catch { onClose?.(); return; }
    if (targets.ext === null) { onClose?.(); return; }
    const t = deps.t;
    showOpenMenu({
      x, y, ext: targets.ext, targets,
      labels: { osDefault: t('transcript.localPath.osDefault'), browser: t('transcript.localPath.browser'), reveal: t(revealKey()), remember: (ext) => t('transcript.localPath.remember', { ext }) },
      open: (withApp) => deps.emit({ type: 'localPath.open', sessionId, path, mode: 'open', withApp }),
      reveal: () => deps.emit({ type: 'localPath.open', sessionId, path, mode: 'reveal' }),
      remember: (ext, to) => deps.emit({ type: 'settings.update', patch: { openWith: { [ext]: to === 'os' ? null : to } } as never }),
      ...(onClose ? { onClose } : {}),
    });
  };
}
