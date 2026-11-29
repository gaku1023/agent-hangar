import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

// サイドバーの実行中の行の丸の位置（設計書の「入れ子」）。乗せたときに丸を隠して開閉の印に替えるのは、子を持つ行だけである。
const read = (f: string) => fs.readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('サイドバーの丸の位置の CSS', () => {
  it('乗せたときに丸を隠すのは、開閉の印を持つ位置（data-fold）だけ', () => {
    const rules = [...read('./base.css').matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /\.side-live-seat[^,{]*> \.dot/.test(m[1]!) && /opacity: 0/.test(m[2]!));
    expect(rules.length).toBeGreaterThan(0);
    for (const m of rules) for (const sel of m[1]!.split(',')) expect(sel.trim()).toMatch(/\.side-live-seat\[data-fold='true'\] > \.dot$/);
  });
});

describe('サイドバーの中断した行の CSS', () => {
  const base = read('./base.css');
  it('点の白抜きと名前の薄さは、状態の変化の長さと曲線（トークン）で移る', () => {
    expect(base).toMatch(/\.side-live-seat > \.dot \{[^}]*background var\(--dur-state\) var\(--ease-state\)/);
    expect(base).toMatch(/\.side-live-row \.side-live-name \{[^}]*color var\(--dur-state\) var\(--ease-state\)/);
    expect(base).toMatch(/\.side-live-row\[data-interrupted='true'\] \.dot \{[^}]*background: transparent[^}]*box-shadow: inset 0 0 0 1\.5px var\(--ended\)/);
    expect(base).toMatch(/\.side-live-row\[data-interrupted='true'\] \.side-live-name \{[^}]*color: var\(--ink-3\)/);
  });
  it('トークンは 240ms と cubic-bezier(0.2, 0.8, 0.2, 1)、reduced motion では 0', () => {
    const tokens = read('./tokens.css');
    expect(tokens).toContain('--dur-state: 240ms;');
    expect(tokens).toContain('--ease-state: cubic-bezier(0.2, 0.8, 0.2, 1);');
    expect(tokens).toMatch(/prefers-reduced-motion: reduce\) \{[^}]*--dur-state: 0ms/);
  });
});
