import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

// 動きは「役割」のトークンで持つ（手本は IBM Carbon の productive。短く、出だしが速い）。
// 長さは入りと出の組で持ち、出は入り以下にする。
const dir = new URL('./', import.meta.url);
const read = (f: string) => fs.readFileSync(new URL(f, dir), 'utf8');
const view = (p: string) => fs.readFileSync(new URL(`../views/${p}`, import.meta.url), 'utf8');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const tokens = read('tokens.css');
const ms = (name: string): number => {
  const m = new RegExp(`${name}:\\s*(\\d+)ms`).exec(tokens);
  expect(m, name).not.toBeNull();
  return Number(m![1]);
};

describe('役割の長さ', () => {
  const roles = ['fold', 'dialog', 'palette', 'notice', 'screen', 'pillar', 'menu'];
  it('入りと出の組が揃い、出は入り以下', () => {
    for (const r of roles) expect(ms(`--dur-${r}-out`), r).toBeLessThanOrEqual(ms(`--dur-${r}-in`));
  });
  // 2026-11-30 の試作 2 で利用者が選んだ値。
  it('画面の替わり 180、統括のパネル 200/180、遅れて入るもの 120、メニュー 130/90', () => {
    expect([ms('--dur-screen-in'), ms('--dur-screen-out'), ms('--dur-pillar-in'), ms('--dur-pillar-out'), ms('--dur-late'), ms('--dur-menu-in'), ms('--dur-menu-out')]).toEqual([180, 180, 200, 180, 120, 130, 90]);
  });
  it('決めた値を持つ', () => {
    expect([ms('--dur-press'), ms('--dur-fold-in'), ms('--dur-fold-out'), ms('--dur-dialog-in'), ms('--dur-dialog-out'), ms('--dur-palette-in'), ms('--dur-palette-out'), ms('--dur-notice-in'), ms('--dur-notice-out')])
      .toEqual([110, 180, 180, 180, 120, 150, 120, 220, 200]);
  });
  // サイドバーの開閉で、面（本文、ヘッダの右の行、バナー）が滑る長さ。2026-11-30 の試作で利用者が選んだ。
  it('面の滑りは 200ms で、動きを減らす設定では 0', () => {
    expect(ms('--dur-slide')).toBe(200);
    expect(tokens.slice(tokens.indexOf('prefers-reduced-motion'))).toContain('--dur-slide: 0ms');
  });
  it('曲線は入りも出も出だしが速い', () => {
    expect(tokens).toMatch(/--ease-enter:\s*cubic-bezier\(0\.2,\s*0\.8,\s*0\.2,\s*1\)/);
    expect(tokens).toMatch(/--ease-leave:\s*cubic-bezier\(0\.2,\s*0\.8,\s*0\.2,\s*1\)/);
  });
  it('動きを減らす設定では役割の長さも 0', () => {
    const rm = tokens.slice(tokens.indexOf('prefers-reduced-motion'));
    for (const t of ['--dur-screen-in', '--dur-screen-out', '--dur-pillar-in', '--dur-pillar-out', '--dur-late', '--dur-menu-in', '--dur-menu-out', '--dur-press', '--dur-fold-in', '--dur-fold-out', '--dur-dialog-in', '--dur-dialog-out', '--dur-palette-in', '--dur-palette-out', '--dur-notice-in', '--dur-notice-out']) expect(rm, t).toContain(`${t}: 0ms`);
  });
});

describe('入りのぼかしは使わない', () => {
  it('keyframes と JS の出入りに blur を書かない', () => {
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.css'))) {
      for (const m of strip(read(f)).matchAll(/@keyframes[^{]+\{([\s\S]*?\n?)\}\s*(?=@keyframes|\n|$)/g)) expect(m[0], `${f}`).not.toMatch(/blur/);
    }
    for (const f of ['motionKit.ts', 'flip.ts', 'splitMotion.ts', 'paneMotion.ts']) expect(strip(view(`primitives/${f}`)), f).not.toMatch(/blur/);
    expect(tokens).not.toContain('--blur-in');
  });
});

describe('変えた部品は役割のトークンを使う', () => {
  const base = strip(read('base.css'));
  const kit = strip(view('primitives/motionKit.ts'));
  it('開閉は fold、ダイアログは dialog、知らせは notice', () => {
    expect(kit).toMatch(/growIn[\s\S]*--dur-fold-in/);
    expect(kit).toMatch(/collapseOut[\s\S]*--dur-fold-out/);
    expect(kit).toMatch(/popOut[\s\S]*--dur-dialog-out/);
    expect(kit).toMatch(/slideAway[\s\S]*--dur-notice-away/);
    expect(base).toMatch(/\.dialog \{[^}]*animation: pop var\(--dur-dialog-in\) var\(--ease-enter\)/);
    expect(base).toMatch(/\.toast \{[^}]*animation: slide var\(--dur-notice-in\) var\(--ease-enter\)/);
  });
  it('折りたたむ動きは出だしが速く、不透明度を遅らせない', () => {
    const body = kit.slice(kit.indexOf('export function collapseOut'), kit.indexOf('export function popOut'));
    expect(body).not.toContain('--ease-in');
    expect(body).not.toContain('offset: 0.6');
  });
  it('通知カードの退出は右へ抜けるのと高さの折りたたみを同時に走らせる', () => {
    const toast = strip(view('ToastStack.tsx'));
    expect(toast).toMatch(/Promise\.all\(\[\s*slideAway/);
  });
  it('パレットは開く 150、閉じる 120', () => {
    expect(strip(view('CommandPalette.tsx'))).toContain('--dur-palette-in');
    expect(base).toMatch(/::view-transition-group\(palette-morph\)[^}]*var\(--dur-palette-out\)/);
  });
  it('ボタンはホバーで浮かず、色だけが変わる', () => {
    expect(base).not.toMatch(/\.btn:hover:not\(:disabled\) \{ transform: translateY/);
    expect(base).not.toMatch(/\.search-pill:hover \{[^}]*translateY/);
    expect(base).toMatch(/\.btn:active:not\(:disabled\) \{ transform: scale\(0\.97\)/);
    expect(base).toMatch(/\.btn:hover[^{]*\{[^}]*transition:[^}]*var\(--dur-instant\)/);
  });
  it('サイドバーは奥から倒れる 3D をやめた', () => {
    expect(kit).not.toContain('hangIn');
    expect(kit).not.toContain('rotateX');
    expect(strip(view('Sidebar.tsx'))).not.toContain('hangIn');
  });
  it('押す・切り替えは press', () => {
    const controls = strip(read('controls.css'));
    expect(controls).toMatch(/\.switch \{[^}]*var\(--dur-press\)/);
    expect(controls).toMatch(/\.check-box \{[^}]*var\(--dur-press\)/);
    expect(base).toMatch(/\.tab \{[^}]*var\(--dur-press\)/);
  });
});

// 2026-11-30 の試作 2。画面の替わり、統括のパネル、遅れて入るもの、小さな切り替え、ホバー、分割、メニューの退場。
describe('試作 2 で選んだ動き', () => {
  const base = strip(read('base.css'));
  const kit = strip(view('primitives/motionKit.ts'));
  const sheets = fs.readdirSync(dir).filter((f) => f.endsWith('.css') && f !== 'tokens.css');
  const allCss = strip(sheets.map((f) => read(f)).join('\n'));
  it('画面の替わりは 1 回、役割の長さと出だしの速い曲線', () => {
    expect(base).toMatch(/::view-transition-group\(\*\), ::view-transition-old\(\*\), ::view-transition-new\(\*\) \{ animation-duration: var\(--dur-screen-in\); animation-timing-function: var\(--ease-enter\)/);
    expect(base).toMatch(/\.screen \{ animation: enter var\(--dur-screen-in\) var\(--ease-enter\)/);
  });
  it('統括のパネルは役割の長さで動き、閉じるとき丸は同時に現れる', () => {
    const pm = strip(view('primitives/pillarMotion.ts'));
    expect(pm).toContain('--dur-pillar-in');
    expect(pm).toContain('--dur-pillar-out');
    expect(pm).not.toContain("'--dur'");
    expect(pm).toContain('--ease-enter');
    const pillar = strip(view('OrchestratorPillar.tsx'));
    expect(pillar).toMatch(/\{!open && \(\s*<button ref=\{dot\}/);
  });
  it('遅れて届くものは 120ms で、光らせない', () => {
    const strip_ = strip(read('strip.css'));
    expect(strip_).toMatch(/\.nc-step\[data-new='true'\] \{ animation: nc-in var\(--dur-late\)/);
    expect(strip_).not.toMatch(/\.nc-step\[data-new='true'\][^}]*nc-flash/);
    expect(strip_).toMatch(/\.nc-intent\[data-late='true'\][^}]*var\(--dur-late\)/);
    expect(strip(read('session.css'))).toMatch(/\.session-oneliner\[data-late='true'\][^}]*var\(--dur-late\)/);
    expect(strip(view('TurnIndex.tsx'))).toContain("'--dur-late'");
  });
  it('小さな切り替えは press', () => {
    for (const sel of ['\\.fold-arrow', '\\.cfg-chev', '\\.row-fold > svg', '\\.pager-nums\\[data-ready=\'true\'\] \\.pager-thumb', '\\.sessions-tabs\\[data-ready=\'true\'\] \\.sessions-tab-thumb', '\\.tri-thumb']) {
      expect(allCss, sel).toMatch(new RegExp(`${sel} \\{[^}]*transition:[^}]*var\\(--dur-press\\)`));
    }
  });
  it('色だけの transition は --dur-fast を使わず、ホバーで点くのは即時', () => {
    expect(allCss).not.toMatch(/transition: (?:(?:background|color|border-color|box-shadow|opacity) var\(--dur-fast\)[^,;]*(?:, )?)+;/);
    expect(base).toMatch(/\.nav-item:hover \{ transition-duration: var\(--dur-instant\)/);
    expect(strip(read('rows.css'))).toMatch(/\.sessions-tab:hover \{ transition-duration: var\(--dur-instant\)/);
    expect(base).toMatch(/\.nav-item \{[^}]*transition: background var\(--dur-hover-out\)/);
  });
  it('分割の開閉は fold の長さで、ヘッダーをずらさない', () => {
    const sm = strip(view('primitives/splitMotion.ts'));
    expect(sm).not.toContain("'--dur'");
    expect(sm).not.toContain("'--stagger'");
    expect(sm).toContain('--dur-fold-in');
    expect(sm).toContain('--dur-fold-out');
  });
  it('メニューとリストは開 130、閉じるときも退場の動きを持つ', () => {
    const controls = strip(read('controls.css'));
    expect(controls).toMatch(/\.menu-pop \{[^}]*animation: listbox-in var\(--dur-menu-in\) var\(--ease-enter\)/);
    expect(controls).toMatch(/\.listbox-pop \{[^}]*animation: listbox-in var\(--dur-menu-in\) var\(--ease-enter\)/);
    expect(kit).toMatch(/export function leaveGhost[\s\S]*--dur-menu-out/);
    for (const f of ['MenuButton.tsx', 'Popover.tsx', 'Listbox.tsx']) expect(strip(view(`primitives/${f}`)), f).toContain('leaveGhost');
  });
});
