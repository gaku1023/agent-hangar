import fs from 'node:fs';
import { LINKED_ENTRIES } from '../config/accountLinks.ts';
import { splitDriftValue, type CompatSink, type Drift } from './types.ts';

/**
 * アカウントごとに持つと決めた直下の項目。
 * 認証、組織から配られる設定、キャッシュ、常駐のサービスの状態と、古い版が作ったディレクトリである
 * （docs/superpowers/specs/2026-10-06-account-switch-design.md と、その後に実物のディレクトリで見たもの）。
 * remote-settings.json.synced-at は 2.1.300 で現れた、組織の設定を取りに行った時刻で、remote-settings.json と同じくアカウントごとに持つ。
 * *.signature.json と *.signature-iat.json は 2.1.308 で現れた、組織の設定の署名（jws と受け取った時刻、署名の宛先と発行時刻）である。
 * state も 2.1.308 で現れ、claude.ai のコネクタ（mcpsrv_ の ID）ごとの MCP の判定を持つ。どちらもアカウントに結びつく。
 * teams と mcp-needs-auth-cache.json は 2.1.319 で現れた。teams はエージェントチームの設定で、会話ごとに親のプロセスの PID などを持ち、会話が終われば要らない。
 * mcp-needs-auth-cache.json は認証が要る MCP の覚えで、アカウントに結びつく。どちらもアカウントごとのままにする。
 * remote-settings-consent.json、gh-pr-status-cache.json、feedback、uploads は 2.1.337 で現れた。
 * remote-settings-consent.json は組織の設定への同意で、remote-settings.json と同じくアカウントに結びつく。gh-pr-status-cache.json は PR の状態のキャッシュである。
 * feedback（下書き）と uploads（会話ごとの添付画像）は、共有の項目（LINKED_ENTRIES）に入れず、アカウントごとに持つと決めた。
 * .credentials.json.sealed、.oauth_refresh.lock、.oauth_refresh.lock.owner、rm-guard、debug、cc-plugin-buddy は 2.1.358 で確かめた。
 * 初めの 3 つは認証の退避と更新の錠で、アカウントに結びつく。rm-guard は rm の代わりに実行されるスクリプトの置き場なので、共有しない。
 * debug と cc-plugin-buddy（組み込みプラグインのデータ）も、アカウントごとのままにする。
 */
export const KNOWN_PER_ACCOUNT_ENTRIES: ReadonlySet<string> = new Set([
  '.claude.json', '.credentials.json', '.credentials.json.sealed', '.last-cleanup', '.last-update-result.json', '.oauth_refresh.lock', '.oauth_refresh.lock.owner',
  'backups', 'cache', 'cc-plugin-buddy', 'daemon', 'daemon.log', 'debug', 'downloads', 'feedback', 'gh-pr-status-cache.json', 'ide', 'mcp-needs-auth-cache.json', 'policy-limits.json', 'policy-limits.json.signature.json', 'policy-limits.json.signature-iat.json', 'policy-limits.json.stamp.json',
  'remote-settings-consent.json', 'remote-settings.json', 'remote-settings.json.signature.json', 'remote-settings.json.signature-iat.json', 'remote-settings.json.synced-at',
  'rm-guard', 'state', 'statsig', 'teams', 'telemetry', 'todos', 'uploads',
]);
/** Claude Code が作るものではないので見ない名前。 */
const IGNORED: ReadonlySet<string> = new Set(['.DS_Store']);

/**
 * アカウントごとに持つと知っている項目か。その項目の錠（<名前>.lock）も含める。
 * 錠は 2.1.310 で現れた、署名を書くときの空のディレクトリで、書き終えても残る。
 */
const isPerAccount = (name: string): boolean =>
  KNOWN_PER_ACCOUNT_ENTRIES.has(name) || (name.endsWith('.lock') && KNOWN_PER_ACCOUNT_ENTRIES.has(name.slice(0, -'.lock'.length)));
/**
 * 共有の項目かアカウントごとの項目を、利用者が手で退避したコピー（<名前>.bak、<名前>.bak-<日時> など）か。
 * Claude Code が作るものではないので見ない。共有のリンクに置き換える前の history.jsonl を退避したコピーが残っていた。
 */
const isBackupOfKnown = (name: string): boolean => {
  const i = name.indexOf('.bak');
  if (i <= 0) return false;
  const rest = name.slice(i + '.bak'.length);
  if (rest !== '' && !rest.startsWith('-') && !rest.startsWith('.')) return false;
  const base = name.slice(0, i);
  return LINKED_ENTRIES.includes(base) || KNOWN_PER_ACCOUNT_ENTRIES.has(base);
};
/**
 * Claude Code が書き換えの途中に作る一時ファイル（<名前>.tmp.<pid>.<hex>。完了すれば消える）か。
 * 名前が知っている項目のものだけを見ない。
 */
const isTmpOfKnown = (name: string): boolean => {
  const m = /^(.+)\.tmp\.\d+\.[0-9a-f]+$/.exec(name);
  return m !== null && (LINKED_ENTRIES.includes(m[1]!) || KNOWN_PER_ACCOUNT_ENTRIES.has(m[1]!));
};
/** 共有のリンクでも、アカウントごとに持つと知っている項目でも、見ない名前でもない名前か。 */
const isUnknownEntry = (name: string): boolean =>
  !LINKED_ENTRIES.includes(name) && !isPerAccount(name) && !IGNORED.has(name) && !isBackupOfKnown(name) && !isTmpOfKnown(name);

/**
 * 記録に残ったディレクトリの項目の値が、今の一覧でもずれかを返す。
 * 共有のリンクの一覧か、アカウントごとに持つ項目の一覧に入った名前はずれでない。知らない形の値はずれのままにする。
 * 項目がまだディレクトリにあるかは、値だけでは分からないので見ない（記録はローカルの claude の版が変わるまで残る）。
 */
export function isClaudeDirDrift(value: string): boolean {
  const kv = splitDriftValue(value);
  return kv === null || kv[0] !== 'entry' || isUnknownEntry(kv[1]);
}

/**
 * 2 つ目以降のアカウントのディレクトリの直下に、共有のリンクでも、アカウントごとに持つと知っている項目でもないものがあれば、ずれとして返す。
 * Claude Code が新しい項目を足すと、リンクの一覧（LINKED_ENTRIES）に無いので、アカウントごとの実体になる。これがアカウントを切り替えると共有されない項目である。
 * 振る舞いは変えない（アカウントごとのままにする）。
 * 最初のディレクトリ（~/.claude）は見ない。利用者が自分で置いたファイル（dotfiles の git など）と見分けられないためである。
 */
export function claudeDirDrifts(dir: string): Drift[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => !e.isSymbolicLink() && isUnknownEntry(e.name))
    .map((e) => e.name)
    .sort()
    .map((name) => ({ contract: 'claude-dir' as const, value: `entry=${name}`, version: null }));
}

/**
 * ディレクトリの監視。起動のときと、準備の確かめ（GET /api/readiness）か GET /api/compat を読むたびに check() を呼ぶ。
 * 同じ名前はサーバの寿命で 1 度だけ数える。画面を開くたびに読み直すので、回数は意味を持たない。
 */
export class ClaudeDirWatch {
  private readonly seen = new Set<string>();
  constructor(private readonly o: { dirs: () => string[]; sink: CompatSink }) {}

  check(): void {
    for (const dir of this.o.dirs()) {
      for (const d of claudeDirDrifts(dir)) {
        if (this.seen.has(d.value)) continue;
        this.seen.add(d.value);
        this.o.sink.note(d);
      }
    }
  }

  /** 見た名前を忘れる。ずれの記録が空になったとき、次の check() でまだある項目を数え直す。 */
  reset(): void {
    this.seen.clear();
  }
}
