import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

// 打鍵中に右下の通知カードを透かす（data-typing）。透かすだけで、クリックは効くままにする。
const read = (f: string) => fs.readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('打鍵中の通知カードの CSS', () => {
  const rules = [...read('./base.css').matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /data-typing/.test(m[1]!));
  it('透かす規則がある', () => {
    expect(rules.some((m) => /opacity: 0\.14/.test(m[2]!))).toBe(true);
  });
  it('クリックを止めない（pointer-events: none を付けない）', () => {
    for (const m of rules) expect(m[2]).not.toMatch(/pointer-events:\s*none/);
  });
});
