import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 2026-11-29 に廃止した語（AI が持ち込んだ比喩の名詞。意味ごとに、カード、チップ、ウィンドウ、ページ、ボタン、Rust 側などに置き換えた）が、リポジトリの本体に戻っていないかを監視する。
 * 1 つの語が許可の確認、通知、起動の設定、右パネルのカード、ステータスなどをまとめて指し、利用者に不評だった。
 * 辞書と CLI の文は glossary の試験も見るが、コメント、試験、README、設計書、リリースノートはその外にある。
 * 過去の計画書（docs/plans、docs/superpowers）は当時の記録なので見ない。
 * この試験のファイル自身に語を書かないよう、文字コードで組む。
 */
// 語の一覧は用語集の 20 章にある。時間帯、時刻帯、付帯のような普通の熟語は除く。
const OLD = /\u672d|\u6bbb|\u91e6|\u9801|\u67f1|\u7a93|\u8033|\u7e01|\u6688\u3057|(?<!\u6642\u9593|\u6642\u523b|\u4ed8)\u5e2f/;

// 同じ日の校閲で呼び方を決めた語（用語集 20.1）の旧語。RC 版、RC チャンネル、安定版チャンネル、常時接続、トークン付きの URL、分割から除外に置き換えた。
const SETTLED = /\u8a66\u3057\u306e\u7248|\u8a66\u3057\u306e\u9053|\u5b89\u5b9a\u7248\u306e\u9053|\u8a66\u9a13\u7248|\u30ea\u30ea\u30fc\u30b9\u5019\u88dc\u7248|\u547c\u3073\u9234|\u9375\u4ed8\u304d\u306e URL|\u5206\u5272\u3092\u89e3\u9664|\u5206\u5272\u304b\u3089\u5916\u3059/;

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
      fs.readFileSync(f, 'utf8').split('\n').flatMap((line, i) => (OLD.test(line) || SETTLED.test(line) ? [`${path.relative(ROOT, f)}:${i + 1}`] : [])),
    );
    expect(hits).toEqual([]);
  });
});
