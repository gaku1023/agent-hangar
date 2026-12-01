import { describe, expect, it, vi } from 'vitest';
import { pathToFileURL } from 'node:url';
import type { Exec, ExecResult } from '../external/open.ts';
import { appNameOf, extOfTarget, safeFileDescription, browserOpenCommand, createDefaultApps, exeOfCommand, parseRegValue, parseMacAppPath, safeProgId } from './defaultApps.ts';

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
const ng: ExecResult = { code: 1, stdout: '', stderr: 'x' };

describe('出力の読み取り', () => {
  it('parseMacAppPath は .app のパスだけを受け、末尾の改行と斜線を落とす', () => {
    expect(parseMacAppPath('/Applications/Google Chrome.app/\n')).toBe('/Applications/Google Chrome.app');
    expect(parseMacAppPath('/Applications/Safari.app')).toBe('/Applications/Safari.app');
    expect(parseMacAppPath('')).toBeNull();
    expect(parseMacAppPath('null')).toBeNull();
    expect(parseMacAppPath('/usr/bin/thing')).toBeNull();
    expect(parseMacAppPath('relative/Foo.app')).toBeNull();
  });
  it('parseRegValue は reg query の行から値を取る（値の名前の表記は問わない）', () => {
    expect(parseRegValue('\r\nHKEY_CURRENT_USER\\X\\ProgId\r\n    ProgId    REG_SZ    ChromeHTML\r\n', 'ProgId')).toBe('ChromeHTML');
    expect(parseRegValue('HKEY_CLASSES_ROOT\\ChromeHTML\\shell\\open\\command\r\n    (既定)    REG_SZ    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --single-argument %1\r\n', null)).toBe('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --single-argument %1');
    expect(parseRegValue('ERROR: The system was unable to find the specified registry key or value.', 'ProgId')).toBeNull();
  });
  it('safeProgId は記号の少ない名前だけを受ける', () => {
    expect(safeProgId('ChromeHTML')).toBe('ChromeHTML');
    expect(safeProgId('FirefoxURL-308046B0AF4A39CB')).toBe('FirefoxURL-308046B0AF4A39CB');
    expect(safeProgId('A\\B')).toBeNull();
    expect(safeProgId('A B')).toBeNull();
    expect(safeProgId('')).toBeNull();
  });
  it('exeOfCommand は実行ファイルの場所を取り出す', () => {
    expect(exeOfCommand('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --single-argument %1')).toBe('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    expect(exeOfCommand('C:\\Program Files\\Mozilla Firefox\\firefox.exe -osint -url "%1"')).toBe('C:\\Program Files\\Mozilla Firefox\\firefox.exe');
    expect(exeOfCommand('"C:\\x\\run.bat" %1')).toBeNull();
    expect(exeOfCommand('')).toBeNull();
  });
  it('appNameOf は場所から表示名を作る', () => {
    expect(appNameOf('/Applications/Google Chrome.app')).toBe('Google Chrome');
    expect(appNameOf('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toBe('Google Chrome');
    expect(appNameOf('C:\\a\\msedge.exe')).toBe('Microsoft Edge');
    expect(appNameOf('C:\\a\\Foo.exe')).toBe('Foo');
    expect(appNameOf('firefox.desktop')).toBe('Firefox');
  });
});

describe('browserOpenCommand', () => {
  it('どれもシェルを通さず、対象を 1 つの引数で渡す', () => {
    expect(browserOpenCommand({ id: '/Applications/Google Chrome.app', name: 'Google Chrome' }, '/a b/c.pdf', 'darwin')).toEqual({ file: 'open', args: ['-a', '/Applications/Google Chrome.app', '/a b/c.pdf'] });
    const exe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    expect(browserOpenCommand({ id: exe, name: 'Google Chrome' }, 'C:\\a b\\c.pdf', 'win32')).toEqual({ file: exe, args: [pathToFileURL('C:\\a b\\c.pdf', { windows: true }).href] });
    expect(browserOpenCommand({ id: 'firefox.desktop', name: 'firefox' }, '/a b/c.pdf', 'linux')).toEqual({ file: 'gtk-launch', args: ['firefox.desktop', pathToFileURL('/a b/c.pdf', { windows: false }).href] });
  });
});

describe('createDefaultApps', () => {
  it('macOS：JXA で既定のブラウザを引き、結果を数分キャッシュする', async () => {
    const exec = vi.fn<Exec>(async () => ok('/Applications/Google Chrome.app\n'));
    let now = 1000;
    const a = createDefaultApps({ exec, platform: 'darwin', now: () => now });
    expect(await a.browser()).toEqual({ id: '/Applications/Google Chrome.app', name: 'Google Chrome' });
    expect(exec).toHaveBeenCalledTimes(1);
    const [file, args] = exec.mock.calls[0]!;
    expect(file).toBe('osascript');
    expect(args.slice(0, 2)).toEqual(['-l', 'JavaScript']);
    expect(args.join(' ')).toContain('URLForApplicationToOpenURL');
    now += 60_000;
    await a.browser();
    expect(exec).toHaveBeenCalledTimes(1);
    now += 10 * 60_000;
    await a.browser();
    expect(exec).toHaveBeenCalledTimes(2);
  });
  it('macOS：特定できなければ null。null は短く覚える', async () => {
    const exec = vi.fn<Exec>(async () => ng);
    let now = 0;
    const a = createDefaultApps({ exec, platform: 'darwin', now: () => now });
    expect(await a.browser()).toBeNull();
    expect(await a.browser()).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);
    now += 60_000;
    await a.browser();
    expect(exec).toHaveBeenCalledTimes(2);
  });
  it('macOS：同じ OS の既定のアプリは、ファイルの URL を argv で渡して引く', async () => {
    const exec = vi.fn<Exec>(async () => ok('/System/Applications/Preview.app\n'));
    const a = createDefaultApps({ exec, platform: 'darwin' });
    expect(await a.osDefault('/a b/c.pdf')).toEqual({ name: 'Preview' });
    const args = exec.mock.calls[0]![1];
    expect(args[args.length - 1]).toBe(pathToFileURL('/a b/c.pdf', { windows: false }).href);
    expect(args.slice(0, 2)).toEqual(['-l', 'JavaScript']);
  });
  it('Windows：UserChoiceLatest の ProgId から実行ファイルを得る。無ければ UserChoice', async () => {
    const calls: string[][] = [];
    const exec = vi.fn<Exec>(async (cmd, args) => {
      calls.push([cmd, ...args]);
      const key = args[1] ?? '';
      if (key.endsWith('UserChoiceLatest')) return ng;
      if (key.endsWith('UserChoice')) return ok('HKEY_CURRENT_USER\\X\\UserChoice\r\n    ProgId    REG_SZ    MSEdgeHTM\r\n    Hash    REG_SZ    abc\r\n');
      if (key === 'HKCR\\MSEdgeHTM\\shell\\open\\command') return ok('\r\nHKEY_CLASSES_ROOT\\MSEdgeHTM\\shell\\open\\command\r\n    (Default)    REG_SZ    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --single-argument %1\r\n');
      return ng;
    });
    const a = createDefaultApps({ exec, platform: 'win32' });
    expect(await a.browser()).toEqual({ id: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', name: 'Microsoft Edge' });
    expect(calls[0]).toEqual(['reg', 'query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoiceLatest', '/s', '/v', 'ProgId']);
  });
  it('Windows：ProgId の形が悪ければ null', async () => {
    const exec = vi.fn<Exec>(async () => ok('    ProgId    REG_SZ    A\\B\r\n'));
    expect(await createDefaultApps({ exec, platform: 'win32' }).browser()).toBeNull();
  });
  it('Linux：xdg-settings の .desktop を gtk-launch に渡す。形が悪ければ null', async () => {
    const exec = vi.fn<Exec>(async () => ok('firefox.desktop\n'));
    expect(await createDefaultApps({ exec, platform: 'linux' }).browser()).toEqual({ id: 'firefox.desktop', name: 'Firefox' });
    expect(exec.mock.calls[0]!.slice(0, 2)).toEqual(['xdg-settings', ['get', 'default-web-browser']]);
    const bad = vi.fn<Exec>(async () => ok('../../x\n'));
    expect(await createDefaultApps({ exec: bad, platform: 'linux' }).browser()).toBeNull();
  });
});

describe('Windows：拡張子の既定のアプリ名', () => {
  const EXE = 'C:\\Program Files\\Adobe\\Reader\\AcroRd32.exe';
  const cmdOut = (exe: string) => ok(`\r\nHKEY_CLASSES_ROOT\\X\\shell\\open\\command\r\n    (Default)    REG_SZ    "${exe}" "%1"\r\n`);
  const progOut = (id: string) => ok(`HKEY_CURRENT_USER\\X\\UserChoice\r\n    ProgId    REG_SZ    ${id}\r\n`);
  const fake = (o: { choice?: ExecResult; hkcr?: ExecResult; command?: ExecResult; desc?: ExecResult }) => {
    const calls: string[][] = [];
    const exec = vi.fn<Exec>(async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'powershell') return o.desc ?? ok('Adobe Acrobat\r\n');
      const key = args[1] ?? '';
      if (key.includes('FileExts')) return o.choice ?? ng;
      if (/^HKCR\\\.[a-z0-9]+$/.test(key)) return o.hkcr ?? ng;
      return o.command ?? cmdOut(EXE);
    });
    return { exec, calls };
  };
  it('extOfTarget / safeFileDescription は形の悪い値を落とす', () => {
    expect(extOfTarget('C:\\a\\B.PDF')).toBe('.pdf');
    expect(extOfTarget('C:\\a\\noext')).toBeNull();
    expect(extOfTarget('C:\\a\\x.p d')).toBeNull();
    expect(safeFileDescription(' Adobe Acrobat\r\n')).toBe('Adobe Acrobat');
    expect(safeFileDescription('')).toBeNull();
  });
  it('UserChoice の ProgId → command の exe → FileDescription を表示名にする', async () => {
    const { exec, calls } = fake({ choice: progOut('Acrobat.Document.DC') });
    const a = createDefaultApps({ exec, platform: 'win32' });
    expect(await a.osDefault('C:\\a\\b.pdf')).toEqual({ name: 'Adobe Acrobat' });
    expect(calls[0]).toEqual(['reg', 'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice', '/v', 'ProgId']);
    expect(calls[1]![1]).toBe('query');
    expect(calls[1]![2]).toBe('HKCR\\Acrobat.Document.DC\\shell\\open\\command');
    expect(calls[2]![0]).toBe('powershell');
    expect(calls[2]!.join(' ')).toContain(EXE);
  });
  it('UserChoice が無ければ HKCR\\.ext の既定値を使う', async () => {
    const { exec, calls } = fake({ hkcr: ok('HKEY_CLASSES_ROOT\\.txt\r\n    (Default)    REG_SZ    txtfile\r\n') });
    expect(await createDefaultApps({ exec, platform: 'win32' }).osDefault('C:\\a.txt')).toEqual({ name: 'Adobe Acrobat' });
    expect(calls[1]).toEqual(['reg', 'query', 'HKCR\\.txt', '/ve']);
  });
  it('FileDescription が空なら exe のファイル名（拡張子なし）', async () => {
    const { exec } = fake({ choice: progOut('P'), desc: ok('\r\n') });
    expect(await createDefaultApps({ exec, platform: 'win32' }).osDefault('C:\\a.pdf')).toEqual({ name: 'AcroRd32' });
  });
  it('AppX、exe が取れない、ProgId が無いときは null で、PowerShell を呼ばない', async () => {
    const appx = fake({ choice: progOut('AppXabc123') });
    expect(await createDefaultApps({ exec: appx.exec, platform: 'win32' }).osDefault('C:\\a.pdf')).toBeNull();
    expect(appx.calls.some((c) => c[0] === 'powershell')).toBe(false);
    const noexe = fake({ choice: progOut('P'), command: ok('    (Default)    REG_SZ    "C:\\x\\run.bat" %1\r\n') });
    expect(await createDefaultApps({ exec: noexe.exec, platform: 'win32' }).osDefault('C:\\a.pdf')).toBeNull();
    const none = fake({});
    expect(await createDefaultApps({ exec: none.exec, platform: 'win32' }).osDefault('C:\\a.pdf')).toBeNull();
    expect(await createDefaultApps({ exec: none.exec, platform: 'win32' }).osDefault('C:\\noext')).toBeNull();
  });
  it('同じ拡張子は覚え、期限が切れたら引き直す', async () => {
    const { exec } = fake({ choice: progOut('P') });
    let now = 0;
    const a = createDefaultApps({ exec, platform: 'win32', now: () => now });
    await a.osDefault('C:\\a.pdf');
    const n = exec.mock.calls.length;
    await a.osDefault('D:\\other\\b.PDF');
    expect(exec.mock.calls.length).toBe(n);
    now += 10 * 60_000;
    await a.osDefault('C:\\a.pdf');
    expect(exec.mock.calls.length).toBe(n * 2);
  });
  it('exe の場所に引用符などがあれば PowerShell に渡さず、ファイル名で答える', async () => {
    const { exec, calls } = fake({ choice: progOut('P'), command: cmdOut("C:\\it's\\Foo.exe") });
    expect(await createDefaultApps({ exec, platform: 'win32' }).osDefault('C:\\a.pdf')).toEqual({ name: 'Foo' });
    expect(calls.some((c) => c[0] === 'powershell')).toBe(false);
  });
});
