/**
 * Windows の `bin\hangar.cmd` が呼ぶ入口。hangar.sh の Windows 版にあたる。
 * 配布版に同梱した cli.mjs は、better-sqlite3 などのネイティブモジュールを隣から読む。
 * ネイティブモジュールは Node-API で作られているので、Node-API が manifest.json の nodeApi 以上で、アーキテクチャが同じ Node で動かす（規則は nodeRule.ts）。
 * cmd は batch で JSON を読めないので、PATH などで見つけた Node でこの入口だけを動かし、残りはここで決める。
 * この入口は依存を持たない。同梱の束の中で単独の 1 ファイルとして動く。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NODE_PROBE_EXPR, NODE_UNSTABLE_FIXED_LABEL, nodeFit as nodeFitOn, nodeLtsMajor, parseNodeProbe, type NodeBuild, type NodeFit, type NodeNeed } from '../../../packages/server/src/config/nodeRule.ts';
import { decideLanguage, osDisplayLanguage } from '../../../packages/server/src/i18n/osLanguage.ts';

/**
 * この入口は Windows の hangar.cmd からだけ動くので、合うかどうかは常に Windows の規則で決める。
 * どの OS の上で試験しても同じ答えになる（Windows で Node 24.0 から 24.15 を使わない規則は nodeRule.ts の isUnstableNodeOnWindows）。
 */
const nodeFit = (found: NodeBuild, need: NodeNeed): NodeFit => nodeFitOn(found, need, 'win32');

/** 要る Node（manifest.json の nodeApi、nodeMin、arch）。 */
export type Want = NodeNeed;
/** 候補の Node の答え（版、Node-API の版、アーキ）。 */
export type Probed = NodeBuild;
/**
 * 候補を 1 つ調べた答え。
 * 版とアーキが読めたとき（Probed）のほか、ファイルが無い（missing）、起動できないか Node として答えない（failed）、時間内に答えない（timeout）に分ける。
 * 見つからないときの文で、利用者が次の手順を選べるようにするためである。
 */
export type ProbeResult = Probed | 'missing' | 'failed' | 'timeout';
/** 調べた候補とその答え。 */
export type Tried = { node: string; result: ProbeResult };

/** 候補の応答を待つ時間。Rust 側（node.rs の PROBE_TIMEOUT）と同じ 5 秒である。 */
const PROBE_TIMEOUT_MS = 5000;

/** 候補を 1 つ起動して版、Node-API の版、アーキテクチャを訊く。 */
export function probeNode(node: string): ProbeResult {
  const r = spawnSync(node, ['-p', NODE_PROBE_EXPR], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true });
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'ETIMEDOUT') return 'timeout';
    return 'failed';
  }
  if (r.status !== 0) return 'failed';
  // 前置きや後置きの行が混ざっても読み取れるように、全行から探す。
  return parseNodeProbe(r.stdout) ?? 'failed';
}

const isProbed = (r: ProbeResult): r is Probed => typeof r === 'object';

/**
 * 候補を先頭から見て、Node-API もアーキも合う最初の 1 つを返す（nodeRule.ts の nodeFit）。
 * 合うものを見つけるまでに調べた候補と、その答えも返す。見つからないときの文に使う。
 * 同じ場所は 1 度しか探らない。Windows のパスは大文字小文字を区別しない。
 */
export function chooseNode(candidates: string[], want: Want, probe: (node: string) => ProbeResult): { node: string | undefined; tried: Tried[] } {
  const seen = new Set<string>();
  const tried: Tried[] = [];
  for (const c of candidates) {
    const key = c.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const result = probe(c);
    tried.push({ node: c, result });
    if (isProbed(result) && nodeFit(result, want) === 'ok') return { node: c, tried };
  }
  return { node: undefined, tried };
}

/** 見つからないときの文の言語。Rust 側のカードと同じく、日本語と英語の 2 つだけである。 */
export type Lang = 'ja' | 'en';

/**
 * 見つからないときの文の言語を決める。サーバの設定の読み込みと Rust 側のカード（src-tauri の bootfail.rs）と同じ決め方で、読み口も同じ関数である（decideLanguage）。
 * 設定（settings.json）の language、設定はあるが言語が無ければ日本語、設定が無いか読めなければ OS の表示言語。
 * この入口は設定を書かない。初めての起動の言語を書くのは、Rust 側かサーバである。
 */
export function cliLanguage(settingsText: string | undefined, os: () => Lang | undefined = osDisplayLanguage): Lang {
  return decideLanguage(settingsText, os).language;
}

/** Windows で Node を入れる命令（いまの LTS）。Rust 側のカード（node.rs の WINGET_LTS）と hangar.cmd と同じ形にする。公式のインストーラで入れた今の Node は置き換わる。 */
export const WINGET_NODE_LTS = 'winget install -e --id OpenJS.NodeJS.LTS';

const TEXT = {
  ja: {
    notFound: (w: Want) => `Node ${w.min} 以上（${w.arch}）が見つかりません。`,
    why: (w: Want) => `Hangar のデータベースとターミナルのネイティブモジュールは Node-API ${w.napi} を使うため、Node ${w.min} 以上が必要です。`,
    running: (what: string, at: string) => `実行中の Node：${what}、${at}`,
    runningOf: (p: Probed) => `${p.version}（${p.arch}）`,
    unknownVersion: 'バージョン不明',
    noPlaces: '確認したパスはありません。',
    places: '確認したパス（この順に検索し、Node-API とアーキテクチャが合う最初の 1 つを使います）：',
    place: (i: number, node: string, what: string) => `  ${i}. ${node}：${what}`,
    missing: 'ありません',
    failed: '起動できないか、Node として応答しません',
    timeout: `${PROBE_TIMEOUT_MS / 1000} 秒以内に応答しませんでした（タイムアウト）`,
    probed: (p: Probed) => `Node ${p.version}（${p.arch}）`,
    tooOld: (what: string, w: Want) => `${what}。Node ${w.min} 以上が必要です`,
    wrongArch: (what: string, w: Want) => `${what}。${w.arch} 用が必要です`,
    // 24.16 は、Windows で使えない Node（24.0 から 24.15。nodejs/node#63620）が直った最初の版。
    unstable: (what: string) => `${what}。Windows で突然終了することがあるため、Node ${NODE_UNSTABLE_FIXED_LABEL} 以上へ更新してください`,
    unstableWhy: `Node 24.0 から 24.15 は Windows で通信時に落ちる不具合があるため、Node ${NODE_UNSTABLE_FIXED_LABEL} 以上に更新してください。`,
    zip: (w: Want) => `現在の Node を置き換えずにインストールするには、nodejs.org から Node ${nodeLtsMajor(w.min)} の Windows 用 zip（${w.arch}）を取得して別のディレクトリ（例 %LOCALAPPDATA%\\Programs\\node${nodeLtsMajor(w.min)}）に展開し、その node.exe を指定してください。`,
    nvm: (w: Want) => `nvm-windows を使う場合は、nvm install ${nodeLtsMajor(w.min)} でインストールしたバージョンも検出します（fnm、Volta、scoop でインストールしたバージョンと、PATH にあるバージョンも検索します）。`,
    elsewhere: (settings: string) => `別のディレクトリにインストールした場合は、環境変数 HANGAR_NODE か ${settings} の nodePath で、その node.exe のパスを指定してください。`,
    winget: () => `PowerShell で ${WINGET_NODE_LTS} を実行してもインストールできますが、公式のインストーラでインストールした現在の Node は置き換わります。`,
  },
  en: {
    notFound: (w: Want) => `Node ${w.min} or later (${w.arch}) was not found.`,
    why: (w: Want) => `Hangar's database and terminal parts use Node-API ${w.napi}, so Node ${w.min} or later is needed.`,
    running: (what: string, at: string) => `Node running now: ${what}, ${at}`,
    runningOf: (p: Probed) => `${p.version} (${p.arch})`,
    unknownVersion: 'unknown version',
    noPlaces: 'No places to check.',
    places: 'Places checked (in this order; the first one whose Node-API and architecture fit is used):',
    place: (i: number, node: string, what: string) => `  ${i}. ${node}: ${what}`,
    missing: 'no such file',
    failed: 'cannot start it, or it does not answer as Node',
    timeout: 'no answer in time',
    probed: (p: Probed) => `Node ${p.version} (${p.arch})`,
    tooOld: (what: string, _w: Want) => `${what}, too old`,
    wrongArch: (what: string, _w: Want) => `${what}, wrong architecture`,
    unstable: (what: string) => `${what}, can crash on Windows; update to Node ${NODE_UNSTABLE_FIXED_LABEL} or later`,
    unstableWhy: `Node 24.0–24.15 can crash when opening connections on Windows. Update to Node ${NODE_UNSTABLE_FIXED_LABEL} or later.`,
    zip: (w: Want) => `To keep your current Node, get the Windows zip of Node ${nodeLtsMajor(w.min)} (${w.arch}) from nodejs.org and extract it to a separate folder (for example %LOCALAPPDATA%\\Programs\\node${nodeLtsMajor(w.min)}).`,
    nvm: (w: Want) => `With nvm-windows, a version installed with nvm install ${nodeLtsMajor(w.min)} is found too (Hangar also looks in fnm, Volta, scoop, and PATH).`,
    elsewhere: (settings: string) => `If it is installed somewhere else, set the HANGAR_NODE environment variable or nodePath in ${settings} to that node.exe.`,
    winget: () => `You can also install it with ${WINGET_NODE_LTS} in PowerShell (this replaces a Node installed with the official installer).`,
  },
} as const;

const describeResult = (want: Want, r: ProbeResult, lang: Lang): string => {
  const t = TEXT[lang];
  if (r === 'missing') return t.missing;
  if (r === 'failed') return t.failed;
  if (r === 'timeout') return t.timeout;
  const what = t.probed(r);
  const fit = nodeFit(r, want);
  if (fit === 'version') return t.tooOld(what, want);
  if (fit === 'arch') return t.wrongArch(what, want);
  if (fit === 'unstable') return t.unstable(what);
  return what;
};

/**
 * 合う Node が見つからなかったときの文。
 * 何を探したか、なぜその版が要るか、いま動いている Node が何か、どの場所をどの順に調べて、それぞれがなぜ合わなかったかを並べ、最後に次の手順を書く。
 * この入口は hangar.cmd が見つけた Node で動いているので、合わない Node がすでにある。
 * 次の手順は、今の Node を置き換えない入れ方（公式の zip を別のフォルダに展開する、nvm-windows）を先に、指し方を続け、
 * 今の Node を置き換える winget の LTS は最後に添える（Rust 側のカードと同じ順）。
 */
export function describeNotFound(want: Want, mine: { path: string; result: ProbeResult }, tried: Tried[], settingsFile: string, lang: Lang = 'ja'): string {
  const t = TEXT[lang];
  // Windows で使えない版（24.0 から 24.15）が 1 つでもあれば、どう直すかを理由の次の行に言う。
  const anyUnstable = [mine.result, ...tried.map((x) => x.result)].some((r) => isProbed(r) && nodeFit(r, want) === 'unstable');
  const lines = [t.notFound(want), t.why(want), ...(anyUnstable ? [t.unstableWhy] : []), t.running(isProbed(mine.result) ? t.runningOf(mine.result) : t.unknownVersion, mine.path)];
  if (tried.length === 0) {
    lines.push(t.noPlaces);
  } else {
    lines.push(t.places);
    tried.forEach((x, i) => lines.push(t.place(i + 1, x.node, describeResult(want, x.result, lang))));
  }
  lines.push(t.zip(want), t.nvm(want), t.elsewhere(settingsFile), t.winget());
  return lines.join('\n') + '\n';
}

const versionKey = (name: string): [number, number, number] | undefined => {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(name);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
};

/**
 * fnm、Volta、scoop の版ごとのディレクトリの名前から版を読む。`v22.14.0` と `22.14.0` の 3 つ組だけを採る。
 * Rust 側（node.rs の parse_dir_version）と同じく、`current` のような別名は版と読まない。
 */
const dirVersionKey = (name: string): [number, number, number] | undefined => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(name);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
};

/** 版の新しい順に並べる。 */
const newestFirst = (a: { k: [number, number, number] }, b: { k: [number, number, number] }) => b.k[0] - a.k[0] || b.k[1] - a.k[1] || b.k[2] - a.k[2];

/** scoop で Node を入れるアプリの名前か。`nodejs`、`nodejs-lts`、versions の桶の `nodejs22` などを採る（Rust 側の is_scoop_node_app と同じ）。 */
const isScoopNodeApp = (name: string): boolean => /^nodejs(-lts|\d+)?$/.test(name);

/** 環境変数の値を、名前の大文字小文字を問わず引く。Windows の PATH は Path と書かれることが多い。 */
const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
};

/**
 * Windows で Node がありそうな場所。
 * 順は、HANGAR_NODE、settings.json の nodePath、公式のインストーラの入れ先、nvm-windows（新しい版が先）、fnm、Volta、scoop（それぞれ新しい版が先）、PATH の順。
 * HANGAR_NODE のあとは、Rust 側（src-tauri の node.rs の windows_node_paths）の探索と同じ並びにそろえてある。
 * fnm、Volta、scoop のディレクトリは、環境変数（FNM_DIR、VOLTA_HOME、SCOOP）があればそれ、無ければ既定の場所（%APPDATA%\fnm、%LOCALAPPDATA%\Volta、%USERPROFILE%\scoop）である。
 * PATH は、項目ごとの node.exe のうち実在するものを、PATH の順にすべて並べる。
 * winget の Packages や Links など、PATH に入っていればどの入れ方の Node でも候補になる。
 * nvm-windows、版の管理ツール、PATH は、実在しないものを並べない。見つからないときの文が読みにくくなるためである（Rust 側と同じ）。
 * パスは常に Windows の書式で組むので、どの OS 上でも同じ答えになる。
 */
export function windowsNodeCandidates(env: NodeJS.ProcessEnv, settingsNodePath: string | undefined, listDir: (dir: string) => string[], isFile: (p: string) => boolean): string[] {
  const w = path.win32;
  const all: string[] = [];
  if (env.HANGAR_NODE) all.push(env.HANGAR_NODE);
  if (settingsNodePath) all.push(settingsNodePath);
  const programFiles = envValue(env, 'ProgramFiles');
  const localAppData = envValue(env, 'LOCALAPPDATA');
  const appData = envValue(env, 'APPDATA');
  const userProfile = envValue(env, 'USERPROFILE');
  const nvmSymlink = envValue(env, 'NVM_SYMLINK');
  const nvmHome = envValue(env, 'NVM_HOME');
  if (programFiles) all.push(w.join(programFiles, 'nodejs', 'node.exe'));
  if (localAppData) all.push(w.join(localAppData, 'Programs', 'nodejs', 'node.exe'));
  if (nvmSymlink) all.push(w.join(nvmSymlink, 'node.exe'));
  if (nvmHome) {
    const versions = listDir(nvmHome)
      .map((n) => ({ n, k: versionKey(n) }))
      .filter((x): x is { n: string; k: [number, number, number] } => x.k !== undefined)
      .sort(newestFirst);
    for (const v of versions) {
      const p = w.join(nvmHome, v.n, 'node.exe');
      if (isFile(p)) all.push(p);
    }
  }
  /** parent の下の版ごとのディレクトリの leaf にある Node を、実在するものだけ新しい版から並べる。 */
  const versioned = (parent: string, ...leaf: string[]): string[] =>
    listDir(parent)
      .map((n) => ({ n, k: dirVersionKey(n) }))
      .filter((x): x is { n: string; k: [number, number, number] } => x.k !== undefined)
      .sort(newestFirst)
      .map((v) => w.join(parent, v.n, ...leaf))
      .filter(isFile);
  const fnm = envValue(env, 'FNM_DIR') || (appData ? w.join(appData, 'fnm') : undefined);
  if (fnm) all.push(...versioned(w.join(fnm, 'node-versions'), 'installation', 'node.exe'));
  const volta = envValue(env, 'VOLTA_HOME') || (localAppData ? w.join(localAppData, 'Volta') : undefined);
  if (volta) all.push(...versioned(w.join(volta, 'tools', 'image', 'node'), 'node.exe'));
  const scoop = envValue(env, 'SCOOP') || (userProfile ? w.join(userProfile, 'scoop') : undefined);
  if (scoop) {
    const apps = w.join(scoop, 'apps');
    for (const app of listDir(apps).filter(isScoopNodeApp).sort()) all.push(...versioned(w.join(apps, app), 'node.exe'));
  }
  for (const raw of (envValue(env, 'PATH') ?? '').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    // 相対の項目（. など）は、どこから打ったかで指す先が変わるので見ない。
    if (dir === '' || !isFullWindowsPath(dir)) continue;
    const p = w.join(dir, 'node.exe');
    if (isFile(p)) all.push(p);
  }
  // Windows のパスは大文字小文字を区別しない。
  const seen = new Set<string>();
  return all.filter((p) => !seen.has(p.toLowerCase()) && seen.add(p.toLowerCase()));
}

/** ドライブから始まるか、UNC のパスか。相対のパスと、ドライブの無い \x は、どこから打ったかで指す先が変わる。 */
export const isFullWindowsPath = (p: string): boolean => /^([a-zA-Z]:[\\/]|[\\/]{2})/.test(p);

function readSettingsText(hangarHome: string): string | undefined {
  try {
    return fs.readFileSync(path.join(hangarHome, 'settings.json'), 'utf8');
  } catch {
    return undefined;
  }
}

function settingsNodePath(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  try {
    const v = JSON.parse(text) as { nodePath?: unknown };
    return typeof v.nodePath === 'string' && v.nodePath.trim() !== '' ? v.nodePath.trim() : undefined;
  } catch {
    return undefined;
  }
}

function readWant(dist: string): Want | string {
  const file = path.join(dist, 'manifest.json');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return `${file} がありません。アプリのファイルが壊れています。agent-hangar を再インストールしてください。`;
  }
  try {
    const m = JSON.parse(text) as { nodeApi?: unknown; nodeMin?: unknown; arch?: unknown };
    if (typeof m.nodeApi === 'number' && typeof m.nodeMin === 'string' && typeof m.arch === 'string') return { napi: m.nodeApi, min: m.nodeMin, arch: m.arch };
  } catch {
    // 下の案内へ進む。
  }
  return `${file} から Node のバージョンとアーキテクチャを読み取れません。アプリのファイルが壊れています。agent-hangar を再インストールしてください。`;
}

/**
 * dist は束の根（この入口のディレクトリ）。
 * 走っている Node が合えばそのまま cli.mjs を動かす。
 * 合わなければ、合う Node を探して、同じ引数でこの入口を渡し直す。
 */
export async function run(dist: string, argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const want = readWant(dist);
  if (typeof want === 'string') {
    process.stderr.write(want + '\n');
    process.exitCode = 1;
    return;
  }
  const mine: Probed = { version: process.versions.node, napi: Number(process.versions.napi ?? 0), arch: process.arch };
  // 渡し直された側は、探した側が確かめた Node なので、もう一度は確かめない。輪になるのを避けるためでもある。
  // 印は読んだらすぐ消す。残すと cli.mjs から、hangar start が起動するサーバ、tmux、ペインの中の hangar まで到達し、
  // ペインの中の hangar が版の確かめを飛ばして、PATH の先頭の Node で cli.mjs を直に読む。
  const launched = env.HANGAR_LAUNCHED === '1';
  delete env.HANGAR_LAUNCHED;
  delete process.env.HANGAR_LAUNCHED;
  if (launched || nodeFit(mine, want) === 'ok') {
    // 同梱した UI の場所を、束の中から渡す。hangar start が子として起動する server.mjs もこの値を継ぐ。
    process.env.HANGAR_UI_DIST = path.join(dist, 'ui');
    await import(pathToFileURL(path.join(dist, 'cli.mjs')).href);
    return;
  }
  const home = env.HANGAR_HOME || path.join(os.homedir(), '.agent-hangar');
  const settingsText = readSettingsText(home);
  const candidates = windowsNodeCandidates(
    env,
    settingsNodePath(settingsText),
    (d) => {
      try {
        return fs.readdirSync(d);
      } catch {
        return [];
      }
    },
    (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false,
  );
  // いま動いている Node は、もう答えが分かっているので再起動しない。
  const self = process.execPath.toLowerCase();
  // 絶対パスでない候補（名前だけの nodePath など）は起動しない。起動すると PATH から引かれ、Rust 側（node.rs）が使う Node と食い違う。
  const { node: found, tried } = chooseNode(candidates, want, (c) => (!isFullWindowsPath(c) && !path.isAbsolute(c) ? 'missing' : c.toLowerCase() === self ? mine : probeNode(c)));
  if (found) {
    const r = spawnSync(found, [path.join(dist, 'launch-cli.mjs'), ...argv], { stdio: 'inherit', env: { ...env, HANGAR_LAUNCHED: '1' }, windowsHide: true });
    process.exitCode = r.status ?? 1;
    return;
  }
  // OS の言語は、地域の書式（Intl の既定の locale）ではなく表示言語で読む。
  const lang = cliLanguage(settingsText);
  process.stderr.write(describeNotFound(want, { path: process.execPath, result: mine }, tried, path.join(home, 'settings.json'), lang));
  process.exitCode = 1;
}
