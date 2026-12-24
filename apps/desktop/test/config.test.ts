import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SERVER_DROPPED_ENV } from '../../../packages/server/src/launch/env.ts';
import { COMPAT_VERSION } from '../../../packages/shared/src/compat.ts';
import { LANGUAGES } from '../../../packages/shared/src/i18n/language.ts';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => fs.readFileSync(path.join(app, p), 'utf8');

// Tauri は tauri.windows.conf.json を、Windows のビルドのときだけ tauri.conf.json に重ねる（JSON merge patch。配列は丸ごと置き換わる）。
// macOS の配布（.app だけ）を変えずに、Windows の配布物を NSIS の 1 本に決めるための置き場である（段 6 の 6-8）。
describe('tauri.windows.conf.json', () => {
  const win = JSON.parse(read('src-tauri/tauri.windows.conf.json'));
  it('配布物は NSIS の 1 本で、管理者権限を要らないユーザー単位のインストールにする', () => {
    expect(win.bundle.targets).toEqual(['nsis']);
    expect(win.bundle.windows.nsis.installMode).toBe('currentUser');
    // 署名はしない（利用者の決定）。署名の設定が紛れ込んで、鍵の無い CI を落とさないようにする。
    expect(win.bundle.windows.certificateThumbprint).toBeUndefined();
    expect(win.bundle.windows.signCommand).toBeUndefined();
    expect(win.bundle.createUpdaterArtifacts).toBeUndefined();
  });
  it('macOS の設定を変えない（.app だけ、重ねるのは Windows のビルドのときだけ）', () => {
    const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
    expect(conf.bundle.targets).toEqual(['app']);
    expect(conf.bundle.windows).toBeUndefined();
    // 重ねる側が、読み込み画面や同梱サーバのディレクトリまで書き換えていない。重ねるのは配布物とウィンドウの装飾だけである。
    expect(Object.keys(win).sort()).toEqual(['$schema', 'app', 'bundle']);
    expect(Object.keys(win.app)).toEqual(['windows']);
    expect(Object.keys(win.bundle).sort()).toEqual(['targets', 'windows']);
    // macOS のウィンドウは、信号の 3 点をヘッダに重ねる装飾のまま。
    expect(conf.app.windows[0]).toMatchObject({ titleBarStyle: 'Overlay', hiddenTitle: true, trafficLightPosition: { x: 11, y: 24 } });
  });
  // titleBarStyle、hiddenTitle、trafficLightPosition は macOS の装飾である。Windows では標準の枠（タイトルバーと閉じるなどのボタン）にする。
  // 配列は丸ごと置き換わるので、ウィンドウの名前と大きさは tauri.conf.json のコピーを持つ。片方だけ変えるとここが落ちる。
  it('Windows のウィンドウは標準の枠にし、名前と大きさは macOS のウィンドウと同じにする', () => {
    const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
    expect(win.app.windows).toHaveLength(1);
    const { titleBarStyle, hiddenTitle, trafficLightPosition, ...shared } = conf.app.windows[0];
    expect([titleBarStyle, hiddenTitle, trafficLightPosition]).not.toContain(undefined);
    expect(win.app.windows[0]).toEqual({ ...shared, decorations: true });
  });
});

// Rust 側は起動のたびに、トーストのための登録（AppUserModelId と COM の口の CLSID）と絵（notify-icon.png）を利用者の領域へ書く（notify.rs の mod toast）。
// アンインストールで消さないと、消したあとも登録が残る。消す側（NSIS のフック）の値が、書く側の定数と食い違わないことを見る。
describe('NSIS のアンインストールの後片付け', () => {
  const win = JSON.parse(read('src-tauri/tauri.windows.conf.json'));
  const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
  const hooksPath = win.bundle.windows.nsis.installerHooks as string;
  /** NSIS_HOOK_POSTUNINSTALL の本体（macro と macroend の間）。 */
  const body = () => {
    const m = /!macro NSIS_HOOK_POSTUNINSTALL\r?\n([\s\S]*?)!macroend/.exec(read(path.join('src-tauri', hooksPath)));
    expect(m, 'NSIS_HOOK_POSTUNINSTALL が見つかりません').not.toBeNull();
    return m![1]!;
  };
  /** notify.rs の定数。`0x1ce6ab2a_d79d_49f4_88b0_5a9e624a75e4` を `{1CE6AB2A-D79D-49F4-88B0-5A9E624A75E4}` にする。 */
  const clsid = () => {
    const m = /ACTIVATOR_CLSID: u128 = 0x([0-9a-f_]+);/.exec(read('src-tauri/src/notify.rs'));
    expect(m, 'ACTIVATOR_CLSID が見つかりません').not.toBeNull();
    const h = m![1]!.replaceAll('_', '').toUpperCase();
    return `{${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}}`;
  };
  it('設定がフックの .nsh を指し、実在する', () => {
    expect(hooksPath).toBeTruthy();
    expect(fs.existsSync(path.join(app, 'src-tauri', hooksPath))).toBe(true);
  });
  it('AppUserModelId の登録を、書く側と同じ名前（identifier）で消す', () => {
    expect(body()).toContain(`DeleteRegKey HKCU "Software\\Classes\\AppUserModelId\\${conf.identifier}"`);
  });
  it('COM の口の CLSID の登録を、書く側の定数と同じ値で消す', () => {
    expect(body()).toContain(`DeleteRegKey HKCU "Software\\Classes\\CLSID\\${clsid()}"`);
  });
  // 通知センターに残ったトーストは、アプリを消しても残る（Windows の実機で、消して入れ直した後も前の版のトーストが並んでいた）。
  // 登録を消す前に、同じ名前（identifier）の履歴を PowerShell で消す。
  it('登録を消す前に、通知センターに残ったトーストを同じ名前（identifier）で消す', () => {
    const b = body();
    const clear = b.indexOf('${HANGAR_TOAST_CLEAR_PS}');
    expect(clear).toBeGreaterThan(-1);
    expect(clear).toBeLessThan(b.indexOf('DeleteRegKey'));
    const m = /^!define HANGAR_TOAST_CLEAR_PS "([^"]*)"\r?$/m.exec(read(path.join('src-tauri', hooksPath)));
    expect(m, 'HANGAR_TOAST_CLEAR_PS が見つかりません').not.toBeNull();
    expect(m![1]).toContain(`::History.Clear('${conf.identifier}')`);
  });
  // 常駐の「ログイン時に起動」は、HKCU の Run に値を書く（resident.rs の LOGIN_ITEM_NAME が値の名前）。消し忘れると、消したアプリを起こそうとし続ける。
  it('ログイン項目（Run の値）を、書く側と同じ名前で消す。フックは ASCII だけ', () => {
    const name = /LOGIN_ITEM_NAME: &str = "([^"]+)";/.exec(read('src-tauri/src/resident.rs'))?.[1];
    expect(name).toBeTruthy();
    const b = body();
    expect(b).toContain(`DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${name}"`);
    expect(b).toContain(`DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run" "${name}"`);
    // Run の鍵ごと消すと、ほかのアプリの項目まで消える。
    expect(b).not.toMatch(/DeleteRegKey[^\r\n]*CurrentVersion\\Run/);
    // eslint-disable-next-line no-control-regex
    expect(/^[\x00-\x7f]*$/.test(read(path.join('src-tauri', hooksPath)))).toBe(true);
  });
  it('トーストの絵だけを消し、利用者のデータ（~\\.agent-hangar の DB など）は消さない', () => {
    const b = body();
    expect(b).toContain('Delete "$PROFILE\\.agent-hangar\\notify-icon.png"');
    // RMDir は同梱サーバのディレクトリと $INSTDIR だけに使う（nsis-cleanup.test.ts）。利用者のホームには向けない。
    expect(b).not.toMatch(/RMDir[^\r\n]*\$PROFILE/i);
    expect(b).not.toMatch(/Delete\s+"[^"]*\*/);
    expect(b).not.toMatch(/\.db/);
  });
});

// tauri.macos.conf.json も同じく、macOS のビルドのときだけ重なる。オブジェクトは鍵ごとにまざる。
// 補助 hangar-voice（apps/voice-mac）は Mac でしか動かないので、Mac の .app の Resources/voice にだけ入れる。
describe('tauri.macos.conf.json', () => {
  const mac = JSON.parse(read('src-tauri/tauri.macos.conf.json'));
  const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
  it('補助の束を voice/ に足す。同梱サーバのディレクトリは共通の設定に残し、Windows には足さない', () => {
    expect(mac.bundle.resources).toEqual({ '../voice-dist': 'voice' });
    expect(conf.bundle.resources['../voice-dist']).toBeUndefined();
    expect(JSON.parse(read('src-tauri/tauri.windows.conf.json')).bundle.resources).toBeUndefined();
  });
  it('build の前に、同梱サーバに続けて補助の束を作る', () => {
    expect(mac.build.beforeBuildCommand).toBe(`${conf.build.beforeBuildCommand} && npm run build-voice`);
    expect(JSON.parse(read('package.json')).scripts['build-voice']).toBe('bash scripts/build-voice.sh');
  });
});

describe('tauri.conf.json', () => {
  const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
  it('hangar スキームを登録し、同梱サーバを server/ に置き、読み込み画面から始める', () => {
    expect(conf.plugins['deep-link'].desktop.schemes).toEqual(['hangar']);
    expect(conf.bundle.resources).toEqual({ '../server-dist': 'server' });
    expect(conf.bundle.targets).toEqual(['app']);
    expect(conf.identifier).toBe('dev.agent-hangar.hangar');
    expect(conf.build.frontendDist).toBe('../loading');
    expect(fs.existsSync(path.join(app, 'src-tauri', conf.build.frontendDist, 'index.html'))).toBe(true);
    expect(conf.app.windows[0]).toMatchObject({ label: 'main', title: 'Hangar', width: 1400, height: 900, titleBarStyle: 'Overlay', hiddenTitle: true });
  });
  // 入力待ちの通知は、ページが WebSocket で受けてRust 側の notify_waiting を呼ぶ。
  // WKWebView はウィンドウが隠れると既定でページを止める（suspend）ので、最小化している間に入力待ちを受けても通知を呼べない。
  // throttle は止めずに絞るだけで、電池への響きは disabled より小さい。効くのは macOS 14 から（wry の with_background_throttling）。
  // Windows の WebView2 には効かない。ページが Web Lock を握って凍らないようにする（packages/ui/src/runtime/notifier.ts の holdPageAwake）。
  it('ウィンドウが隠れてもページを止めず、絞るだけにする（macOS の入力待ちの通知のため）', () => {
    expect(conf.app.windows[0].backgroundThrottling).toBe('throttle');
  });
  // csp を null にしてあるのは、ウィンドウが読み込み画面から離れたあとはサーバ自身の
  // Content-Security-Policy だけが効く形にするためである。
  // Tauri の csp は、frontendDist として配る読み込み画面にしか付かない。
  // ここに値を入れると、サーバが配るヘッダと二重になり、どちらが効くのかが読めなくなる。
  // UI に対する制限は packages/server/src/http の CSP が正本で、そこだけを直せばよい。
  it('csp は null にして、サーバ自身のヘッダだけを効かせる', () => {
    expect(conf.app.security.csp).toBe(null);
  });
  // icon に並べたファイルが欠けていると、bundle の途中で初めて落ちる。
  // 生成物ではなくリポジトリに置くファイルなので、ここで実在を見ておく。
  it('icon に並ぶファイルが実在する', () => {
    expect(conf.bundle.icon.length).toBeGreaterThan(0);
    for (const rel of conf.bundle.icon) {
      expect(fs.existsSync(path.join(app, 'src-tauri', rel)), rel).toBe(true);
    }
  });
  it('版は package.json と Cargo.toml と一致する', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(conf.version).toBe(pkg.version);
    // 部分一致だと依存の version 行にも当たるので、[package] の version だけを取り出して見る。
    const cargo = read('src-tauri/Cargo.toml');
    const section = cargo.split(/^\[/m).find((s) => s.startsWith('package]'));
    expect(section, '[package] が見つかりません').toBeDefined();
    expect(/^version = "(.+)"$/m.exec(section!)?.[1]).toBe(pkg.version);
  });
  // wry は、カスタムプロトコルの応答（ページが呼んだ async の command の返事）を objc2::exception::catch で包み、
  // ページが移った後の「もう止まった要求」への返事で出る NSException を受ける。
  // panic = "abort" だと、この catch は例外を受けられず、Rust 側が「panic in a function that cannot unwind」で落ちる（CI の起動確認で揺れた）。
  it('release のRust 側は panic を unwind にする（wry が ObjC の例外を受けられるように）', () => {
    const cargo = read('src-tauri/Cargo.toml');
    const section = cargo.split(/^\[/m).find((s) => s.startsWith('profile.release]'));
    expect(section, '[profile.release] が見つかりません').toBeDefined();
    expect(/^panic = "(.+)"$/m.exec(section!)?.[1] ?? 'unwind').toBe('unwind');
  });
  // proc-macro と build スクリプトは build-override の設定で作られる。
  // Xcode の strip は、配備先 13.0（tauri の minimumSystemVersion）の dylib の LINKEDIT を崩し、dyld が「mis-aligned LINKEDIT string pool」で断る。
  // rustc は proc-macro を読めずに E0463（can't find crate）を出すので、作り直す新しいディレクトリでだけ build が落ちる。
  it('release でも proc-macro と build スクリプトは strip しない（Xcode の strip が dylib を壊すため）', () => {
    const cargo = read('src-tauri/Cargo.toml');
    const release = cargo.split(/^\[/m).find((s) => s.startsWith('profile.release]'));
    expect(/^strip = (.+)$/m.exec(release!)?.[1]).toBe('true');
    const override = cargo.split(/^\[/m).find((s) => s.startsWith('profile.release.build-override]'));
    expect(override, '[profile.release.build-override] が見つかりません').toBeDefined();
    expect(/^strip = (.+)$/m.exec(override!)?.[1]).toBe('false');
  });
  // 自動更新（段 5-4）。マニフェストは GitHub の Release の最新から引き、更新物は minisign の公開鍵で確かめる。
  // 公開鍵は本物の鍵のもので、秘密鍵は CI の secret だけにある。
  it('updater は Release の最新のマニフェストを https で引き、公開鍵で更新物を確かめる', () => {
    const u = conf.plugins.updater;
    expect(u.endpoints).toEqual(['https://github.com/gaku1023/agent-hangar/releases/latest/download/latest.json']);
    expect(typeof u.pubkey).toBe('string');
    // tauri signer generate の公開鍵は、minisign の公開鍵のファイルを base64 にしたものである。
    expect(Buffer.from(u.pubkey, 'base64').toString('utf8')).toMatch(/^untrusted comment: minisign public key: [0-9A-F]{16}\nRW[A-Za-z0-9+/=]+\n$/);
    expect(u.windows).toEqual({ installMode: 'passive' });
    // 危ない緩めは入れない。
    expect(u.dangerousInsecureTransportProtocol).toBeUndefined();
    expect(u.dangerousAcceptInvalidCerts).toBeUndefined();
    expect(u.allowDowngrades).toBeUndefined();
  });
  // 更新物の署名には秘密鍵が要る。build は npm の script や依存のコードを走らせるので、鍵を持たせない。
  // tauri build の更新物の作成（createUpdaterArtifacts）は鍵が無いと落ちるので、どの build でも入れない。
  // 更新物とその署名は、release.yml が build の後で作る（macOS は署名済みの .app を詰め直して signer sign、Windows はインストーラに signer sign）。
  it('更新物の作成（createUpdaterArtifacts）はどの build にも入れず、署名は build の後で付ける', () => {
    expect(conf.bundle.createUpdaterArtifacts).toBeUndefined();
    expect(fs.existsSync(path.join(app, 'src-tauri/tauri.updater.conf.json'))).toBe(false);
    const release = fs.readFileSync(path.resolve(app, '../../.github/workflows/release.yml'), 'utf8');
    const action = fs.readFileSync(path.resolve(app, '../../.github/actions/windows-installer/action.yml'), 'utf8');
    for (const text of [release, action]) {
      expect(text).not.toContain('tauri.updater.conf.json');
      expect(text).not.toContain('createUpdaterArtifacts');
    }
    expect(release).toContain('repack-updater-macos.sh pack');
    expect(action).toContain('signer sign');
    expect(release).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY');
    expect(release).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD');
    expect(release).toContain('latest.json');
  });
});

// Rust 側が resource_dir（Windows では \\?\ 付き）から作ったパスで Node を起動する経路は、同梱の hangar.cmd では通らない。
// 0.2.0-rc.1 はこの経路で起動しなかったので、入れたアプリ本体そのものを起動して /health が応えるまで見る段を外さない。
describe('Windows のインストーラの action', () => {
  const action = fs.readFileSync(path.resolve(app, '../../.github/actions/windows-installer/action.yml'), 'utf8');
  it('入れたアプリ本体を起動し、同梱のサーバが /health に応えるまで待ってから止める', () => {
    expect(action).toContain('$health = "http://127.0.0.1:$port/health"');
    // 既定は 4177。CI の手元の leg だけ HANGAR_PROBE_PORT で変える（release は変数を渡さない）。
    expect(action).toContain('$port = if ($env:HANGAR_PROBE_PORT) { [int]$env:HANGAR_PROBE_PORT } else { 4177 }');
    expect(action).toMatch(/\$app = Start-Process -FilePath \$exe\.FullName -PassThru/);
    expect(action).toContain('Stop-Process -Id $app.Id -Force');
    // 止めるのはアンインストールの前でなければならない（動いているRust 側の exe は消せない）。
    expect(action.indexOf('Stop-Process -Id $app.Id')).toBeLessThan(action.indexOf("'uninstall.exe') -ArgumentList"));
  });
  // Rust 側は Node を公式の入れ先から PATH より先に探すので、放っておくとランナーに初めから入っている Node を使う。
  // その版が 22.20 より古いと、verbatim のパスで落ちる回帰をこの段では捕まえられない。
  // 一時のホームの settings.json の nodePath で setup-node の Node を指し、Rust 側が使った版を確かめる。
  it('Rust 側には一時のホームで setup-node の Node を使わせ、その版が 22.20 以上であることを確かめる', () => {
    expect(action).toContain('$env:HANGAR_HOME = $tmpHome');
    expect(action).toMatch(/nodePath = \$node/);
    expect(action).toContain("[version]'22.20.0'");
    // 確かめるのはRust 側が実際に使った Node で、desktop.log の起動の行から読む。
    expect(action).toContain(String.raw`'\[desktop\] node (.+) server '`);
    // 一時のホームはアプリ本体を起動する前に作り、起動したあとは元に戻す。
    expect(action.indexOf('$env:HANGAR_HOME = $tmpHome')).toBeLessThan(action.indexOf('$app = Start-Process'));
    expect(action.indexOf('Remove-Item Env:HANGAR_HOME')).toBeGreaterThan(action.indexOf('$app = Start-Process'));
  });
});

// 更新は前の版にしか無いファイル（名前に指紋の付いた UI の assets）を消さず、アンインストーラは今の版のファイルだけを消していた。
// 古い名前の偽のファイルを置いてから入れ直すと消えていることと、消したあとに $INSTDIR に何も残らないことを見る。
describe('Windows のインストーラの action の、入れ直しと消し切り', () => {
  const action = fs.readFileSync(path.resolve(app, '../../.github/actions/windows-installer/action.yml'), 'utf8');
  const at = (s: string) => {
    const i = action.indexOf(s);
    expect(i, s).toBeGreaterThanOrEqual(0);
    return i;
  };
  it('アプリ本体を止めたあと、古い名前の偽の assets を置いてから入れ直し、偽のものが消えて本物が残ることを見る', () => {
    const stop = at('Stop-Process -Id $app.Id');
    const fake = at('$stale = @(');
    const reinstall = at("$p2 = Start-Process -FilePath (Resolve-Path $env:SETUP).Path -ArgumentList '/S' -Wait -PassThru");
    const gone = at('入れ直しても古い名前のファイルが残っている');
    const kept = at('入れ直したら同梱のファイルが無くなった');
    expect(stop).toBeLessThan(fake);
    expect(fake).toBeLessThan(reinstall);
    expect(reinstall).toBeLessThan(gone);
    expect(reinstall).toBeLessThan(kept);
    expect(action).toMatch(/server\\ui\\assets\\index-[A-Za-z0-9_-]+\.js/);
    expect(action).toMatch(/server\\ui\\assets\\index-[A-Za-z0-9_-]+\.css/);
  });
  it('消す前にもう一度偽のものを置き、消したあとの $INSTDIR にはアンインストーラのほか何も残らないことを見る', () => {
    const reinstall = at("$p2 = Start-Process");
    const refake = action.indexOf('$stale | ForEach-Object', reinstall + 1);
    const uninstall = at("'uninstall.exe') -ArgumentList");
    const left = at('アンインストール後に $INSTDIR に残っている');
    expect(refake).toBeGreaterThan(reinstall);
    expect(refake).toBeLessThan(uninstall);
    expect(left).toBeGreaterThan(uninstall);
    // _?= で動かした消す側は自分（uninstall.exe）を消せないので、それだけは残ってよい。
    expect(action).toContain("$rest = @(Get-ChildItem $dir -Force -Recurse | Where-Object { $_.Name -ne 'uninstall.exe' })");
  });
});

// 自動更新は %TEMP% の <アプリ名>-<版>-updater-* にインストーラを残す。Rust 側は起動のたびに、今の版より新しくないものを片付ける（tempclean.rs）。
describe('更新の残りの片付け', () => {
  it('Rust 側の setup から、片付けを 1 行で呼ぶ', () => {
    const lib = read('src-tauri/src/lib.rs');
    const setup = lib.slice(lib.indexOf('.setup(|app| {'), lib.indexOf('.build(tauri::generate_context!())'));
    expect(setup).toContain('tempclean::sweep_in_background(app.package_info(), log);');
  });
  // updater のディレクトリの名前は、アプリの名前（productName）から始まる。Rust 側の package_info().name も productName である。
  it('updater のディレクトリの名前の頭（productName）は Hangar', () => {
    expect(JSON.parse(read('src-tauri/tauri.conf.json')).productName).toBe('Hangar');
  });
});

describe('Info.plist', () => {
  it('iTerm2 の AppleScript 用の説明文を持つ', () => {
    expect(read('src-tauri/Info.plist')).toContain('NSAppleEventsUsageDescription');
  });
  // hangar スキームの登録は tauri.conf.json の deep-link から CLI が作る。
  // ここに手で書くと、併合された Info.plist に CFBundleURLTypes が二つ並ぶ。
  it('CFBundleURLTypes は手で書かない。deep-link の設定から生成される', () => {
    expect(read('src-tauri/Info.plist')).not.toContain('CFBundleURLTypes');
  });
});

describe('読み込み画面', () => {
  it('status 要素を持ち、常にライトで描く', () => {
    const html = read('loading/index.html');
    expect(html).toContain('id="status"');
    expect(html).not.toContain('prefers-color-scheme');
    expect(html).toContain('color-scheme" content="light"');
    expect(html).toContain('<title>Hangar</title>');
    expect(html).toContain('src="logo.svg"');
    expect(html).toContain('<img id="logo" src="logo.svg"');
    expect(html).toContain('<script type="module" src="boot.js"></script>');
  });
  // ロゴは 128px（2026-09-30 に 96 / 128 / 160 / 200px を試作で比べて決めた）。
  // 読み込みが済むまでの静止画と、動き始めてからの絵を同じ大きさにし、差し替わるときに跳ねないようにする。
  it('起動画面のロゴは、静止画も動く絵も 128px にする', () => {
    expect(read('loading/index.html')).toContain('<img id="logo" src="logo.svg" width="128" height="128" alt="" />');
    const js = read('loading/boot.js');
    expect(js).toContain("svg.setAttribute('width', String(LOGO));");
    expect(js).toContain("svg.setAttribute('height', String(LOGO));");
    expect(js).toContain('const LOGO = 128;');
  });
  // ロゴの中心をウィンドウの中心に置く。名前と文は流れから外してロゴの下に下げる。
  // 失敗は 1 枚のカード（#fail）で出し、そのとき読み込みの絵（main）ごと退ける。
  it('起動画面は、ロゴだけで真ん中を決め、名前と文をその下に下げる', () => {
    const html = read('loading/index.html');
    expect(html).toMatch(/<main>\s*<img id="logo"[^>]*>\s*<div class="caption">\s*<h1>Hangar<\/h1>\s*<p id="status">/);
    expect(html).toContain('.caption { position: absolute; top: 100%;');
    expect(html).not.toContain("main:has(#status[data-level='error'])");
    expect(html).not.toMatch(/main \{[^}]*white-space/);
  });
  // macOS のウィンドウの左上には信号の 3 点が重なる。失敗のカードのロゴは、UI のヘッダーの左の空き（--lights-end）と同じだけ右に置く。
  // Windows のウィンドウは標準の枠で、ウィンドウの中に信号は無い。Rust 側は印を付けないので、UI の既定（--head-lead、16px）と同じ位置から始める。
  it('失敗のカードのロゴは、macOS のTauri アプリの中では信号の 3 点の右（--lights-end）から、それ以外では 16px から始める', () => {
    const tokens = fs.readFileSync(path.resolve(app, '../../packages/ui/src/styles/tokens.css'), 'utf8');
    const lights = tokens.match(/--lights-end: (\d+)px;/)?.[1];
    expect(lights).toBeDefined();
    const html = read('loading/index.html');
    expect(html).toContain('.fail-brand { position: fixed; left: 16px;');
    expect(html).toContain(`[data-shell='desktop'] .fail-brand { left: ${lights}px; }`);
  });
  // 日本語の Windows の既定の等幅（MS ゴシックなど）は、\ を ¥ の字形で描く。パスやコマンドが ¥ に見えないよう、
  // \ を正しく描く等幅のフォント（macOS の ui-monospace、SF Mono、Menlo、Windows の Cascadia Mono、Consolas）を先に並べる。
  it('起動画面の等幅の欄は、\\ を正しく描くフォントを先頭に並べ、総称の monospace は最後に置く', () => {
    const html = read('loading/index.html');
    const fonts = [...html.matchAll(/font:[^;]*monospace;/g)].map((m) => m[0]);
    expect(fonts.length).toBeGreaterThanOrEqual(2);
    // 大きさ（と行の高さ）のすぐ後が、決めた並びになっている。
    for (const f of fonts) expect(f).toMatch(/^font: [\d.]+px(\/[\d.]+)? ui-monospace, 'SF Mono', Menlo, 'Cascadia Mono', Consolas, monospace;$/);
    expect(html).not.toContain('JetBrains Mono');
  });
  // 起動画面は Inter を読み込まないので、本文とボタンの欧文は、日本語の書体（Windows では既定のゴシック）で描かれていた。
  // 日本語の書体は \ を ¥ の字形で描くので、Windows の UI の書体（Segoe UI）を日本語の書体より先に置く。
  // Segoe UI は macOS に無いので、macOS の見た目は変わらない。日本語の字は Segoe UI に無いので、これまでどおり後ろの書体で描く。
  it('起動画面の本文とボタンの書体は、日本語の書体より先に Segoe UI を置く', () => {
    const html = read('loading/index.html');
    const fonts = [...html.matchAll(/font:[^;]*sans-serif;/g)].map((m) => m[0]);
    expect(fonts.length).toBeGreaterThanOrEqual(3);
    for (const f of fonts) expect(f).toMatch(/ 'Inter Variable', 'Segoe UI', 'Hiragino Sans', sans-serif;$/);
    expect(html.match(/'Hiragino Sans'/g)).toHaveLength(fonts.length);
  });
  // 命令の欄は、画面で末尾が … で切れていた（Windows の長い PowerShell の命令、2026-10-11）。折り返して全文を見せる。
  it('失敗のカードの命令の欄は、切らずに折り返して全文を見せる', () => {
    const html = read('loading/index.html');
    const rule = html.match(/\.fail-cmd code \{[^}]*\}/)?.[0];
    expect(rule).toBeDefined();
    expect(rule).not.toContain('nowrap');
    expect(rule).not.toContain('ellipsis');
    expect(rule).toContain('white-space: pre-wrap');
    expect(rule).toContain('overflow-wrap: anywhere');
  });
  // カードの操作の並びは Tab の順（命令のコピー、詳細を開く、詳細、全文をコピー、ログを開く、もう一度試す）で、DOM もこの順に置く。
  // Node が無いときのカードは、もう一度試すを命令のすぐ下の位置（fail-primary）へ移す（boot.js）。
  it('失敗のカードの操作は、DOM を Tab の順に置く', () => {
    const html = read('loading/index.html');
    const tag = (id: string) => (id === 'fail-detail' ? 'pre' : id === 'fail-primary' ? 'div' : 'button');
    const at = ['fail-command-copy', 'fail-primary', 'fail-detail-toggle', 'fail-detail', 'fail-copy-all', 'boot-log', 'boot-retry'].map((id) => html.indexOf(`<${tag(id)} id="${id}"`));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
  // Rust 側は準備ができたら合図の口を呼び、光が満ち切るまで待ってから画面を移す。
  // 口の名前が食い違うと合図が打たれず、長さが食い違うと光が満ちる途中で画面が替わる。
  it('Rust 側が呼ぶ合図の口（__hangarBootFinish）を、起動画面が持つ', () => {
    const rust = read('src-tauri/src/lib.rs').match(/const BOOT_FINISH_JS: &str = "([^"]+)";/)?.[1];
    expect(rust).toBe('window.__hangarBootFinish && window.__hangarBootFinish()');
    expect(read('loading/boot.js')).toContain('window.__hangarBootFinish = ');
  });
  // Rust 側は索引づけが済むまで起動画面に残り、その進み具合を渡す。口の名前が食い違うと、件数が出ないまま待たされる。
  it('Rust 側が進み具合を渡す口（__hangarBootProgress）を、起動画面が持つ', () => {
    expect(read('src-tauri/src/lib.rs')).toContain('"window.__hangarBootProgress && window.__hangarBootProgress({{');
    expect(read('loading/boot.js')).toContain('window.__hangarBootProgress = ');
  });
  // Rust 側は起動の失敗を、種類と数だけ決まった式で渡す。口の名前が食い違うと、カードが出ないまま読み込み中の絵が残る。
  it('Rust 側が失敗を渡す口（__hangarBootFail）を、起動画面が持つ', () => {
    expect(read('src-tauri/src/bootfail.rs')).toContain('"window.__hangarBootFail && window.__hangarBootFail({})"');
    expect(read('loading/boot.js')).toContain('window.__hangarBootFail = ');
  });
  // Rust 側は起動に失敗したとき 1 度だけ自分で更新を確かめ、見つけた版を決まった式で渡す。口の名前が食い違うと、カードに新しい版が出ない。
  it('Rust 側が見つけた更新を渡す口（__hangarBootUpdate）を、起動画面が持つ', () => {
    expect(read('src-tauri/src/lib.rs')).toContain('"window.__hangarBootUpdate && window.__hangarBootUpdate({})"');
    expect(read('loading/boot.js')).toContain('window.__hangarBootUpdate = ');
  });
  // カードの種類は、Rust 側（bootfail.rs の KINDS）とページの表（boot-fail.js の FAIL_KINDS）と、サーバが書く 4 種類（bootError.ts）で揃える。
  it('失敗の種類は、Rust 側とページの表で同じ並びで、サーバが書く種類はその部分になる', async () => {
    const rust = [...(read('src-tauri/src/bootfail.rs').match(/pub const KINDS: &\[&str\] = &\[([^\]]*)\]/)?.[1] ?? '').matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
    const page = (await import(pathToFileURL(path.join(app, 'loading', 'boot-fail.js')).href)) as { FAIL_KINDS: string[] };
    expect(rust.length).toBeGreaterThan(0);
    expect(rust).toEqual(page.FAIL_KINDS);
    const serverSource = fs.readFileSync(path.resolve(app, '../../packages/server/src/boot/bootError.ts'), 'utf8');
    const written = [...(serverSource.match(/export type BootErrorKind = ([^;]+);/)?.[1] ?? '').matchAll(/'([a-z-]+)'/g)].map((m) => m[1]!);
    expect(written).toHaveLength(4);
    for (const k of written) expect(page.FAIL_KINDS).toContain(k);
    // サーバが書かない 6 種類は、Rust 側が決める。
    expect(page.FAIL_KINDS.filter((k) => !written.includes(k)).sort()).toEqual(['compat-mismatch', 'node-arch-mismatch', 'node-missing', 'node-unstable', 'node-version-mismatch', 'other']);
    // Rust 側が読むファイルの名前は、サーバが書く名前と同じ。
    const file = serverSource.match(/export const BOOT_ERROR_FILE = '([^']+)'/)?.[1];
    expect(file).toBeDefined();
    expect(read('src-tauri/src/bootfail.rs')).toContain(`pub const BOOT_ERROR_FILE: &str = "${file}";`);
  });
  // ページの言語は、設定の言語（shared の LANGUAGES）と同じで、先頭が既定である。
  it('失敗のカードの言語は、shared の LANGUAGES と同じ', async () => {
    const page = (await import(pathToFileURL(path.join(app, 'loading', 'boot-fail.js')).href)) as { LANGS: string[] };
    expect(page.LANGS).toEqual([...LANGUAGES]);
  });
  it('Rust 側が待つ長さ（lib.rs の BOOT_FINISH_MS）は、合図と光が満ちる長さ（boot-frames.js の FINISH_MS）と同じ', () => {
    const rust = read('src-tauri/src/lib.rs').match(/const BOOT_FINISH_MS: u64 = (\d+);/)?.[1];
    const js = read('loading/boot-frames.js').match(/export const FINISH_MS = (\d+);/)?.[1];
    expect(rust).toBeDefined();
    expect(rust).toBe(js);
  });
});

describe('capabilities', () => {
  const dir = path.join(app, 'src-tauri', 'capabilities');
  const cap = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  it('置くのは既定と、ウィンドウを動かすためと、入力待ちを知らせるためと、起動画面の操作と、UI から Rust 側に頼む操作と、フォルダの選択と、設定の同期の適用と、連携の書き込みと、承認ウィンドウと、更新と、クラウド同期の参加と解除と、ターミナルのリンクを開くことと、リカバリーキーのファイルへの保存と、常駐の設定の 14 だけ', () => {
    expect(fs.readdirSync(dir).sort()).toEqual(['approve.json', 'boot-screen.json', 'default.json', 'remote-cloud.json', 'remote-config-apply.json', 'remote-drag.json', 'remote-link.json', 'remote-notify.json', 'remote-pick-folder.json', 'remote-resident.json', 'remote-save-recovery-key.json', 'remote-setup.json', 'remote-shell.json', 'remote-update.json']);
  });
  // 利用者のファイルを書く承認は、Rust 側の承認ウィンドウ（approve）の、Rust 側に同梱したページだけが答えられる。
  // サーバのページ（main のウィンドウ、127.0.0.1:4177）に承認の命令を与えると、HTTP の API に穴が開いたとき、押されずに書かれうる（D9）。
  it('承認ウィンドウの 2 つの命令は、approve のウィンドウの同梱のページだけに与え、サーバのページには与えない', () => {
    const c = cap('approve.json');
    expect(c.windows).toEqual(['approve']);
    expect(c.remote).toBeUndefined();
    expect(c.permissions).toEqual(['allow-approve-view', 'allow-approve-answer']);
    for (const f of fs.readdirSync(dir).filter((f) => f !== 'approve.json')) {
      expect(JSON.stringify(cap(f)), f).not.toContain('allow-approve');
      expect(cap(f).windows, f).not.toContain('approve');
    }
  });
  it('UI の出どころには、連携の書き込みの 1 つだけを別に与える（書くかどうかは承認ウィンドウで決まる）', () => {
    const c = cap('remote-setup.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-setup-integration']);
  });
  it('Rust 側が受け取る連携の対象は、画面と CLI の対象（shared の setup.ts の SETUP_TARGETS）と同じ', () => {
    const rust = read('src-tauri/src/approve.rs').match(/pub const SETUP_TARGETS: \[&str; \d+\] = \[([^\]]*)\]/)?.[1] ?? '';
    const ts = fs.readFileSync(path.resolve(app, '../../packages/shared/src/setup.ts'), 'utf8').match(/export const SETUP_TARGETS = \[([^\]]*)\]/)?.[1] ?? '';
    const names = (s: string) => [...s.matchAll(/["']([a-z-]+)["']/g)].map((m) => m[1]);
    expect(names(rust)).toHaveLength(6);
    expect(names(rust)).toEqual(names(ts));
  });
  it('既定の権限は core:default のまま変えない', () => {
    expect(cap('default.json').permissions).toEqual(['core:default']);
    expect(cap('default.json').remote).toBeUndefined();
  });
  // UI はサーバ（127.0.0.1:4177）から読み込む。そこから呼べるRust 側の機能は、ウィンドウを動かす権限と、ダブルクリックで拡大する権限の 2 つだけにする。
  it('UI の出どころには、ウィンドウを動かす権限と、ダブルクリックで拡大する権限の 2 つだけ与える', () => {
    const c = cap('remote-drag.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['core:window:allow-start-dragging', 'core:window:allow-internal-toggle-maximize']);
  });
  // 入力待ちの知らせのために、通知を出す、もう待っていない通知を外す、通知の許可を求める、通知の許可の状態を読む、Dock のバッジに数を出す、Windows のタスクバーに数を出すの 6 つだけを足す。
  it('UI の出どころには、入力待ちの通知と Dock・タスクバーのバッジの 7 つだけ与える', () => {
    const c = cap('remote-notify.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-notify-waiting', 'allow-notify-prune', 'allow-notify-feed', 'allow-notify-request', 'allow-notify-status', 'core:window:allow-set-badge-count', 'allow-set-taskbar-badge']);
  });
  // 常駐の設定は、ページ（設定の「全般」）が読み書きし、入力待ちの一覧をトレイへ渡す。ウィンドウを隠す、トレイ、ログイン項目の登録はRust 側の中だけで行い、ページには権限を与えない。
  it('UI の出どころには、常駐の設定と入力待ちの一覧の 3 つだけを別に与える', () => {
    const c = cap('remote-resident.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-resident-get', 'allow-resident-set', 'allow-resident-waiting']);
    for (const f of fs.readdirSync(dir)) expect(JSON.stringify(cap(f)), f).not.toContain('autostart');
    const build = read('src-tauri/build.rs');
    const lib = read('src-tauri/src/lib.rs');
    for (const cmd of ['resident_get', 'resident_set', 'resident_waiting']) {
      expect(build).toContain(`"${cmd}"`);
      expect(lib).toMatch(new RegExp(`generate_handler!\\[[^\\]]*\\b${cmd}\\b`));
    }
  });
  it('ログイン項目の引数と名前は、Rust 側の定数と同じで、macOS は LaunchAgent で登録する', () => {
    const r = read('src-tauri/src/resident.rs');
    expect(r).toContain('HIDDEN_ARG: &str = "--hidden"');
    expect(r).toContain('FILE: &str = "shell.json"');
    const lib = read('src-tauri/src/lib.rs');
    expect(lib).toContain('MacosLauncher::LaunchAgent');
    expect(lib).toContain('.args([resident::HIDDEN_ARG])');
  });
  // 権限の出どころのポートと、Rust 側がサーバを立てるポートは別のファイルにある。片方だけ変えると、ヘッダを掴んでもウィンドウが動かなくなる。
  it('権限の出どころのポートは、Rust 側がサーバを立てるポート（server.rs の PORT）と同じ', () => {
    const port = read('src-tauri/src/server.rs').match(/pub const PORT: u16 = (\d+);/)?.[1];
    expect(port).toBeDefined();
    expect(cap('remote-drag.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-notify.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-shell.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-pick-folder.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-config-apply.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-update.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-setup.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-cloud.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-link.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
    expect(cap('remote-resident.json').remote.urls).toEqual([`http://127.0.0.1:${port}/*`]);
  });
  // Rust 側のコマンドの名前は、Rust 側（build.rs と lib.rs）と画面（notifier.ts）に分かれている。
  // 片方だけ変えると、通知が黙って出なくなる。
  it('画面が呼ぶRust 側のコマンドは、Rust 側が並べて登録したものと同じ', () => {
    const ui = fs.readFileSync(path.resolve(app, '../../packages/ui/src/runtime/notifier.ts'), 'utf8');
    const build = read('src-tauri/build.rs');
    const lib = read('src-tauri/src/lib.rs');
    for (const cmd of ['notify_waiting', 'notify_prune', 'notify_request', 'notify_status']) {
      expect(ui).toContain(`'${cmd}'`);
      expect(build).toContain(`"${cmd}"`);
      expect(lib).toMatch(new RegExp(`generate_handler!\\[[^\\]]*\\b${cmd}\\b`));
    }
    expect(ui).toContain("'plugin:window|set_badge_count'");
  });
  // 起動画面はTauri アプリの中のページ（tauri://localhost）なので、remote を持たない。もう一度試すは起動画面からだけ呼べる。
  // 起動の様子の問い合わせ（boot_state）も起動画面だけが使う。ページの口が出来る前に起きた失敗を引き取るためである。
  // 試験のための書き出し（boot_probe）も起動画面だけに与える。Rust 側は試験用の build で HANGAR_BOOT_PROBE を持って起きたときだけ書き、ふだんは何もしない。
  // 更新の 4 つも起動画面に与える。起動に失敗する版を入れた人が、UI まで到達しなくてもカードから新しい版を受け取れるようにするためである。
  // カードを描いたことの知らせ（boot_card_shown）も起動画面だけに与える。Rust 側はこれを受けてから 1 度だけ更新を確かめる。
  // Node のカードの「node を選ぶ…」（pick_node）も起動画面だけに与える。選んだ Node はRust 側が確かめ、合えば設定の nodePath に書く。
  it('起動画面には、起動の様子の問い合わせ、カードを描いた知らせ、試験のための書き出し、もう一度試す、ログを開く、Node を選ぶ、更新の 4 つだけを与える', () => {
    const c = cap('boot-screen.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toBeUndefined();
    expect(c.permissions).toEqual(['allow-boot-state', 'allow-boot-card-shown', 'allow-boot-probe', 'allow-retry-boot', 'allow-open-log', 'allow-pick-node', 'allow-update-status', 'allow-update-check', 'allow-update-download', 'allow-update-install']);
    // UI の出どころには与えない。nodePath は次の起動でRust 側が起動する実行ファイルなので、書く口を増やさない。
    for (const f of fs.readdirSync(path.join(app, 'src-tauri/capabilities')).filter((x) => x !== 'boot-screen.json')) expect(JSON.stringify(cap(f)), f).not.toContain('allow-pick-node');
  });
  // 起動に失敗したとき、Rust 側はカードを出す前に更新を確かめ始めない。カードの最初の描画と、マニフェストの取得や証明書の検証を重ねないためである。
  // 確かめるのは、起動画面がカードを描いたと知らせてから（boot_card_shown）で、1 度だけである（Ui::card_shown）。
  it('Rust 側は失敗をカードへ渡すところでは更新を確かめず、カードを描いた知らせを受けてから確かめる', () => {
    const lib = read('src-tauri/src/lib.rs');
    const fail = lib.slice(lib.indexOf('\nfn fail('), lib.indexOf('\n}\n', lib.indexOf('\nfn fail(')));
    expect(fail).toContain('fail_js');
    expect(fail).not.toContain('check_update_after_failure');
    const shown = lib.slice(lib.indexOf('\nfn boot_card_shown('), lib.indexOf('\n}\n', lib.indexOf('\nfn boot_card_shown(')));
    expect(shown).toContain('card_shown()');
    expect(shown).toContain('check_update_after_failure');
  });
  // サーバのページから頼めるのは、ログを開くことと、アプリの再起動だけにする。起動のやり直しは与えない。
  it('UI の出どころには、ログを開くと再起動だけを与える', () => {
    const c = cap('remote-shell.json');
    expect(c.windows).toEqual(['main']);
    expect(c.permissions).toEqual(['allow-open-log', 'allow-restart-app']);
  });
  // ターミナルのリンクは、修飾キー付きのクリックでページが URL を渡す。Rust 側は http と https だけを開く（links.rs）。
  it('UI の出どころには、リンクを開くことだけを別に与える', () => {
    const c = cap('remote-link.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-open-link']);
  });
  // フォルダの選択は、プロジェクトを作るダイアログの「ほかの場所を選ぶ…」だけが使う。プラグインの JS の権限は与えない。
  it('UI の出どころには、フォルダの選択だけを別に与える', () => {
    const c = cap('remote-pick-folder.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-pick-folder']);
  });
  // リカバリーキーの「ファイルに保存」は、Rust 側の保存のダイアログで利用者が選んだ場所にだけ書く。ページから渡すのは本文だけで、パスは受け取らない。
  it('UI の出どころには、リカバリーキーのファイルへの保存だけを別に与える。命令はパスを受け取らない', () => {
    const c = cap('remote-save-recovery-key.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-save-recovery-key']);
    const lib = read('src-tauri/src/lib.rs');
    expect(lib).toMatch(/async fn save_recovery_key\(app: AppHandle, text: String\)/);
  });
  // 設定の同期の適用と世代へ戻す操作は、どちらもRust 側がネイティブの確認を出し、承認されたときだけ CLI（hangar config）を走らせる。
  // ページから渡せるのは、戻す世代の名前だけで、Rust 側が形を確かめる。サーバは `~/.claude` に書かない（D9）。
  it('UI の出どころには、設定の同期の適用と世代へ戻す 3 つだけを別に与える', () => {
    const c = cap('remote-config-apply.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-apply-config-sync', 'allow-restore-config-sync', 'allow-restore-config-history']);
  });
  // 更新はRust 側の 4 つの命令だけで行う。プラグインの JS の権限（updater:default）は与えず、マニフェストの URL もページからは変えられない。
  it('UI の出どころには、更新の確認、進み、取得、インストールの 4 つだけを別に与える', () => {
    const c = cap('remote-update.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-update-status', 'allow-update-check', 'allow-update-download', 'allow-update-install']);
    for (const f of fs.readdirSync(dir)) expect(JSON.stringify(cap(f))).not.toContain('updater:');
  });
  // 参加コードはサーバの HTTP API に載せず、Rust 側の命令で受け取る。参加、PC の解除、この PC の参加の解除は、CLI（hangar cloud join-check、join-request、join-poll、revoke、leave）を走らせる。
  it('UI の出どころには、クラウド同期の参加の確認、リクエスト、問い合わせ、PC の解除、この PC の参加の解除の 5 つだけを別に与える', () => {
    const c = cap('remote-cloud.json');
    expect(c.windows).toEqual(['main']);
    expect(c.remote).toEqual({ urls: ['http://127.0.0.1:4177/*'] });
    expect(c.permissions).toEqual(['allow-cloud-join-check', 'allow-cloud-join-request', 'allow-cloud-join-poll', 'allow-cloud-revoke', 'allow-cloud-leave']);
  });
  it('参加コードは CLI の引数に載せず、標準入力で渡す', () => {
    const mod = read('src-tauri/src/cloudmember.rs');
    expect(mod).toContain('Stdio::piped()');
    // 引数を組む関数は、参加コードを受け取らない。
    expect(mod).toMatch(/pub fn join_request_args\(url: &str, overwrite: bool\)/);
    expect(mod).toMatch(/pub fn join_check_args\(url: &str\)/);
    expect(mod).toMatch(/pub fn join_poll_args\(\)/);
    // 参加コードは run_cloud_cli の input（標準入力）にだけ渡す。
    const lib = read('src-tauri/src/lib.rs');
    const req = lib.slice(lib.indexOf('async fn cloud_join_request'), lib.indexOf('async fn cloud_join_poll'));
    expect(req).toContain('valid_join_code(&code)');
    expect(req).toContain('Some(&code)');
    expect(req).not.toMatch(/join_request_args\([^)]*code/);
  });
  it('設定の同期と連携の命令は、見立てを承認ウィンドウに見せてから CLI を走らせ、書く操作をTauri アプリの中で完結させない', () => {
    const lib = read('src-tauri/src/lib.rs');
    // ウィンドウを開く前に --plan で見立てだけを取る。--yes は承認ウィンドウの答え（approve_answer）からだけ渡す。
    const apply = lib.slice(lib.indexOf('fn apply_config_flow'), lib.indexOf('fn restore_config_flow'));
    expect(apply.indexOf('"--plan"')).toBeGreaterThan(-1);
    expect(apply.indexOf('"--plan"')).toBeLessThan(apply.indexOf('approval_flow'));
    expect(apply).not.toContain('"--yes"');
    const restore = lib.slice(lib.indexOf('fn restore_config_flow'), lib.indexOf('async fn apply_config_sync'));
    expect(restore.indexOf('valid_generation_name')).toBeLessThan(restore.indexOf('approval_flow'));
    expect(restore).not.toContain('"--yes"');
    const setup = lib.slice(lib.indexOf('fn setup_flow'), lib.indexOf('async fn setup_integration'));
    expect(setup).toContain('plan_args');
    expect(setup).not.toContain('write_args');
    // 書く引数を作るのは、承認ウィンドウの答えの write だけである。
    const answer = lib.slice(lib.indexOf('async fn approve_answer'), lib.indexOf('\n}\n', lib.indexOf('async fn approve_answer')));
    expect(answer).toContain('approve::LABEL');
    expect(answer.indexOf('window.label() != approve::LABEL')).toBeLessThan(answer.indexOf('write_args'));
    expect(lib.match(/write_args\(/g)).toHaveLength(1);
    // 承認ウィンドウはネイティブの確認に戻さない。
    expect(lib).not.toContain('confirm_natively');
  });
  // 命令の名前は、build.rs の一覧、lib.rs の #[tauri::command]、UI と起動画面の呼び出しの 4 か所にある。
  // 入力待ちの知らせの 4 つは、上の notifier.ts との突き合わせでも確かめる。
  it('Rust 側の命令の名前は、build.rs と lib.rs と UI と起動画面でそろっている', () => {
    const listed = [...(read('src-tauri/build.rs').match(/const COMMANDS: &\[&str\] = &\[([^\]]*)\]/)?.[1] ?? '').matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
    expect(listed).toEqual(['apply_config_sync', 'approve_answer', 'approve_view', 'boot_card_shown', 'boot_probe', 'boot_state', 'cloud_join_check', 'cloud_join_poll', 'cloud_join_request', 'cloud_leave', 'cloud_revoke', 'notify_feed', 'notify_prune', 'notify_request', 'notify_status', 'notify_waiting', 'open_link', 'open_log', 'pick_folder', 'pick_node', 'resident_get', 'resident_set', 'resident_waiting', 'restart_app', 'restore_config_history', 'restore_config_sync', 'retry_boot', 'save_recovery_key', 'set_taskbar_badge', 'setup_integration', 'update_check', 'update_download', 'update_install', 'update_status']);
    const defined = [...read('src-tauri/src/lib.rs').matchAll(/#\[tauri::command\]\s*(?:pub )?(?:async )?fn ([a-z_]+)/g)].map((m) => m[1]).sort();
    expect(defined).toEqual(listed);
    const ui = fs.readFileSync(path.resolve(app, '../../packages/ui/src/runtime/desktop.ts'), 'utf8');
    expect(ui).toContain("openLog: 'open_log'");
    expect(ui).toContain("openLink: 'open_link'");
    expect(ui).toContain("restart: 'restart_app'");
    expect(ui).toContain("pickFolder: 'pick_folder'");
    expect(ui).toContain("setupIntegration: 'setup_integration'");
    expect(ui).toContain("saveRecoveryKey: 'save_recovery_key'");
    const page = read('loading/approve.js');
    expect(page).toContain("'approve_view'");
    expect(page).toContain("'approve_answer'");
    for (const [k, cmd] of [['status', 'update_status'], ['check', 'update_check'], ['download', 'update_download'], ['install', 'update_install']]) expect(ui).toContain(`${k}: '${cmd}'`);
    for (const [k, cmd] of [['joinCheck', 'cloud_join_check'], ['joinRequest', 'cloud_join_request'], ['joinPoll', 'cloud_join_poll'], ['revoke', 'cloud_revoke'], ['leave', 'cloud_leave']]) expect(ui).toContain(`${k}: '${cmd}'`);
    const boot = read('loading/boot.js');
    expect(boot).toContain("'retry_boot'");
    expect(boot).toContain("'open_log'");
    expect(boot).toContain("'boot_state'");
    expect(boot).toContain("'boot_probe'");
    expect(boot).toContain("'boot_card_shown'");
    expect(boot).toContain("'pick_node'");
    for (const cmd of ['update_status', 'update_check', 'update_download', 'update_install']) expect(boot).toContain(`'${cmd}'`);
  });
  // invoke_handler を 2 度呼ぶと、後のものだけが残り、先に並べた命令が黙って呼べなくなる。
  it('Rust 側の命令は invoke_handler の 1 か所でまとめて登録する', () => {
    expect(read('src-tauri/src/lib.rs').match(/\.invoke_handler\(/g)).toHaveLength(1);
  });
});

describe('Rust 側がサーバへ渡す環境', () => {
  // サーバへ渡さない変数の正本はサーバの側（launch/env.ts）にあり、Rust 側はそのコピーを持つ。
  // 片方だけ足すと、Rust 側とサーバで外す名前が食い違い、Rust 側では新しい印が素通りする。
  it('Rust 側がサーバへ渡さない変数（server.rs の INHERITED_ENV_DROPPED）は、サーバの正本（SERVER_DROPPED_ENV）と同じ', () => {
    const block = read('src-tauri/src/server.rs').match(/pub const INHERITED_ENV_DROPPED: &\[&str\] = &\[([^\]]*)\];/)?.[1];
    expect(block, 'INHERITED_ENV_DROPPED が見つかりません').toBeDefined();
    const names = [...block!.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)].map((m) => m[1]!);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual([...SERVER_DROPPED_ENV].sort());
  });
});

describe('Rust 側の印', () => {
  // Rust 側が付ける印と、画面がそれを読む規則は別の言語に分かれている。片方だけ直すと、ブラウザかRust 側のどちらかで余白が崩れる。
  // ヘッダの左の列はロゴから始まる。ロゴの始まり（--head-lead）を、Tauri アプリの中でだけ信号の 3 点の右にする。
  it('Rust 側はページに data-shell="desktop" を付け、画面はそれでヘッダの左を信号の 3 点の分だけ空ける', () => {
    expect(read('src-tauri/src/lib.rs')).toContain("document.documentElement.dataset.shell = 'desktop'");
    // 印は macOS のRust 側でだけ付ける。Windows のウィンドウは標準の枠で、信号の 3 点が無いので空けない。
    // 読み込み画面（失敗のカードのロゴ）にもサーバのページにも、同じ条件で付ける。
    const lib = read('src-tauri/src/lib.rs');
    const mark = lib.indexOf("document.documentElement.dataset.shell = 'desktop'");
    const guard = lib.lastIndexOf('if cfg!(target_os = "macos") {', mark);
    expect(guard).toBeGreaterThan(0);
    expect(lib.slice(guard, mark)).not.toContain('}');
    expect(lib.slice(guard, mark)).not.toContain('server_page');
    const base = fs.readFileSync(path.resolve(app, '../../packages/ui/src/styles/base.css'), 'utf8');
    expect(base).toContain("[data-shell='desktop'] .shell { --head-lead: var(--lights-end); }");
  });
});

describe('外のアプリの起動役', () => {
  // サーバは外のアプリを、Rust 側の実行ファイルに印を付けて起動させる（Windows で Hangar のジョブの外に出すため）。
  // 印はRust 側（breakaway.rs の FLAG）とサーバ（external/breakaway.ts の BREAKAWAY_FLAG）の 2 か所にある。片方だけ変えると、Rust 側は印に気付かずウィンドウを開く。
  it('Rust 側とサーバの印が同じで、Rust 側は Tauri を立ち上げる前に印を見る', async () => {
    const rust = read('src-tauri/src/breakaway.rs').match(/pub const FLAG: &str = "([^"]+)";/)?.[1];
    expect(rust, 'breakaway.rs の FLAG が見つかりません').toBeDefined();
    const { BREAKAWAY_FLAG } = await import('../../../packages/server/src/external/breakaway.ts');
    expect(rust).toBe(BREAKAWAY_FLAG);
    const main = read('src-tauri/src/main.rs');
    expect(main.indexOf('breakaway::run_if_requested')).toBeGreaterThan(0);
    expect(main.indexOf('breakaway::run_if_requested')).toBeLessThan(main.indexOf('hangar_desktop_lib::run()'));
  });
});

describe('互換の版', () => {
  // Rust 側は 4177 の既存のサーバを、自分が名乗る版と同じ版のときだけ採る（health.rs の judge_existing）。
  // Rust 側の版は同梱するサーバの版と同じでなければならないので、shared の正本と突き合わせる。
  // 片方だけ変えると、Rust 側は自分と同じ束のサーバまで採らなくなるか、版の違うサーバを採る。
  it('Rust 側が名乗る互換の版（health.rs の COMPAT_VERSION）は shared の正本と同じ', () => {
    const rust = read('src-tauri/src/health.rs').match(/pub const COMPAT_VERSION: u64 = (\d+);/)?.[1];
    expect(rust, 'health.rs の COMPAT_VERSION が見つかりません').toBeDefined();
    expect(Number(rust)).toBe(COMPAT_VERSION);
  });
});

// ローカルの build を署名せずに /Applications へ入れると、macOS 27 は通知の許可の求めをダイアログも出さずにエラーで断る（2026-10-24 に実測）。
// システム設定では許可のままに見えるので気づきにくい。ローカル向けの build は、署名までを 1 つのスクリプトにする。
describe('ローカル向けの macOS の build', () => {
  const pkg = JSON.parse(read('package.json'));
  it('tauri build のあと、build の出力の .app に 署名する（専用のキーチェーンがあれば証明書、無ければ ad-hoc）', () => {
    const script: string = pkg.scripts['build-mac-local'];
    expect(script).toBeDefined();
    const [build, sign] = script.split('&&').map((s) => s.trim());
    expect(build).toBe('tauri build');
    expect(sign).toBe('node --import tsx scripts/sign-macos.ts src-tauri/target/release/bundle/macos/Hangar.app --local');
  });
});
