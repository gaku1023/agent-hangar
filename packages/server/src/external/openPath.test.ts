import { describe, expect, it } from 'vitest';
import { createExternalApi } from './api.ts';
import type { Exec } from './open.ts';

const settings = () => ({ tmuxPath: null, terminalApp: 'terminal' as const, editor: { id: 'vscode' as const, path: null, fileCmd: '', dirCmd: '', terminal: 'none' as const } }) as ReturnType<Parameters<typeof createExternalApi>[0]['settings']>;
const mac = (browser: string): { calls: string[][]; exec: Exec } => {
  const calls: string[][] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return cmd === 'osascript' ? { code: browser ? 0 : 1, stdout: browser, stderr: '' } : { code: 0, stdout: '', stderr: '' };
  };
  return { calls, exec };
};

describe('パスの開き先（既定のブラウザ）', () => {
  it('browser は、特定した既定のブラウザで open -a する', async () => {
    const m = mac('/Applications/Dia.app\n');
    const api = createExternalApi({ home: '/nope', settings, exec: m.exec, platform: 'darwin' });
    expect(await api.openPath({ target: '/a/b.pdf', reveal: false, with: 'browser' })).toEqual({ opened: 'browser' });
    expect(m.calls.at(-1)).toEqual(['open', '-a', '/Applications/Dia.app', '/a/b.pdf']);
  });
  it('browser を特定できなければ OS の既定で開き、fellBack を返す', async () => {
    const m = mac('');
    const api = createExternalApi({ home: '/nope', settings, exec: m.exec, platform: 'darwin' });
    expect(await api.openPath({ target: '/a/b.pdf', reveal: false, with: 'browser' })).toEqual({ opened: 'os', fellBack: true });
    expect(m.calls.at(-1)).toEqual(['open', '/a/b.pdf']);
  });
  it('os と reveal はブラウザを引かない', async () => {
    const m = mac('/Applications/Dia.app\n');
    const api = createExternalApi({ home: '/nope', settings, exec: m.exec, platform: 'darwin' });
    expect(await api.openPath({ target: '/a/b.pdf', reveal: false, with: 'os' })).toEqual({ opened: 'os' });
    expect(await api.openPath({ target: '/a/b.pdf', reveal: true, with: 'browser' })).toEqual({ opened: 'os' });
    expect(m.calls).toEqual([['open', '/a/b.pdf'], ['open', '-R', '/a/b.pdf']]);
  });
  it('openTargets は、ブラウザと OS の既定のアプリの表示名を返す。引けなければ null', async () => {
    const exec: Exec = async (_c, args) => (args.at(-1)?.startsWith('file:') ? { code: 0, stdout: '/System/Applications/Preview.app\n', stderr: '' } : { code: 0, stdout: '/Applications/Dia.app\n', stderr: '' });
    const api = createExternalApi({ home: '/nope', settings, exec, platform: 'darwin' });
    expect(await api.openTargets('/a/b.pdf')).toEqual({ osDefault: { name: 'Preview' }, browser: { name: 'Dia' } });
    const none = createExternalApi({ home: '/nope', settings, exec: async () => ({ code: 1, stdout: '', stderr: '' }), platform: 'darwin' });
    expect(await none.openTargets('/a/b.pdf')).toEqual({ osDefault: null, browser: null });
  });
});
