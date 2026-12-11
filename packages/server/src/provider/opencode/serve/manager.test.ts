import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFakeOpencodeLog, readFakeOpencodeRequests, writeFakeOpencode, type FakeOpencodeEvent, type FakeOpencodeOptions } from '../../../../test/fake-opencode.ts';
import { isWindows, posixIt } from '../../../../test/platform.ts';
import { OpencodeDisabledError, OpencodeLegacyError, ServeManager, serveSecrets, type OpencodeVersionNoticeSeed, type ServeManagerDeps } from './manager.ts';
import { adoptableServes, isAlive, ServeRegistry } from './registry.ts';
import { authHeader, killGroup } from './spawn.ts';

// hangar を Claude Code のセッションから起動したときにサーバの環境に入っている印。
const dirtyEnv: NodeJS.ProcessEnv = {
  ...process.env,
  CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc', CLAUDE_CODE_ENTRYPOINT: 'cli',
  HANGAR_RUN_ID: 'r1', HANGAR_TOKEN: 'secret', HANGAR_HOME: '/x',
};

const starts = (log: FakeOpencodeEvent[]): Extract<FakeOpencodeEvent, { ev: 'start' }>[] => log.filter((e): e is Extract<FakeOpencodeEvent, { ev: 'start' }> => e.ev === 'start');

// 偽の opencode を本当に起動して止める。
// Windows には SIGTERM が無く、interrupt の後は taskkill で木ごと強制で止めるので、偽の opencode に term の記録が残らない。
describe('ServeManager', () => {
  let dir: string;
  let managers: ServeManager[];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-serve-mgr-'));
    managers = [];
  });
  afterEach(async () => {
    for (const m of managers) await m.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const make = (fake: FakeOpencodeOptions = {}, deps: Partial<ServeManagerDeps> = {}): { m: ServeManager; logFile: string; requestsFile: string; registry: ServeRegistry } => {
    const { bin, logFile, requestsFile } = writeFakeOpencode(path.join(dir, 'oc'), fake);
    const registry = new ServeRegistry(path.join(dir, 'serves.json'));
    const m = new ServeManager({
      enabled: () => true,
      bin: () => bin,
      version: async () => '2.2.4',
      registry,
      env: dirtyEnv,
      killGraceMs: 300,
      lockDelaysMs: [20, 40, 80],
      ...deps,
    });
    managers.push(m);
    return { m, logFile, requestsFile, registry };
  };

  it('5 本を同時に頼んでも、起動は 1 本ずつ。前の 1 本が応答してから次を起動する', async () => {
    const { m, logFile } = make({ startDelayMs: 80 });
    const infos = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((id) => m.ensure(id)));
    expect(new Set(infos.map((i) => i.pid)).size).toBe(5);
    const log = readFakeOpencodeLog(logFile);
    expect(starts(log)).toHaveLength(5);
    expect(log.filter((e) => e.ev === 'exit')).toEqual([]);
    // 各起動は、ひとつ前の起動の待ち受けの後に始まる。
    const evs = log.filter((e) => e.ev === 'start' || e.ev === 'ready').map((e) => e.ev);
    expect(evs).toEqual(['start', 'ready', 'start', 'ready', 'start', 'ready', 'start', 'ready', 'start', 'ready']);
  });

  it('database is locked で落ちたら、間をあけて再起動する', async () => {
    const { m, logFile } = make({ failLockTimes: 2 });
    const info = await m.ensure('a');
    expect(isAlive(info.pid)).toBe(true);
    const log = readFakeOpencodeLog(logFile);
    expect(starts(log)).toHaveLength(3);
    expect(log.filter((e) => e.ev === 'exit').map((e) => e.ev === 'exit' && e.reason)).toEqual(['locked', 'locked']);
  });

  it('ロックが 3 回の再起動でも解けなければ諦める', async () => {
    const { m, logFile } = make({ failLockTimes: 10 });
    await expect(m.ensure('a')).rejects.toMatchObject({ reason: 'locked' });
    expect(starts(readFakeOpencodeLog(logFile))).toHaveLength(4);
  });

  it('env に CLAUDE で始まる鍵と HANGAR_* が 1 つも無く、パスワードは argv にも記録のファイルにも無い', async () => {
    const { m, logFile } = make();
    const info = await m.ensure('a');
    const [start] = starts(readFakeOpencodeLog(logFile));
    const keys = Object.keys(start?.env ?? {});
    expect(keys.filter((k) => k.startsWith('CLAUDE'))).toEqual([]);
    expect(keys.filter((k) => k.startsWith('HANGAR_'))).toEqual([]);
    expect(start?.env.OPENCODE_SERVER_PASSWORD).toBe(info.password);
    expect(start?.argv.some((a) => a.includes(info.password))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'serves.json'), 'utf8')).not.toContain(info.password);
    expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('serve は頼まれた会話のフォルダで起動し、止めるときの問い合わせも同じ場所を指す。hangar の作業フォルダにはならない', async () => {
    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    const { m, logFile, requestsFile } = make({ activeIds: ['ses_x'] });
    const info = await m.ensure('a', { directory: work });
    expect(info.directory).toBe(work);
    const [start] = starts(readFakeOpencodeLog(logFile));
    expect(fs.realpathSync(start!.cwd)).toBe(fs.realpathSync(work));
    expect(fs.realpathSync(start!.cwd)).not.toBe(fs.realpathSync(process.cwd()));
    await m.stop('a');
    const reqs = readFakeOpencodeRequests(requestsFile);
    expect(reqs.some((r) => r.path === '/api/session/ses_x/interrupt')).toBe(true);
    expect(reqs.filter((r) => r.directory !== work)).toEqual([]);
  });

  it('場所を言わずに頼まれた serve（選択肢とプロバイダーの問い合わせ）は、ホームで起動する', async () => {
    const { m, logFile } = make();
    const info = await m.ensure('a');
    expect(info.directory).toBe(os.homedir());
    const [start] = starts(readFakeOpencodeLog(logFile));
    expect(fs.realpathSync(start!.cwd)).toBe(fs.realpathSync(os.homedir()));
  });

  it('any は起きている serve のどれか 1 本を返す。1 本も無ければ null', async () => {
    const { m } = make();
    expect(m.any()).toBeNull();
    const a = await m.ensure('a');
    expect(m.any()).toEqual(a);
    await m.stop('a');
    expect(m.any()).toBeNull();
  });

  it('同じ会話を 2 度頼んでも 1 本だけ起動する', async () => {
    const { m, logFile } = make();
    const [a, b] = await Promise.all([m.ensure('a'), m.ensure('a')]);
    expect(a).toEqual(b);
    expect(await m.ensure('a')).toEqual(a);
    expect(starts(readFakeOpencodeLog(logFile))).toHaveLength(1);
  });

  it('止めるときは interrupt、SIGTERM の順。記録からも消す', async () => {
    const { m, logFile, registry } = make({ activeIds: ['ses_x', 'ses_y'] });
    const info = await m.ensure('a');
    expect(registry.list().map((r) => r.pid)).toEqual([info.pid]);
    await m.stop('a');
    expect(isAlive(info.pid)).toBe(false);
    const evs = readFakeOpencodeLog(logFile).filter((e) => e.ev === 'interrupt' || e.ev === 'term').map((e) => (e.ev === 'interrupt' ? `interrupt:${e.id}` : e.ev));
    expect(evs).toEqual(isWindows ? ['interrupt:ses_x', 'interrupt:ses_y'] : ['interrupt:ses_x', 'interrupt:ses_y', 'term']);
    expect(registry.list()).toEqual([]);
    expect(m.get('a')).toBeNull();
  });

  it('止めている途中に重ねて頼まれたら、どちらも止め終わるまで待つ', async () => {
    const { m } = make({ ignoreTerm: true });
    const info = await m.ensure('a');
    const first = m.stop('a');
    await m.stop('a');
    expect(isAlive(info.pid)).toBe(false);
    await first;
  });

  posixIt('SIGTERM で降りなければ、間をおいて SIGKILL で止める', async () => {
    const { m, logFile } = make({ ignoreTerm: true });
    const info = await m.ensure('a');
    const t0 = Date.now();
    await m.stop('a');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    expect(isAlive(info.pid)).toBe(false);
    expect(readFakeOpencodeLog(logFile).filter((e) => e.ev === 'term')).toHaveLength(1);
  });

  it('設定が切なら何も起動しない', async () => {
    const { m, logFile } = make({}, { enabled: () => false });
    await expect(m.ensure('a')).rejects.toBeInstanceOf(OpencodeDisabledError);
    expect(readFakeOpencodeLog(logFile)).toEqual([]);
  });

  it('起動のたびに版を見て、範囲の外なら知らせの種を出す。起動は止めない', async () => {
    const seeds: OpencodeVersionNoticeSeed[] = [];
    const { m } = make({}, { version: async () => '2.3.0', onVersionNotice: (s) => seeds.push(s) });
    await m.ensure('a');
    await m.ensure('b');
    expect(seeds).toEqual([
      { kind: 'opencode-version', version: '2.3.0', verdict: 'unverified' },
      { kind: 'opencode-version', version: '2.3.0', verdict: 'unverified' },
    ]);
  });

  it('1.x なら serve を起動せずに断り、入れ替えの手順を理由に載せる（#1009）', async () => {
    const seeds: OpencodeVersionNoticeSeed[] = [];
    const { m, logFile, registry } = make({}, { version: async () => 'opencode 1.19.6', onVersionNotice: (s) => seeds.push(s) });
    const e = await m.ensure('a').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OpencodeLegacyError);
    expect((e as Error).message).toContain('1.19.6');
    expect((e as Error).message).toContain('npm uninstall -g opencode-ai');
    expect((e as Error).message).toContain('npm install -g @opencode/cli');
    expect((e as Error).message).not.toContain('\n');
    expect(readFakeOpencodeLog(logFile)).toEqual([]);
    expect(registry.list()).toEqual([]);
    expect(seeds).toEqual([{ kind: 'opencode-version', version: 'opencode 1.19.6', verdict: 'legacy' }]);
  });

  it('確かめた範囲の版なら知らせない', async () => {
    const seeds: OpencodeVersionNoticeSeed[] = [];
    const { m } = make({}, { onVersionNotice: (s) => seeds.push(s) });
    await m.ensure('a');
    expect(seeds).toEqual([]);
  });

  it('serve が自分で終わったら、次の ensure で再起動する', async () => {
    const { m, logFile, registry } = make();
    const first = await m.ensure('a');
    killGroup(first.pid, 'SIGTERM');
    for (let i = 0; i < 50 && m.get('a'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(m.get('a')).toBeNull();
    expect(registry.list()).toEqual([]);
    const second = await m.ensure('a');
    expect(second.pid).not.toBe(first.pid);
    expect(starts(readFakeOpencodeLog(logFile))).toHaveLength(2);
  });

  it('stopAll は全部を止める', async () => {
    const { m, registry } = make();
    const infos = await Promise.all(['a', 'b'].map((id) => m.ensure(id)));
    await m.stopAll();
    for (const i of infos) expect(isAlive(i.pid)).toBe(false);
    expect(registry.list()).toEqual([]);
  });

  it('stopAll の keep が真の会話（動いている run）の serve は止めずに残し、記録にも残す', async () => {
    const { m, registry, logFile } = make({ activeIds: ['ses_x'] });
    const [a, b] = await Promise.all(['a', 'b'].map((id) => m.ensure(id)));
    await m.stopAll({ keep: (id) => id === 'a' });
    expect(isAlive(a!.pid)).toBe(true);
    expect(isAlive(b!.pid)).toBe(false);
    expect(registry.list().map((r) => r.sessionId)).toEqual(['a']);
    // 残した serve の作業は interrupt しない（返答の途中でも止めない）。interrupt は止めた b の 1 回だけ。
    expect(readFakeOpencodeLog(logFile).filter((e) => e.ev === 'interrupt')).toHaveLength(1);
    killGroup(a!.pid, 'SIGKILL');
  });

  it('合言葉の元を記録に残し、再起動た hangar は同じ鍵で合言葉を作り直して serve を引き継ぐ', async () => {
    const secrets = serveSecrets(dir);
    const first = make({}, { secrets });
    const info = await first.m.ensure('a');
    const rec = first.registry.list()[0]!;
    expect(rec.nonce).toEqual(expect.any(String));
    expect(fs.readFileSync(first.registry.file, 'utf8')).not.toContain(info.password);
    await first.m.stopAll({ keep: () => true });
    // 再起動。鍵のファイルから読み直す。
    const second = make({}, { secrets: serveSecrets(dir), watchMs: 50 });
    expect(second.m.adopt(adoptableServes(second.registry, (id) => id === 'a'))).toEqual(['a']);
    const got = second.m.get('a')!;
    expect(got).toMatchObject({ pid: info.pid, url: info.url, password: info.password, directory: info.directory });
    const r = await fetch(`${got.url}/api/session/active`, { headers: { authorization: authHeader(got.password) } });
    expect(r.status).toBe(200);
    await second.m.stop('a');
    expect(isAlive(info.pid)).toBe(false);
    expect(second.registry.list()).toEqual([]);
  });

  it('引き継いだ serve が自分で終わったら解除し、記録から消す', async () => {
    const secrets = serveSecrets(dir);
    const first = make({}, { secrets });
    const info = await first.m.ensure('a');
    await first.m.stopAll({ keep: () => true });
    const second = make({}, { secrets, watchMs: 20 });
    second.m.adopt(adoptableServes(second.registry, () => true));
    killGroup(info.pid, 'SIGKILL');
    for (let i = 0; i < 100 && second.m.get('a'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(second.m.get('a')).toBeNull();
    expect(second.registry.list()).toEqual([]);
  });

  it('合言葉の元の無い記録（前の版、secrets を持たない管理）は引き継がない', async () => {
    const first = make();
    const info = await first.m.ensure('a');
    await first.m.stopAll({ keep: () => true });
    expect(adoptableServes(first.registry, () => true)).toEqual([]);
    killGroup(info.pid, 'SIGKILL');
  });

  it('起動の前の掃除が済むまで、起動しない', async () => {
    let release!: () => void;
    const swept = new Promise<void>((r) => { release = r; });
    const { m, logFile } = make({}, { ready: swept });
    const p = m.ensure('a');
    await new Promise((r) => setTimeout(r, 100));
    expect(readFakeOpencodeLog(logFile)).toEqual([]);
    release();
    await p;
    expect(starts(readFakeOpencodeLog(logFile))).toHaveLength(1);
  });
});
