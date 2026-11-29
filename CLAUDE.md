# agent-hangar

設計の正本は `docs/design.md`。仕組みを変えたら、該当の節も直す。

## 日本語の文言

画面の文言（`packages/shared/src/i18n/ja/*.ts`）、MCP の説明文、起動時の追記、README、docs、リリースノートを書くときは、次に従う。

- 先に用語集（`docs/superpowers/specs/2026-10-09-glossary.md`）を読み、決めた語を使う。使わない語は 13 章、後から決めた語は 18 章以降（20.1 は 2026-11-29 の校閲で決めた語）にある。
- 漢語を基本にする。意味の広い和語の動詞（起こす、届く、畳む、拾う、抱える、預かる、見張る、降ろす など）と、比喩の名詞を使わない。
- README、docs、リリースノートは片仮名の語に寄せる（バージョン、デフォルト、ユーザー）。rc は「RC 版」。
- 機械で守れる分は試験が止める。辞書と CLI の文は `packages/shared/src/i18n/forbiddenJa.ts`、リポジトリ全体は `packages/shared/src/i18n/noRetiredWords.test.ts`。試験で止まったら、試験を緩めずに文言を直す。

公開リポジトリなので、実在の人名、組織名、個人の PC のパスを、コード、試験のデータ、文書に書かない。
