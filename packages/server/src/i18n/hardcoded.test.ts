import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * サーバのソースに、辞書の鍵へ移っていない日本語の直書きがどれだけ残っているかを、ファイルごとに数える。
 * 数えるのは、文字列、テンプレート、JSX の文のうち、かなか漢字を含むものが始まる行である（コメントと試験は数えない）。
 * 許可の一覧と数が食い違えば落ちる。増やしたときは、辞書へ移すか、理由を添えて一覧に足す。
 * 減らしたときは、一覧の数を下げる。残りを黙って増やさないための歯止めである。
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JAPANESE = /[぀-ヿ一-鿿]/;

const LOG = '開発者向けのログの行。画面にも Claude にも出さない';
const LOG_AND_FILE = 'ログの行 3 つと、上書きの前に残すメモの控えのファイルの中身 1 つ。ファイルの中身は文言ではなくデータである';
const FILE_BODY = '利用者の PC に置くファイルの中身（スクリプトとその注釈）。文言ではない';
const SQL_NOTE = 'DB のマイグレーションの SQL の中の注釈。文言ではない';
const PROTOCOL = 'Worker が返す日本語の文の前置きと照合する印。画面には出さない（Worker の文を鍵へ移すときに一緒に直す）';
const BASELINE = 'DB に保存する自動の要約の本文。書いた文は言語を変えても残るので、言語の扱いを決めてから鍵へ移す';
const FIRST_NAME = '最初に保存するときの名前。書いたあとは利用者が変えられるデータで、言語を変えても書き直さない';
const INTERNAL = '呼び手の誤りを弾く内部の検査の文。利用者には到達しない（受け取った側は例外の名前だけを記録し、文は捨てる）';
const TEST_SUPPORT = '試験用の偽物の中身。製品では使わない';
const CLI = 'hangar config apply と restore の CLI が端末に出す文。packages/cli は日本語だけで、鍵へ移すのは CLI の多言語化と一緒にする';
const VOICE_WORDS = '認識の結果と照合する日本語の語（呼びかけの頭、止める語、定番の作り話、相づち）。画面には出さない';
const LEFT = '利用者に見える文で、まだ鍵へ移していない。次に画面の文を鍵へ移すときに一緒に移す';

/** ファイル（server/src からの相対）ごとの、直書きの日本語の行の数と、残す理由。 */
const ALLOWED: Record<string, { lines: number; why: string }> = {
  'agent/pendingAsk.ts': { lines: 2, why: LEFT },
  'boot/agents.ts': { lines: 2, why: LOG },
  'boot/bootError.ts': { lines: 1, why: LOG },
  'boot/home.ts': { lines: 3, why: LOG },
  'boot/http.ts': { lines: 1, why: LOG },
  'boot/runs.ts': { lines: 2, why: LOG },
  'boot/stopping.ts': { lines: 2, why: LOG },
  'boot/summary.ts': { lines: 4, why: LOG },
  'boot/sync.ts': { lines: 2, why: LOG },
  'boot/takeover.ts': { lines: 1, why: LOG },
  'config/accounts.ts': { lines: 1, why: FIRST_NAME },
  'config/shellHook.ts': { lines: 7, why: FILE_BODY },
  'config/shellHookPs.ts': { lines: 12, why: FILE_BODY },
  'config/shellWrap.ts': { lines: 1, why: LOG },
  'db/backup.ts': { lines: 1, why: LOG },
  'db/migrations.ts': { lines: 1, why: SQL_NOTE },
  'db/notify.ts': { lines: 3, why: LOG },
  'http/testing.ts': { lines: 9, why: TEST_SUPPORT },
  'indexer/baseline.ts': { lines: 11, why: BASELINE },
  'launch/wrapper.ts': { lines: 5, why: FILE_BODY },
  'peer/chat/dialogs.opencode.fixtures.ts': { lines: 1, why: 'opencode 2.2.0 の実機の画面から切り出した確認のサンプル（試験だけが読む）。モデルの返答が日本語で写っている。文言ではない' },
  'peer/chat/inputBox.opencode.fixtures.ts': { lines: 1, why: 'opencode 2.2.0 の実機の画面から切り出した入力欄のサンプル（試験だけが読む）。モデルの返答が日本語で写っている。文言ではない' },
  'peer/chat/questionDialogs.fixtures.ts': { lines: 12, why: '実機の画面から切り出したものと、それに合わせて作ったものの、質問のサンプル（試験だけが読む）。文言ではない' },
  'peer/chat/mcpDialogs.fixtures.ts': { lines: 2, why: 'Claude Code 2.1.332 の実機で採取した、hangar の MCP のツールの許可の確認（試験だけが読む）。ツールの説明と引数が日本語で写っている。文言ではない' },
  'peer/chat/questionDialogs.2339.fixtures.ts': { lines: 5, why: 'Claude Code 2.1.339 の実機で採取した、問いが複数ある質問のタブの各段（試験だけが読む）。文言ではない' },
  'peer/chat/questionDialogs.2357.fixtures.ts': { lines: 3, why: 'Claude Code 2.1.357 の実機で採取した、枠を字下げして描く質問（試験だけが読む）。文言ではない' },
  'peer/chat/questionDialogs.real.fixtures.ts': { lines: 6, why: 'Claude Code 2.1.326 と 2.1.332 の実機で採取した、問いが複数ある質問（試験だけが読む）。文言ではない' },
  'platform/proc.ts': { lines: 1, why: LOG },
  'projects/scratch.ts': { lines: 1, why: FIRST_NAME },
  'provider/claude-code/compat/localClaude.ts': { lines: 1, why: LOG },
  'provider/claude-code/compat/log.ts': { lines: 1, why: LOG },
  'provider/claude-code/config/accountAuth.ts': { lines: 3, why: LOG },
  'provider/claude-code/config/statusline.ts': { lines: 1, why: FILE_BODY },
  'provider/claude-code/driver.ts': { lines: 1, why: INTERNAL },
  'provider/codex/asks.ts': { lines: 7, why: LEFT },
  'provider/opencode/answer.ts': { lines: 3, why: LEFT },
  'runs/manager.ts': { lines: 6, why: LOG },
  'runs/queries.ts': { lines: 1, why: LEFT },
  'sessions/autoDone.ts': { lines: 1, why: LOG },
  'sessions/park.ts': { lines: 1, why: LOG },
  'sessions/trash.ts': { lines: 3, why: LOG },
  'share/codex.ts': { lines: 2, why: 'Codex の追記に入れる、Claude Code の指示の見出しと「このファイルも読んで従う」の 1 行。Codex に渡す指示文で、画面には出さない' },
  'summary/job.ts': { lines: 2, why: LOG },
  'sync/apply.ts': { lines: 4, why: LOG_AND_FILE },
  'sync/config/apply.ts': { lines: 28, why: CLI },
  'sync/config/applyAll.ts': { lines: 7, why: CLI },
  'sync/config/restoreItem.ts': { lines: 13, why: CLI },
  'sync/config/targets/agentsSkills.ts': { lines: 17, why: CLI },
  'sync/config/bundle.ts': { lines: 17, why: INTERNAL },
  'sync/config/edit/errors.ts': { lines: 1, why: INTERNAL },
  'sync/config/edit/jsonc.ts': { lines: 18, why: INTERNAL },
  'sync/config/edit/toml.ts': { lines: 11, why: INTERNAL },
  'sync/config/targets/codexWrite.ts': { lines: 24, why: INTERNAL },
  'sync/config/edit/tomlParse.ts': { lines: 29, why: INTERNAL },
  'sync/config/inbox.ts': { lines: 1, why: INTERNAL },
  'sync/config/service.ts': { lines: 6, why: LOG },
  'sync/config/targets/mcpWrite.ts': { lines: 25, why: CLI },
  'sync/config/targets/opencode.ts': { lines: 19, why: CLI },
  'sync/config/targets/claudeHooks.ts': { lines: 6, why: CLI },
  'sync/config/targets/claudePlugins.ts': { lines: 3, why: CLI },
  'sync/config/targets/settingsItemWriter.ts': { lines: 12, why: CLI },
  'sync/config/targets/hangar.ts': { lines: 7, why: CLI },
  'sync/crypto.ts': { lines: 1, why: INTERNAL },
  'sync/engine.ts': { lines: 8, why: LOG },
  'sync/pruneBackups.ts': { lines: 3, why: LOG },
  'sync/puller.ts': { lines: 1, why: LOG },
  'sync/takeover.ts': { lines: 3, why: LOG },
  'sync/takeoverResponder.ts': { lines: 2, why: LOG },
  'sync/uploader.ts': { lines: 2, why: LOG },
  'sync/usage.ts': { lines: 1, why: PROTOCOL },
  'tmux/tmux.ts': { lines: 1, why: INTERNAL },
  'voice/addressee.ts': { lines: 2, why: VOICE_WORDS },
  'voice/filters.ts': { lines: 2, why: VOICE_WORDS },
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'i18n' || e.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

function japaneseLines(file: string): number {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const lines = new Set<number>();
  const visit = (n: ts.Node): void => {
    const literal = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n);
    if (literal && JAPANESE.test(n.text)) lines.add(sf.getLineAndCharacterOfPosition(n.getStart()).line);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return lines.size;
}

describe('サーバに残る日本語の直書き', () => {
  const actual: Record<string, number> = {};
  for (const file of sourceFiles(SRC)) {
    const n = japaneseLines(file);
    // 許可の一覧は / で書く。Windows の path.relative は \ を返すので、そろえてから比べる。
    if (n > 0) actual[path.relative(SRC, file).split(path.sep).join('/')] = n;
  }

  it('ファイルごとの行数が、許可の一覧と同じである', () => {
    const expected = Object.fromEntries(Object.entries(ALLOWED).map(([f, a]) => [f, a.lines]));
    expect(actual).toEqual(expected);
  });

  it('許可の一覧の理由は、どれも書いてある', () => {
    for (const [file, a] of Object.entries(ALLOWED)) expect([file, a.why.trim() !== '']).toEqual([file, true]);
  });

  it('理由の定数は、一覧のどこかで使っている', () => {
    const used = new Set(Object.values(ALLOWED).map((a) => a.why));
    for (const why of [LOG, LOG_AND_FILE, FILE_BODY, SQL_NOTE, PROTOCOL, BASELINE, FIRST_NAME, INTERNAL, TEST_SUPPORT, CLI, LEFT]) expect([why, used.has(why)]).toEqual([why, true]);
  });
});
