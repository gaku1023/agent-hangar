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
  const roles = ['fold', 'dialog', 'palette', 'notice'];
  it('入りと出の組が揃い、出は入り以下', () => {
    for (const r of roles) expect(ms(`--dur-${r}-out`), r).toBeLessThanOrEqual(ms(`--dur-${r}-in`));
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
    for (const t of ['--dur-press', '--dur-fold-in', '--dur-fold-out', '--dur-dialog-in', '--dur-dialog-out', '--dur-palette-in', '--dur-palette-out', '--dur-notice-in', '--dur-notice-out']) expect(rm, t).toContain(`${t}: 0ms`);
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
