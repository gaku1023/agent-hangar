import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 2026-11-29 に廃止した語（意味ごとに、カード、チップ、ラベル、バッジ、通知カード、質問に置き換えた）が、リポジトリの本体に戻っていないかを見張る。
 * 1 つの語が許可の確認、通知、起動の設定、右パネルのカード、ステータスなどをまとめて指し、利用者に不評だった。
 * 辞書と CLI の文は glossary の試験も見るが、コメント、試験、README、設計書、リリースノートはその外にある。
 * 過去の計画書（docs/plans、docs/superpowers）は当時の記録なので見ない。
 * この試験のファイル自身に語を書かないよう、文字コードで組む。
 */
const OLD = '\u672d';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'server-dist', 'target', 'gen', '.git', '.claude', 'plans', 'superpowers']);
const TEXT = /\.(ts|tsx|mts|mjs|js|rs|md|json|css|html|sh|ps1|nsh|toml|yml|yaml)$/;

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...files(path.join(dir, e.name)));
    } else if (TEXT.test(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

describe('廃止した語（2026-11-29）が本体に残っていない', () => {
  it('packages、apps、scripts、.github、README、docs の直下に出てこない', () => {
    const targets = [
      ...files(path.join(ROOT, 'packages')),
      ...files(path.join(ROOT, 'apps')),
      ...files(path.join(ROOT, 'docs')),
      ...files(path.join(ROOT, 'scripts')),
      ...files(path.join(ROOT, '.github')),
      ...fs.readdirSync(ROOT).filter((f) => /^README.*\.md$/.test(f)).map((f) => path.join(ROOT, f)),
    ];
    const hits = targets.flatMap((f) =>
      fs.readFileSync(f, 'utf8').split('\n').flatMap((line, i) => (line.includes(OLD) ? [`${path.relative(ROOT, f)}:${i + 1}`] : [])),
    );
    expect(hits).toEqual([]);
  });
});
