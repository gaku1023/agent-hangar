import { describe, expect, it } from 'vitest';
import { parseFootprint, parseLmsPs, parseLsofPid, parseNetstatPid, parsePidLine, parseVmRss, pidListeningOn, processBytes } from './measure.ts';

// 出力の書式は macOS 27 の `footprint -p <pid> --format bytes` と `footprint -p <pid>` の実物から写した。
const FOOTPRINT_BYTES = `======================================================================
zsh [79518]: 64-bit    Footprint: 2113992 B (16384 bytes per page)
======================================================================

      Dirty         Clean   Reclaimable    Regions    Category
`;
const FOOTPRINT_KB = `======================================================================
zsh [79259]: 64-bit    Footprint: 2080 KB (16384 bytes per page)
======================================================================
`;

describe('parseFootprint', () => {
  it('B・KB・MB・GB を読み、バイトにする', () => {
    expect(parseFootprint(FOOTPRINT_BYTES)).toBe(2113992);
    expect(parseFootprint(FOOTPRINT_KB)).toBe(2080 * 1024);
    expect(parseFootprint('x [1]: 64-bit    Footprint: 512 MB (16384 bytes per page)')).toBe(512 * 1024 ** 2);
    expect(parseFootprint('x [1]: 64-bit    Footprint: 3.5 GB (16384 bytes per page)')).toBe(Math.round(3.5 * 1024 ** 3));
  });
  it('読めなければ null', () => {
    expect(parseFootprint('')).toBeNull();
    expect(parseFootprint('No process found')).toBeNull();
  });
});

describe('parseVmRss', () => {
  it('/proc/<pid>/status の VmRSS を kB からバイトにする', () => {
    expect(parseVmRss('Name:\tpython\nVmPeak:\t 9 kB\nVmRSS:\t  1234 kB\nThreads:\t3\n')).toBe(1234 * 1024);
    expect(parseVmRss('Name:\tx\n')).toBeNull();
  });
});

describe('待ち受けの pid', () => {
  it('lsof -Fp の出力から最初の pid を読む', () => {
    expect(parseLsofPid('p4242\nf9\n')).toBe(4242);
    expect(parseLsofPid('')).toBeNull();
  });
  it('netstat -ano の出力から、そのポートを LISTENING している pid を読む', () => {
    const out = '  TCP    127.0.0.1:50021        0.0.0.0:0              LISTENING       777\r\n  TCP    127.0.0.1:50022        0.0.0.0:0              LISTENING       888\r\n  TCP    127.0.0.1:50021        127.0.0.1:60000        ESTABLISHED     999\r\n';
    expect(parseNetstatPid(out, 50021)).toBe(777);
    expect(parseNetstatPid(out, 1)).toBeNull();
  });
  it('1 行の整数を読む', () => {
    expect(parsePidLine('  321 \r\n')).toBe(321);
    expect(parsePidLine('abc')).toBeNull();
  });
});

describe('parseLmsPs', () => {
  it('lms ps --json の各モデルを読む。形の違う行は捨てる', () => {
    const j = JSON.stringify([{ identifier: 'qwen-a', modelKey: 'qwen/a', sizeBytes: 5000 }, { identifier: 'b', sizeBytes: 'x' }, { modelKey: 'no-id', sizeBytes: 1 }, 3]);
    expect(parseLmsPs(j)).toEqual([{ identifier: 'qwen-a', modelKey: 'qwen/a', sizeBytes: 5000 }]);
    expect(parseLmsPs('[]')).toEqual([]);
    expect(parseLmsPs('not json')).toEqual([]);
  });
});

describe('processBytes', () => {
  it('Mac は footprint を打つ', async () => {
    const calls: string[][] = [];
    const run = async (f: string, a: string[]) => { calls.push([f, ...a]); return { status: 0, stdout: FOOTPRINT_BYTES }; };
    expect(await processBytes(10, { platform: 'darwin', run, readFile: () => null })).toBe(2113992);
    expect(calls[0]).toEqual(['footprint', '-p', '10', '--format', 'bytes']);
  });
  it('Windows は作業セットを PowerShell で読む', async () => {
    const calls: string[][] = [];
    const run = async (f: string, a: string[]) => { calls.push([f, ...a]); return { status: 0, stdout: '104857600\r\n' }; };
    expect(await processBytes(10, { platform: 'win32', run, readFile: () => null })).toBe(104857600);
    expect(calls[0]![0]).toBe('powershell.exe');
    expect(calls[0]!.join(' ')).toContain('Get-Process -Id 10');
  });
  it('Linux は /proc の VmRSS を読む', async () => {
    const run = async () => ({ status: 1, stdout: '' });
    expect(await processBytes(10, { platform: 'linux', run, readFile: (p) => (p === '/proc/10/status' ? 'VmRSS:\t 10 kB\n' : null) })).toBe(10240);
  });
  it('失敗や不正な pid は null', async () => {
    const run = async () => ({ status: 1, stdout: '' });
    expect(await processBytes(10, { platform: 'darwin', run, readFile: () => null })).toBeNull();
    expect(await processBytes(-1, { platform: 'darwin', run, readFile: () => null })).toBeNull();
  });
});

describe('pidListeningOn', () => {
  it('Mac は lsof で引く', async () => {
    const calls: string[][] = [];
    const run = async (f: string, a: string[]) => { calls.push([f, ...a]); return { status: 0, stdout: 'p55\n' }; };
    expect(await pidListeningOn(50021, { platform: 'darwin', run })).toBe(55);
    expect(calls[0]).toEqual(['lsof', '-nP', '-iTCP:50021', '-sTCP:LISTEN', '-Fp']);
  });
  it('Windows は Get-NetTCPConnection で引く', async () => {
    const calls: string[][] = [];
    const run = async (f: string, a: string[]) => { calls.push([f, ...a]); return { status: 0, stdout: '77\r\n' }; };
    expect(await pidListeningOn(10101, { platform: 'win32', run })).toBe(77);
    expect(calls[0]!.join(' ')).toContain('Get-NetTCPConnection -LocalPort 10101');
  });
  it('居なければ null', async () => {
    expect(await pidListeningOn(1, { platform: 'darwin', run: async () => ({ status: 1, stdout: '' }) })).toBeNull();
  });
});
