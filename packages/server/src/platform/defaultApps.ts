import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Exec } from '../external/open.ts';

// この PC の既定のブラウザと、ファイルの既定のアプリを特定する。
// ファイルの既定のアプリは macOS（JXA）と Windows（reg と PowerShell）で引く。
// どれも execFile で、シェルを通さない。画面から受け取る値はコマンドにもアプリの場所にも使わない。

/** 特定したアプリ。id は macOS が .app の場所、Windows が実行ファイル、Linux が .desktop の名前。 */
export type DefaultApp = { id: string; name: string };

const LOOKUP_TIMEOUT_MS = 5000;
/** 見つかった結果を覚える長さ。 */
const FOUND_TTL_MS = 5 * 60_000;
/** 見つからなかった結果を覚える長さ。ブラウザを入れた直後に早く気付けるよう短くする。 */
const MISSING_TTL_MS = 30_000;

const BROWSER_NAMES: Record<string, string> = { chrome: 'Google Chrome', msedge: 'Microsoft Edge', firefox: 'Firefox', brave: 'Brave', opera: 'Opera', vivaldi: 'Vivaldi', arc: 'Arc' };

/** 場所（macOS の .app、Windows の exe）か .desktop の名前から、表示名を作る。 */
export function appNameOf(id: string): string {
  const base = id.split(/[\\/]/).pop() ?? id;
  const stem = base.replace(/\.(app|exe|desktop)$/i, '');
  return BROWSER_NAMES[stem.toLowerCase()] ?? stem;
}

/** osascript の出力（.app の場所）を読む。.app で終わる絶対パスだけを受ける。 */
export function parseMacAppPath(stdout: string): string | null {
  const p = stdout.trim().replace(/\/+$/, '');
  return p.startsWith('/') && p.endsWith('.app') ? p : null;
}

/** reg query の出力から値を取る。name が null なら（既定）の値。表記は言語で変わるので、REG_SZ の行の形で読む。 */
export function parseRegValue(stdout: string, name: string | null): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s+(.+?)\s{2,}REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/.exec(line);
    if (!m) continue;
    if (name === null || m[1] === name) return m[2] || null;
  }
  return null;
}

/** レジストリの鍵に渡してよい ProgId か。 */
export function safeProgId(v: string | null): string | null {
  return v !== null && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : null;
}

/** shell\open\command の値から exe の場所を取り出す。exe でなければ null。 */
export function exeOfCommand(cmd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const s = cmd.replace(/%([^%]+)%/g, (all, k: string) => env[k] ?? all).trim();
  const m = s.startsWith('"') ? /^"([^"]+)"/.exec(s) : /^(.+?\.exe)(?:\s|$)/i.exec(s);
  const p = m?.[1]?.trim();
  return p && /\.exe$/i.test(p) ? p : null;
}

/** Windows のパスから、レジストリの鍵に渡してよい拡張子（小文字、ドット付き）を取る。 */
export function extOfTarget(target: string): string | null {
  const e = path.win32.extname(target).toLowerCase();
  return /^\.[a-z0-9_+-]{1,32}$/.test(e) ? e : null;
}

/** PowerShell の出力（FileDescription）を表示名にする。空と、長すぎる値は null。 */
export function safeFileDescription(stdout: string): string | null {
  const v = stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
  return v && v.length <= 100 && !/[\u0000-\u001f]/.test(v) ? v : null;
}

/** PowerShell の単一引用符の文字列に埋めてよい場所か（引用符と制御文字を含まない）。 */
const PS_SAFE_PATH = /^[^'"`\u2018-\u201b\u0000-\u001f$]+$/;

/** ブラウザでファイルを開くコマンド。 */
export function browserOpenCommand(app: DefaultApp, target: string, platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  if (platform === 'darwin') return { file: 'open', args: ['-a', app.id, target] };
  const url = pathToFileURL(target, { windows: platform === 'win32' }).href;
  if (platform === 'win32') return { file: app.id, args: [url] };
  return { file: 'gtk-launch', args: [app.id, url] };
}

const MAC_BROWSER_JXA = "ObjC.import('AppKit'); var u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.com')); u.isNil() ? '' : ObjC.unwrap(u.path)";
/** 対象の URL は argv で受ける（スクリプトに埋め込まない）。 */
const MAC_FILE_JXA = "ObjC.import('AppKit'); function run(argv) { var u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString(argv[0])); return u.isNil() ? '' : ObjC.unwrap(u.path); }";

const WIN_EXT_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts';
const WIN_URL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https';

export type DefaultApps = {
  /** 既定のブラウザ。特定できなければ null。 */
  browser(): Promise<DefaultApp | null>;
  /** そのファイルの、OS の既定のアプリの表示名。macOS と Windows だけ。ほかと、特定できないとき（UWP を含む）は null。 */
  osDefault(target: string): Promise<{ name: string } | null>;
};

export function createDefaultApps(o: { exec: Exec; platform?: NodeJS.Platform; now?: () => number; env?: NodeJS.ProcessEnv }): DefaultApps {
  const platform = o.platform ?? process.platform;
  const now = o.now ?? Date.now;
  const run = (cmd: string, args: string[]) => o.exec(cmd, args, { timeoutMs: LOOKUP_TIMEOUT_MS });
  let cache: { at: number; value: DefaultApp | null } | null = null;
  let inflight: Promise<DefaultApp | null> | null = null;

  async function lookup(): Promise<DefaultApp | null> {
    if (platform === 'darwin') {
      const r = await run('osascript', ['-l', 'JavaScript', '-e', MAC_BROWSER_JXA]);
      const p = r.code === 0 ? parseMacAppPath(r.stdout) : null;
      return p ? { id: p, name: appNameOf(p) } : null;
    }
    if (platform === 'win32') {
      let progId: string | null = null;
      for (const key of [`${WIN_URL_KEY}\\UserChoiceLatest`, `${WIN_URL_KEY}\\UserChoice`]) {
        const r = await run('reg', ['query', key, '/s', '/v', 'ProgId']);
        progId = r.code === 0 ? safeProgId(parseRegValue(r.stdout, 'ProgId')) : null;
        if (progId) break;
      }
      if (!progId) return null;
      const c = await run('reg', ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve']);
      const exe = c.code === 0 ? exeOfCommand(parseRegValue(c.stdout, null) ?? '', o.env) : null;
      return exe ? { id: exe, name: appNameOf(exe) } : null;
    }
    const r = await run('xdg-settings', ['get', 'default-web-browser']);
    const d = r.code === 0 ? r.stdout.trim() : '';
    return /^[A-Za-z0-9._-]+\.desktop$/.test(d) ? { id: d, name: appNameOf(d) } : null;
  }

  const extCache = new Map<string, { at: number; value: { name: string } | null }>();

  /** 拡張子の ProgId → shell\\open\\command の exe → FileDescription。UWP（AppX）と exe が取れないときは null。 */
  async function winFileApp(ext: string): Promise<{ name: string } | null> {
    const u = await run('reg', ['query', `${WIN_EXT_KEY}\\${ext}\\UserChoice`, '/v', 'ProgId']);
    let progId = u.code === 0 ? safeProgId(parseRegValue(u.stdout, 'ProgId')) : null;
    if (!progId) {
      const h = await run('reg', ['query', `HKCR\\${ext}`, '/ve']);
      progId = h.code === 0 ? safeProgId(parseRegValue(h.stdout, null)) : null;
    }
    if (!progId || /^AppX/i.test(progId)) return null;
    const c = await run('reg', ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve']);
    const exe = c.code === 0 ? exeOfCommand(parseRegValue(c.stdout, null) ?? '', o.env) : null;
    if (!exe) return null;
    if (PS_SAFE_PATH.test(exe)) {
      const d = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item -LiteralPath '${exe}').VersionInfo.FileDescription`]);
      const desc = d.code === 0 ? safeFileDescription(d.stdout) : null;
      if (desc) return { name: desc };
    }
    return { name: appNameOf(exe) };
  }

  return {
    browser: async () => {
      if (cache && now() - cache.at < (cache.value ? FOUND_TTL_MS : MISSING_TTL_MS)) return cache.value;
      inflight ??= lookup().catch(() => null).then((value) => { cache = { at: now(), value }; return value; }).finally(() => { inflight = null; });
      return inflight;
    },
    osDefault: async (target) => {
      if (platform === 'win32') {
        const ext = extOfTarget(target);
        if (!ext) return null;
        const hit = extCache.get(ext);
        if (hit && now() - hit.at < (hit.value ? FOUND_TTL_MS : MISSING_TTL_MS)) return hit.value;
        const value = await winFileApp(ext).catch(() => null);
        extCache.set(ext, { at: now(), value });
        return value;
      }
      if (platform !== 'darwin') return null;
      const r = await run('osascript', ['-l', 'JavaScript', '-e', MAC_FILE_JXA, pathToFileURL(target, { windows: false }).href]);
      const p = r.code === 0 ? parseMacAppPath(r.stdout) : null;
      return p ? { name: appNameOf(path.basename(p)) } : null;
    },
  };
}
