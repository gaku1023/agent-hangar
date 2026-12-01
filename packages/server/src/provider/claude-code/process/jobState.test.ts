import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isJobFinished, listUnfinishedJobs, mcpRespawnTargets, readJobState } from './jobState.ts';

let dir: string;
let home: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-jobs-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-jobs-home-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const writeJob = (configDir: string, jobId: string, body: unknown) => {
  fs.mkdirSync(path.join(configDir, 'jobs', jobId), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'jobs', jobId, 'state.json'), typeof body === 'string' ? body : JSON.stringify(body));
};

describe('readJobState', () => {
  it('state.json の状態、会話、起動し直しの引数を読む', () => {
    writeJob(dir, 'abcd1234', { state: 'working', sessionId: 'u-1', daemonShort: 'abcd1234', respawnFlags: ['--model', 'opus'] });
    expect(readJobState(dir, 'abcd1234')).toEqual({ job: { jobId: 'abcd1234', sessionId: 'u-1', state: 'working', respawnFlags: ['--model', 'opus'] } });
  });
  it('読めない、JSON でない、形が違うときは、ずれの値を返す', () => {
    expect(readJobState(dir, 'nope')).toEqual({ drift: 'job-state=(unreadable)' });
    writeJob(dir, 'a1', '{');
    expect(readJobState(dir, 'a1')).toEqual({ drift: 'job-state=(not-json)' });
    writeJob(dir, 'a2', []);
    expect(readJobState(dir, 'a2')).toEqual({ drift: 'job-state=(not-object)' });
    writeJob(dir, 'a3', { state: 'working', sessionId: 'u-1' });
    expect(readJobState(dir, 'a3')).toEqual({ drift: 'job-state.respawnFlags=(missing)' });
    writeJob(dir, 'a4', { state: 'working', sessionId: 'u-1', respawnFlags: ['--model', 1] });
    expect(readJobState(dir, 'a4')).toEqual({ drift: 'job-state.respawnFlags=(missing)' });
  });
  it('ジョブの ID にパスの区切りがあれば読まない', () => {
    expect(readJobState(dir, '../x')).toEqual({ drift: 'job-state=(unreadable)' });
  });
});

describe('isJobFinished', () => {
  it('stopped、failed、done だけを終わったものと見る', () => {
    for (const s of ['stopped', 'failed', 'done']) expect(isJobFinished(s)).toBe(true);
    for (const s of ['working', 'blocked', 'idle', null, 'new-state']) expect(isJobFinished(s)).toBe(false);
  });
});

describe('listUnfinishedJobs', () => {
  it('どのディレクトリでも、終わっていないジョブだけを返す。同じ実体のディレクトリは 1 回だけ読む', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-jobs-other-'));
    try {
      writeJob(dir, 'j1', { state: 'working', sessionId: 'u-1', respawnFlags: [] });
      writeJob(dir, 'j2', { state: 'done', sessionId: 'u-2', respawnFlags: [] });
      writeJob(other, 'j3', { state: 'idle', sessionId: 'u-3', respawnFlags: ['--settings', 'x'] });
      fs.writeFileSync(path.join(dir, 'jobs', 'pins.json'), '{}');
      const got = listUnfinishedJobs([dir, other, dir, path.join(dir, 'missing')]);
      expect(got.map((j) => j.jobId).sort()).toEqual(['j1', 'j3']);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('mcpRespawnTargets', () => {
  const mcpDir = () => path.join(home, 'mcp');
  it('hangar の MCP の置き場の中を指す --mcp-config と --settings を返す', () => {
    const flags = ['--settings', path.join(mcpDir(), 'A-1.settings.json'), '--mcp-config', path.join(mcpDir(), 'A-1.json'), '--model', 'opus'];
    expect(mcpRespawnTargets(flags, home)).toEqual({ mcpConfig: path.join(mcpDir(), 'A-1.json'), settings: path.join(mcpDir(), 'A-1.settings.json') });
  });
  it('= でつないだ形も読む', () => {
    expect(mcpRespawnTargets([`--mcp-config=${path.join(mcpDir(), 'A.json')}`], home)).toEqual({ mcpConfig: path.join(mcpDir(), 'A.json') });
  });
  it('置き場の外、下の階層、名前の形が違うもの、リンクは指さない', () => {
    const outside = path.join(home, 'elsewhere', 'A.json');
    const nested = path.join(mcpDir(), 'sub', 'A.json');
    const dotted = path.join(mcpDir(), '..', 'A.json');
    const wrongKind = path.join(mcpDir(), 'A.settings.json');
    expect(mcpRespawnTargets(['--mcp-config', outside, '--settings', nested], home)).toEqual({});
    expect(mcpRespawnTargets(['--mcp-config', dotted, '--settings', path.join(mcpDir(), 'A.json')], home)).toEqual({});
    expect(mcpRespawnTargets(['--mcp-config', wrongKind], home)).toEqual({});
    expect(mcpRespawnTargets(['--mcp-config', 'mcp/A.json'], home)).toEqual({});
    fs.mkdirSync(mcpDir(), { recursive: true });
    fs.writeFileSync(path.join(home, 'target'), '');
    // Windows の開発者モードが切だとリンクを作れない。作れないときは確かめを飛ばす。
    try { fs.symlinkSync(path.join(home, 'target'), path.join(mcpDir(), 'L.json')); } catch { return; }
    expect(mcpRespawnTargets(['--mcp-config', path.join(mcpDir(), 'L.json')], home)).toEqual({});
  });
});
