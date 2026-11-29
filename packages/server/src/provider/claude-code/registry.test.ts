import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFixtureClaudeDir, FIXTURE_CLAUDE_DIR, SESSION_ALPHA } from '../../../test/fixtures.ts';
import { REGISTRY_STATUS_GRACE_MS } from './compat/registry.ts';
import type { Drift } from './compat/types.ts';
import { goneOn, readRegistry, RegistryWatcher, UNREADABLE_CARRY_MS, WATCH_SETTLE_MS, watchDir, type WatchDir } from './registry.ts';

/** サンプルの登録の pid は実在しない。Windows の既定は動いていない pid の項目を読まないので、試験では全部読ませる。 */
const ALL_ALIVE = (): boolean => false;

describe('readRegistry', () => {
  it('json だけを読み、3 値の status と名前を返す', () => {
    expect(readRegistry(FIXTURE_CLAUDE_DIR)).toEqual([
      { sessionId: SESSION_ALPHA, status: 'busy', name: 'channels-cleanup', nameSource: 'user', cwd: '/Users/me/workspace/alpha', pid: 12345, entrypoint: 'cli', statusAt: 1788256800000, address: 'channels-cleanup' },
    ]);
  });
  it('バックグラウンドのセッションには jobId を、起動時刻があれば procStart を付ける', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.rmSync(path.join(sessions, '12345.json'));
      fs.writeFileSync(path.join(sessions, '7.json'), JSON.stringify({ pid: 7, sessionId: 'u-bg', cwd: '/x', status: 'idle', kind: 'bg', jobId: 'abcd1234', procStart: 'Wed Sep 30 07:07:49 2026' }));
      fs.writeFileSync(path.join(sessions, '8.json'), JSON.stringify({ pid: 8, sessionId: 'u-it', cwd: '/y', status: 'waiting', kind: 'interactive', procStart: 'Wed Sep 30 03:01:55 2026', entrypoint: 'cli' }));
      // bg でも jobId が無ければ attach できないので、バックグラウンドとは扱わない。
      fs.writeFileSync(path.join(sessions, '9.json'), JSON.stringify({ pid: 9, sessionId: 'u-nojob', cwd: '/z', status: 'idle', kind: 'bg' }));
      expect(readRegistry(dir)).toEqual([
        { sessionId: 'u-bg', status: 'idle', name: null, nameSource: null, cwd: '/x', pid: 7, background: { jobId: 'abcd1234' }, procStart: 'Wed Sep 30 07:07:49 2026' },
        { sessionId: 'u-it', status: 'waiting', name: null, nameSource: null, cwd: '/y', pid: 8, procStart: 'Wed Sep 30 03:01:55 2026', entrypoint: 'cli' },
        { sessionId: 'u-nojob', status: 'idle', name: null, nameSource: null, cwd: '/z', pid: 9 },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('Claude の行には agent を付けない。登録に同じ名前の欄があっても写さない', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.rmSync(path.join(sessions, '12345.json'));
      fs.writeFileSync(path.join(sessions, '7.json'), JSON.stringify({ pid: 7, sessionId: 'u-agent', cwd: '/x', status: 'idle', agent: 'opencode' }));
      const [l] = readRegistry(dir);
      expect(l).toEqual({ sessionId: 'u-agent', status: 'idle', name: null, nameSource: null, cwd: '/x', pid: 7 });
      expect('agent' in l!).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('本体が休みで裏の Bash だけが動いている（shell）は、作業中のまま裏だけの印を付ける', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.rmSync(path.join(sessions, '12345.json'));
      fs.writeFileSync(path.join(sessions, '7.json'), JSON.stringify({ pid: 7, sessionId: 'u-shell', cwd: '/x', status: 'shell' }));
      fs.writeFileSync(path.join(sessions, '8.json'), JSON.stringify({ pid: 8, sessionId: 'u-busy', cwd: '/y', status: 'busy' }));
      expect(readRegistry(dir, ALL_ALIVE)).toEqual([
        { sessionId: 'u-busy', status: 'busy', name: null, nameSource: null, cwd: '/y', pid: 8 },
        { sessionId: 'u-shell', status: 'busy', name: null, nameSource: null, cwd: '/x', pid: 7, aside: { shell: true, agents: 0 } },
      ]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('入力待ちの waitingFor を、許可・問い・そのほかに読み替えて写す。入力待ちでなければ写さない', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.rmSync(path.join(sessions, '12345.json'));
      fs.writeFileSync(path.join(sessions, '1.json'), JSON.stringify({ pid: 1, sessionId: 'u-p', cwd: '/a', status: 'waiting', waitingFor: 'permission prompt' }));
      fs.writeFileSync(path.join(sessions, '2.json'), JSON.stringify({ pid: 2, sessionId: 'u-q', cwd: '/b', status: 'waiting', waitingFor: 'input needed' }));
      fs.writeFileSync(path.join(sessions, '3.json'), JSON.stringify({ pid: 3, sessionId: 'u-d', cwd: '/c', status: 'waiting', waitingFor: 'dialog open' }));
      // 抜けた後に値が残っていても、入力待ちでなければ写さない。
      fs.writeFileSync(path.join(sessions, '4.json'), JSON.stringify({ pid: 4, sessionId: 'u-i', cwd: '/d', status: 'idle', waitingFor: 'permission prompt' }));
      expect(readRegistry(dir).map((l) => [l.sessionId, l.waitingFor])).toEqual([['u-d', 'other'], ['u-i', undefined], ['u-p', 'permission'], ['u-q', 'question']]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('動きが変わった時刻（statusUpdatedAt）があれば statusAt に写す', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.rmSync(path.join(sessions, '12345.json'));
      fs.writeFileSync(path.join(sessions, '7.json'), JSON.stringify({ pid: 7, sessionId: 'u-at', cwd: '/x', status: 'busy', statusUpdatedAt: 1791350329516 }));
      fs.writeFileSync(path.join(sessions, '8.json'), JSON.stringify({ pid: 8, sessionId: 'u-bad', cwd: '/y', status: 'busy', statusUpdatedAt: 'x' }));
      expect(readRegistry(dir, ALL_ALIVE)).toEqual([
        { sessionId: 'u-at', status: 'busy', name: null, nameSource: null, cwd: '/x', pid: 7, statusAt: 1791350329516 },
        { sessionId: 'u-bad', status: 'busy', name: null, nameSource: null, cwd: '/y', pid: 8 },
      ]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('読み直しのたびに、裏だけの印を足す関数を通す', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const w = new RegistryWatcher(dir, 1_000_000, ALL_ALIVE, (live) => live.map((l) => ({ ...l, aside: { shell: false, agents: 2 } })));
      w.start();
      expect(w.current()[0]!.aside).toEqual({ shell: false, agents: 2 });
      w.stop();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('ディレクトリが無ければ空', () => {
    expect(readRegistry('/nonexistent')).toEqual([]);
  });
  it('配列や null の登録は読まずにずれとして知らせ、ほかの登録は読み続ける', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.writeFileSync(path.join(sessions, '7.json'), '[]');
      fs.writeFileSync(path.join(sessions, '8.json'), 'null');
      const seen: Drift[] = [];
      expect(readRegistry(dir, ALL_ALIVE, (_k, _a, ds) => seen.push(...ds)).map((l) => l.sessionId)).toEqual([SESSION_ALPHA]);
      expect(seen).toEqual([
        { contract: 'registry', value: 'entry=(not-object)', version: null },
        { contract: 'registry', value: 'entry=(not-object)', version: null },
      ]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('知らない status は作業中として読み、登録の版を添えてずれとして知らせる', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.rmSync(path.join(sessions, '12345.json'));
      fs.writeFileSync(path.join(sessions, '7.json'), JSON.stringify({ pid: 7, sessionId: 'u-new', cwd: '/x', status: 'thinking', version: '2.1.300' }));
      const seen: Drift[] = [];
      expect(readRegistry(dir, ALL_ALIVE, (_k, _a, ds) => seen.push(...ds))).toEqual([{ sessionId: 'u-new', status: 'busy', name: null, nameSource: null, cwd: '/x', pid: 7 }]);
      expect(seen).toEqual([{ contract: 'registry', value: 'status=thinking', version: '2.1.300' }]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('readRegistry の宛先（address）', () => {
  it('名前が 1 つだけなら名前そのもの、重なれば [ref] を添え、名前が無ければ付けない', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.rmSync(path.join(sessions, '12345.json'));
      const put = (pid: number, sessionId: string, name: string | undefined, sock?: string) =>
        fs.writeFileSync(path.join(sessions, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: '/w', status: 'idle', ...(name ? { name } : {}), ...(sock ? { messagingSocketPath: sock } : {}) }));
      put(1, 'u-a', 'solo', '/tmp/cc-socks/1.sock');
      put(2, 'u-b', 'agent-hangar-ae', '/tmp/cc-socks/89008.sock');
      put(3, 'u-c', 'agent-hangar-ae', '/tmp/cc-socks/15338.sock');
      // 重なっていてもソケットが無ければ ref を作れないので、名前だけにする。
      put(4, 'u-d', 'twin');
      put(5, 'u-e', 'twin');
      put(6, 'u-f', undefined, '/tmp/cc-socks/6.sock');
      const by = Object.fromEntries(readRegistry(dir, ALL_ALIVE).map((l) => [l.sessionId, l.address]));
      expect(by).toEqual({ 'u-a': 'solo', 'u-b': 'agent-hangar-ae [7cb314]', 'u-c': 'agent-hangar-ae [11e520]', 'u-d': 'twin', 'u-e': 'twin', 'u-f': undefined });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RegistryWatcher', () => {
  let dir: string;
  beforeEach(() => { dir = copyFixtureClaudeDir(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('読めないディレクトリでも落ちず、読めるようになったら通知する', () => {
    const sessions = path.join(dir, 'sessions');
    fs.rmSync(path.join(sessions, '12345.json'));
    fs.chmodSync(sessions, 0o000);
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE);
    const seen: unknown[] = [];
    w.onChange((l) => seen.push(l));
    try {
      expect(() => w.start()).not.toThrow();
      expect(() => vi.advanceTimersByTime(1500)).not.toThrow();
      expect(seen).toHaveLength(0);
      fs.chmodSync(sessions, 0o700);
      fs.writeFileSync(path.join(sessions, '99.json'), JSON.stringify({ pid: 99, sessionId: SESSION_ALPHA, cwd: '/x', status: 'idle' }));
      vi.advanceTimersByTime(500);
      expect(seen).toHaveLength(1);
    } finally {
      fs.chmodSync(sessions, 0o700);
      w.stop();
    }
  });

  it('変化したときだけ通知する', () => {
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE);
    const seen: unknown[] = [];
    w.onChange((l) => seen.push(l));
    w.start();
    expect(w.current()).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(seen).toHaveLength(0);
    const file = path.join(dir, 'sessions/12345.json');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...rec, status: 'idle' }));
    vi.advanceTimersByTime(500);
    expect(seen).toHaveLength(1);
    expect((seen[0] as { status: string }[])[0]!.status).toBe('idle');
    fs.rmSync(file);
    vi.advanceTimersByTime(500);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual([]);
    w.stop();
  });

  // Claude Code は、一時のファイルからの改名に失敗すると、登録をその場で書き直す（切り詰めてから書く）。
  // その間に読むと、中身が空か途中までになる。消えたと読むと、終わったセッションとして待っている問いまで消える。
  it('書きかけで読めない登録は、前に読めた中身のまま続け、知らせない', () => {
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE);
    const seen: unknown[] = [];
    w.onChange((l) => seen.push(l));
    w.start();
    const before = w.current();
    expect(before).toHaveLength(1);
    const file = path.join(dir, 'sessions/12345.json');
    const text = fs.readFileSync(file, 'utf8');
    for (const partial of ['', text.slice(0, 20)]) {
      fs.writeFileSync(file, partial);
      vi.advanceTimersByTime(500);
      expect(w.current()).toEqual(before);
      fs.writeFileSync(file, text);
      vi.advanceTimersByTime(500);
    }
    expect(seen).toEqual([]);
    w.stop();
  });

  it('読めないままが続けば、その登録は読まない', () => {
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE);
    const seen: unknown[] = [];
    w.onChange((l) => seen.push(l));
    w.start();
    fs.writeFileSync(path.join(dir, 'sessions/12345.json'), '{"pid":');
    vi.advanceTimersByTime(500);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(5000);
    expect(seen).toEqual([[]]);
    expect(w.current()).toEqual([]);
    w.stop();
  });

  it('はじめから読めない登録は読まない。消えた登録は次の読み直しで外す', () => {
    const sessions = path.join(dir, 'sessions');
    fs.writeFileSync(path.join(sessions, '99.json'), '{"pid":');
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE);
    w.start();
    expect(w.current().map((l) => l.pid)).toEqual([12345]);
    fs.rmSync(path.join(sessions, '12345.json'));
    vi.advanceTimersByTime(500);
    expect(w.current()).toEqual([]);
    w.stop();
  });

  it('ずれは登録が変わったときだけ数え、同じ登録の読み直しでは数えない', () => {
    const file = path.join(dir, 'sessions/12345.json');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...rec, status: 'thinking' }));
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    w.start();
    vi.advanceTimersByTime(1500);
    expect(seen.map((d) => d.value)).toEqual(['status=thinking']);
    fs.writeFileSync(file, JSON.stringify({ ...rec, status: 'thinking', statusUpdatedAt: rec.statusUpdatedAt + 1 }));
    vi.advanceTimersByTime(500);
    expect(seen.map((d) => d.value)).toEqual(['status=thinking', 'status=thinking']);
    w.stop();
  });

  // Claude Code は、登録を status の無い形で書き始め、REPL の画面ができてから status を足す。
  // 新しく始めたときは 100 ミリ秒ほど後（2.1.295 と 2.1.296 で確かめた）、再開したときは 4〜10 秒後だった（2.1.300、2026-10-16）。
  // 機械が混んでいると、その間に続けて何度も読むことがある（2026-10-10 に、続けて 2 回の欠けがこれで記録された）。
  // 欠けは、登録が書かれてから猶予（REGISTRY_STATUS_GRACE_MS）を過ぎても続いているときだけ数える。
  const withoutStatus = (over: Record<string, unknown> = {}): Record<string, unknown> => {
    const { status: _s, ...rec } = JSON.parse(fs.readFileSync(path.join(dir, 'sessions/12345.json'), 'utf8')) as Record<string, unknown>;
    return { ...rec, ...over };
  };
  const write = (rec: Record<string, unknown>): void => fs.writeFileSync(path.join(dir, 'sessions/12345.json'), JSON.stringify(rec));

  it('書かれたばかりの登録の status の欠けは、猶予の間は何度続いても数えない', () => {
    const fresh = withoutStatus({ startedAt: Date.now() });
    write(fresh);
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    w.start();
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS - 500);
    expect(seen).toEqual([]);
    write({ ...fresh, status: 'idle' });
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS * 2);
    expect(seen).toEqual([]);
    w.stop();
  });

  it('猶予を過ぎても欠けている status は 1 件だけ数え、欠けたままの読み直しでは数えない', () => {
    write(withoutStatus({ startedAt: Date.now() }));
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    w.start();
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS - 500);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(500);
    expect(seen.map((d) => d.value)).toEqual(['status=(missing)']);
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS * 2);
    expect(seen).toHaveLength(1);
    w.stop();
  });

  it('前から書かれている登録の欠けは、最初の読み取りで数える', () => {
    // hangar を起動し直したとき、ずっと前から status の無い登録は待たない。
    write(withoutStatus({ startedAt: Date.now() - REGISTRY_STATUS_GRACE_MS - 1 }));
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    w.start();
    expect(seen.map((d) => d.value)).toEqual(['status=(missing)']);
    w.stop();
  });

  it('startedAt が無いか先の時刻なら、hangar が初めて見た時から猶予を数える', () => {
    for (const over of [{ startedAt: undefined }, { startedAt: Date.now() + 60_000 }, { startedAt: 'x' }]) {
      write(withoutStatus(over));
      const seen: Drift[] = [];
      const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
      w.start();
      vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS - 500);
      expect(seen, JSON.stringify(over)).toEqual([]);
      vi.advanceTimersByTime(500);
      expect(seen.map((d) => d.value), JSON.stringify(over)).toEqual(['status=(missing)']);
      w.stop();
    }
  });

  it('同じ pid のファイルでも、会話が変われば猶予を数え直す', () => {
    write(withoutStatus({ sessionId: 'u-a', startedAt: undefined }));
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    w.start();
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS - 500);
    write(withoutStatus({ sessionId: 'u-b', startedAt: undefined }));
    vi.advanceTimersByTime(1000);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS);
    expect(seen.map((d) => d.value)).toEqual(['status=(missing)']);
    w.stop();
  });

  it('status の欠けが続いている登録は、renoteDrifts() の後に 1 回だけ数え直す', () => {
    write(withoutStatus({ startedAt: Date.now() - REGISTRY_STATUS_GRACE_MS - 1 }));
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    w.start();
    vi.advanceTimersByTime(1000);
    expect(seen).toHaveLength(1);
    w.renoteDrifts();
    vi.advanceTimersByTime(1500);
    expect(seen.map((d) => d.value)).toEqual(['status=(missing)', 'status=(missing)']);
    w.stop();
  });

  it('猶予を過ぎて数えた欠けも、後で同じ登録に status が見えたら記録から落とす', () => {
    // 再開した会話が重く、画面ができるまでに猶予を過ぎたときである。遅かっただけで、形のずれではない。
    const slow = withoutStatus({ startedAt: Date.now() });
    write(slow);
    const seen: Drift[] = [];
    const settled: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d), settle: (d) => settled.push(d) });
    w.start();
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS);
    expect(seen.map((d) => d.value)).toEqual(['status=(missing)']);
    expect(settled).toEqual([]);
    write({ ...slow, status: 'idle' });
    vi.advanceTimersByTime(500);
    expect(settled.map((d) => d.value)).toEqual(['status=(missing)']);
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS);
    expect(settled).toHaveLength(1);
    expect(seen).toHaveLength(1);
    w.stop();
  });

  it('ほかの登録で欠けが続いているか、欠けたまま登録が無くなったなら、記録から落とさない', () => {
    const sessions = path.join(dir, 'sessions');
    const slow = withoutStatus({ startedAt: Date.now() });
    write(slow);
    fs.writeFileSync(path.join(sessions, '7.json'), JSON.stringify({ ...slow, pid: 7, sessionId: 'u-other' }));
    const settled: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: () => {}, settle: (d) => settled.push(d) });
    w.start();
    vi.advanceTimersByTime(REGISTRY_STATUS_GRACE_MS);
    write({ ...slow, status: 'idle' });
    vi.advanceTimersByTime(500);
    expect(settled).toEqual([]);
    fs.rmSync(path.join(sessions, '7.json'));
    vi.advanceTimersByTime(500);
    expect(settled).toEqual([]);
    w.stop();
  });

  it('ほかのずれは、1 回の読み取りでも数える', () => {
    // 一瞬だけ欠けうるのは status だけで、知らない status、無い sessionId と pid は待たない。
    const file = path.join(dir, 'sessions/12345.json');
    const { pid: _p, ...rec } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...rec, status: 'thinking' }));
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    w.start();
    expect(seen.map((d) => d.value)).toEqual(['pid=(missing)', 'status=thinking']);
    w.stop();
  });

  it('renoteDrifts() の後は、登録が同じでも次の読み直しで 1 回だけ数え直す', () => {
    // ずれの記録がローカルの版の変化で空になったとき、残っている登録のずれを数え直すために使う。
    const file = path.join(dir, 'sessions/12345.json');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...rec, status: 'thinking' }));
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    const changes: unknown[] = [];
    w.onChange((l) => changes.push(l));
    w.start();
    vi.advanceTimersByTime(1000);
    expect(seen.map((d) => d.value)).toEqual(['status=thinking']);
    w.renoteDrifts();
    vi.advanceTimersByTime(1500);
    expect(seen.map((d) => d.value)).toEqual(['status=thinking', 'status=thinking']);
    // 登録は変わっていないので、live の知らせは出さない。
    expect(changes).toEqual([]);
    w.stop();
  });

  it('読み飛ばす登録が動いているセッションの隣に増えたら、live が変わらなくても 1 回だけ数える', () => {
    const seen: Drift[] = [];
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: (d) => seen.push(d) });
    w.start();
    vi.advanceTimersByTime(1000);
    expect(seen).toEqual([]);
    fs.writeFileSync(path.join(dir, 'sessions/7.json'), '[]');
    vi.advanceTimersByTime(500);
    expect(seen).toEqual([{ contract: 'registry', value: 'entry=(not-object)', version: null }]);
    vi.advanceTimersByTime(1500);
    expect(seen).toHaveLength(1);
    w.stop();
  });

  it('ずれの受け口が投げても、登録の読み取りと通知は続ける', () => {
    const file = path.join(dir, 'sessions/12345.json');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...rec, status: 'thinking' }));
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, { note: () => { throw new Error('sink'); } });
    const changes: unknown[] = [];
    w.onChange((l) => changes.push(l));
    try {
      expect(() => w.start()).not.toThrow();
      // 知らない status は作業中と読む。
      expect(w.current().map((l) => l.status)).toEqual(['busy']);
      // 登録が変わり、読み飛ばす登録のずれも出る。受け口はまた投げる。
      fs.writeFileSync(file, JSON.stringify({ ...rec, status: 'idle' }));
      fs.writeFileSync(path.join(dir, 'sessions/7.json'), '[]');
      expect(() => vi.advanceTimersByTime(500)).not.toThrow();
      expect(w.current().map((l) => l.status)).toEqual(['idle']);
      expect(changes).toHaveLength(1);
    } finally {
      w.stop();
    }
  });

  it('登録が同じなら、裏だけの印などの付け足しが変わってもずれを数え直さない', () => {
    const file = path.join(dir, 'sessions/12345.json');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...rec, status: 'thinking' }));
    const seen: Drift[] = [];
    let n = 0;
    // 読み直しのたびに出力が変わる（本文の索引が進むと印が変わるのと同じ）。登録のファイルは変わらない。
    const enrich = (live: ReturnType<typeof readRegistry>) => live.map((l) => ({ ...l, aside: { shell: false, agents: ++n } }));
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, enrich, { note: (d) => seen.push(d) });
    const changes: unknown[] = [];
    w.onChange((l) => changes.push(l));
    w.start();
    vi.advanceTimersByTime(2000);
    expect(changes.length).toBeGreaterThan(1);
    expect(seen.map((d) => d.value)).toEqual(['status=thinking']);
    w.stop();
  });

  it('読めないままの登録は、読み直しの回数ではなく時間（UNREADABLE_CARRY_MS）で見切る', () => {
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, NO_SINK, { idleMs: 5000, watch: fakeWatch().watch });
    const seen: unknown[] = [];
    w.onChange((l) => seen.push(l));
    w.start();
    fs.writeFileSync(path.join(dir, 'sessions/12345.json'), '{"pid":');
    // 監視の知らせが続けて来て、短い間に何度読み直しても、見切るのは時間が過ぎてからである。
    for (let i = 0; i < 10; i++) { w.kick(0); vi.advanceTimersByTime(0); }
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(UNREADABLE_CARRY_MS + 500);
    w.kick(0);
    vi.advanceTimersByTime(0);
    expect(seen).toEqual([[]]);
    w.stop();
  });
});

/** 監視の代わり。fire で「ディレクトリが変わった」を、fail で監視の故障を起動する。 */
function fakeWatch(o: { unavailable?: boolean } = {}) {
  const handlers: { event: () => void; error: () => void }[] = [];
  let attaches = 0;
  let closes = 0;
  const watch: WatchDir = (_dir, event, error) => {
    attaches++;
    if (o.unavailable) return null;
    const h = { event, error };
    handlers.push(h);
    return { close: () => { closes++; handlers.splice(handlers.indexOf(h), 1); } };
  };
  return {
    watch,
    fire: () => { for (const h of [...handlers]) h.event(); },
    fail: () => { for (const h of [...handlers]) h.error(); },
    get attaches() { return attaches; },
    get closes() { return closes; },
  };
}

const NO_SINK = { note: () => {} };

/**
 * 待機中に読み直しを減らす（2026-10-14、0.6.1）。
 * 登録のディレクトリを監視できている間は、全部が休みか入力待ちなら idleMs ごとにしか読まない。
 * 変化は監視の知らせで WATCH_SETTLE_MS のうちに取得する。作業中が 1 つでもあれば、裏だけの印のために intervalMs ごとに読む。
 */
describe('RegistryWatcher（監視と周期）', () => {
  let dir: string;
  const file = () => path.join(dir, 'sessions/12345.json');
  const setStatus = (status: string) => {
    const rec = JSON.parse(fs.readFileSync(file(), 'utf8'));
    fs.writeFileSync(file(), JSON.stringify({ ...rec, status }));
  };
  /** 読み直しの回数。足し付け（enrich）は読み直しのたびに 1 回通る。 */
  const counting = () => {
    const c = { reads: 0 };
    return { c, enrich: (l: ReturnType<typeof readRegistry>) => { c.reads++; return l; } };
  };
  beforeEach(() => { dir = copyFixtureClaudeDir(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('監視できていて全部が休みなら、idleMs ごとにしか読まない', () => {
    setStatus('idle');
    const { c, enrich } = counting();
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, enrich, NO_SINK, { idleMs: 2000, watch: fakeWatch().watch });
    w.start();
    expect(c.reads).toBe(1);
    vi.advanceTimersByTime(1999);
    expect(c.reads).toBe(1);
    vi.advanceTimersByTime(1);
    expect(c.reads).toBe(2);
    vi.advanceTimersByTime(10_000);
    expect(c.reads).toBe(7);
    w.stop();
  });

  it('入力待ちだけでも idleMs ごとにしか読まない。許可の中身は kick で取得する', () => {
    setStatus('waiting');
    const { c, enrich } = counting();
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, enrich, NO_SINK, { idleMs: 2000, watch: fakeWatch().watch });
    w.start();
    vi.advanceTimersByTime(2000);
    expect(c.reads).toBe(2);
    w.kick(0);
    vi.advanceTimersByTime(0);
    expect(c.reads).toBe(3);
    w.stop();
  });

  it('作業中が 1 つでもあれば intervalMs ごとに読む（裏だけの印は本文の索引で変わる）', () => {
    setStatus('busy');
    const { c, enrich } = counting();
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, enrich, NO_SINK, { idleMs: 2000, watch: fakeWatch().watch });
    w.start();
    vi.advanceTimersByTime(2000);
    expect(c.reads).toBe(5);
    w.stop();
  });

  it('休みから入力待ちへの変化は、監視の知らせから WATCH_SETTLE_MS のうちに知らせる（入力待ちの知らせの遅れの上限）', () => {
    setStatus('idle');
    const fw = fakeWatch();
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, NO_SINK, { idleMs: 2000, watch: fw.watch });
    const seen: { status: string }[][] = [];
    w.onChange((l) => seen.push(l));
    w.start();
    vi.advanceTimersByTime(300);
    setStatus('waiting');
    fw.fire();
    fw.fire();
    vi.advanceTimersByTime(WATCH_SETTLE_MS);
    expect(seen.map((l) => l[0]!.status)).toEqual(['waiting']);
    expect(WATCH_SETTLE_MS).toBeLessThanOrEqual(100);
    w.stop();
  });

  it('監視の知らせが来なくても、作業中からの変化は intervalMs、休みからの変化は idleMs のうちに取得する', () => {
    setStatus('busy');
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, undefined, NO_SINK, { idleMs: 2000, watch: fakeWatch().watch });
    const seen: { status: string }[][] = [];
    w.onChange((l) => seen.push(l));
    w.start();
    setStatus('waiting');
    vi.advanceTimersByTime(500);
    expect(seen.map((l) => l[0]!.status)).toEqual(['waiting']);
    setStatus('idle');
    vi.advanceTimersByTime(2000);
    expect(seen.map((l) => l[0]!.status)).toEqual(['waiting', 'idle']);
    setStatus('busy');
    vi.advanceTimersByTime(2000);
    expect(seen.map((l) => l[0]!.status)).toEqual(['waiting', 'idle', 'busy']);
    w.stop();
  });

  it('監視できないあいだは intervalMs ごとに読み、監視を付け直し続ける', () => {
    setStatus('idle');
    const fw = fakeWatch({ unavailable: true });
    const { c, enrich } = counting();
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, enrich, NO_SINK, { idleMs: 2000, watch: fw.watch });
    w.start();
    vi.advanceTimersByTime(2000);
    expect(c.reads).toBe(5);
    expect(fw.attaches).toBe(5);
    w.stop();
  });

  it('監視が壊れたら閉じて、速い周期に戻し、次の読み直しで付け直す', () => {
    setStatus('idle');
    const fw = fakeWatch();
    const { c, enrich } = counting();
    const w = new RegistryWatcher(dir, 500, ALL_ALIVE, enrich, NO_SINK, { idleMs: 2000, watch: fw.watch });
    w.start();
    expect(fw.attaches).toBe(1);
    fw.fail();
    expect(fw.closes).toBe(1);
    vi.advanceTimersByTime(500);
    expect(c.reads).toBe(2);
    expect(fw.attaches).toBe(2);
    // 付け直せたので、また idleMs ごとに戻る。
    vi.advanceTimersByTime(1999);
    expect(c.reads).toBe(2);
    vi.advanceTimersByTime(1);
    expect(c.reads).toBe(3);
    w.stop();
    expect(fw.closes).toBe(2);
  });

  it('本物の監視（watchDir）は、登録のディレクトリへの書き込みを知らせる', async () => {
    vi.useRealTimers();
    const sessions = path.join(dir, 'sessions');
    let events = 0;
    const h = watchDir(sessions, () => { events++; }, () => {});
    expect(h).not.toBeNull();
    try {
      // 監視が付くまでの間に書いた分を取りこぼす OS がある（macOS の FSEvents）。到着するまで書き直す。
      // 試験を並べて走らせると知らせが遅れることがあるので、長めに待つ。
      for (let i = 0; i < 200 && events === 0; i++) {
        if (i % 20 === 0) fs.writeFileSync(path.join(sessions, `${777 + i}.json`), '{}');
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(events).toBeGreaterThan(0);
    } finally {
      h?.close();
    }
    expect(watchDir(path.join(dir, 'no-such-dir'), () => {}, () => {})).toBeNull();
  }, 20_000);
});

// Windows では claude を穏やかに止める手段が無く、止めた claude は自分の登録を消せない。
// 残った登録を「動いている」と読むと、引き取りも再開も「hangar の外で動いている」と断ってしまう。
describe('readRegistry（消えたプロセスの登録）', () => {
  it('isGone が真を返す pid の項目は読まない。既定では全部読む', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      fs.rmSync(path.join(sessions, '12345.json'));
      fs.writeFileSync(path.join(sessions, '7.json'), JSON.stringify({ pid: 7, sessionId: 'u-dead', cwd: '/x', status: 'idle' }));
      fs.writeFileSync(path.join(sessions, '8.json'), JSON.stringify({ pid: 8, sessionId: 'u-alive', cwd: '/y', status: 'idle' }));
      expect(readRegistry(dir).map((l) => l.sessionId)).toEqual(['u-alive', 'u-dead']);
      expect(readRegistry(dir, (pid) => pid === 7).map((l) => l.sessionId)).toEqual(['u-alive']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('Windows では、動いていない pid を消えたと見る。ほかの OS では見ない', () => {
    // 動いている pid（この試験のプロセス）と、動いていない pid。
    expect(goneOn('win32')(process.pid)).toBe(false);
    expect(goneOn('win32')(2 ** 30)).toBe(true);
    expect(goneOn('darwin')(2 ** 30)).toBe(false);
    expect(goneOn('linux')(2 ** 30)).toBe(false);
    // pid が読めなかった項目（0）は、消えたとは決めない。
    expect(goneOn('win32')(0)).toBe(false);
  });
});

// OS を再起動すると、止めずに残った登録の pid が別のプロセス（svchost など）に使い回される（#592）。
// pid が動いているかだけで見ると、止まっている会話を「外部ターミナルで実行中」と読み、取り込みも再開もできない。
describe('readRegistry（使い回された pid の登録）', () => {
  const BOOT = Date.UTC(2026, 10, 6, 11, 26, 37);
  /** 起動より前と後の、Windows の procStart（1601 年からの 100 ナノ秒単位）。 */
  const ft = (ms: number) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n);
  const lstart = (ms: number) => new Date(ms).toUTCString().replace(/^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\S+) GMT$/, (_m, w: string, d: string, mo: string, y: string, t: string) => `${w} ${mo} ${d.replace(/^0/, ' ')} ${t} ${y}`);
  const alive = () => true;
  const noReuse = { reused: () => false };

  it('Windows では、OS の起動より前に始まった登録は、pid が動いていても消えたと見る', () => {
    const gone = goneOn('win32', { bootedAt: () => BOOT, alive, reuse: noReuse });
    expect(gone(42, { procStart: ft(BOOT - 3_600_000) })).toBe(true);
    expect(gone(42, { procStart: ft(BOOT - 60_000) })).toBe(true);
    expect(gone(42, { procStart: ft(BOOT + 60_000) })).toBe(false);
  });

  // macOS と Linux の稼働時間は、VM の一時停止や WSL2 のホストのスリープで止まり、起動の時刻が後ろへずれうる。
  // ずれると動いている会話を丸ごと外すので、起動の時刻では見ない。ここの claude は止まるときに登録を自分で消す。
  it('macOS と Linux では、OS の起動より前の登録でも消えたとは見ない', () => {
    for (const p of ['darwin', 'linux'] as const) {
      const gone = goneOn(p, { bootedAt: () => BOOT, alive, reuse: noReuse });
      expect(gone(42, { procStart: lstart(BOOT - 3_600_000) }), p).toBe(false);
      expect(gone(42, { writtenAt: BOOT - 3_600_000 }), p).toBe(false);
    }
  });

  it('起動の直前の数十秒は、稼働時間の誤差とみて消えたとは決めない', () => {
    const gone = goneOn('win32', { bootedAt: () => BOOT, alive, reuse: noReuse });
    expect(gone(42, { procStart: ft(BOOT - 5_000) })).toBe(false);
  });

  it('procStart が無いか読めなければ、最後に書かれた時刻で見る。時計の飛びに備えて余裕を 10 分取る。どちらも無ければ決めない', () => {
    const gone = goneOn('win32', { bootedAt: () => BOOT, alive, reuse: noReuse });
    expect(gone(42, { writtenAt: BOOT - 3_600_000 })).toBe(true);
    expect(gone(42, { procStart: 'garbage', writtenAt: BOOT - 3_600_000 })).toBe(true);
    expect(gone(42, { writtenAt: BOOT - 11 * 60_000 })).toBe(true);
    expect(gone(42, { writtenAt: BOOT - 9 * 60_000 })).toBe(false);
    expect(gone(42, { writtenAt: BOOT + 60_000 })).toBe(false);
    expect(gone(42, {})).toBe(false);
    expect(gone(42)).toBe(false);
  });

  it('Windows では、動いている pid でも、そのプロセスの起動時刻が procStart と違えば使い回しと見る', () => {
    const asked: [number, string][] = [];
    const reuse = { reused: (pid: number, s: string) => { asked.push([pid, s]); return pid === 12156; } };
    const gone = goneOn('win32', { bootedAt: () => BOOT, alive, reuse });
    expect(gone(12156, { procStart: ft(BOOT + 60_000) })).toBe(true);
    expect(gone(39096, { procStart: ft(BOOT + 60_000) })).toBe(false);
    // procStart が無ければ聞けない。
    expect(gone(12156, {})).toBe(false);
    expect(asked.map(([p]) => p)).toEqual([12156, 39096]);
  });

  it('macOS と Linux では、そのプロセスの起動時刻を聞かない（動いているかも見ない、いまの動きのまま）', () => {
    let asked = 0;
    const reuse = { reused: () => { asked++; return true; } };
    for (const p of ['darwin', 'linux'] as const) {
      const gone = goneOn(p, { bootedAt: () => BOOT, alive: () => false, reuse });
      expect(gone(12156, { procStart: lstart(BOOT + 60_000) })).toBe(false);
      expect(gone(12156, { procStart: lstart(BOOT - 3_600_000) })).toBe(false);
    }
    expect(asked).toBe(0);
  });

  it('readRegistry は、isGone に procStart と最後に書かれた時刻を渡す。登録のファイルは消さない', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
      const stale = { pid: 12156, sessionId: 'u-stale', cwd: '/x', status: 'idle', procStart: ft(BOOT - 3_600_000), startedAt: BOOT - 3_600_000, updatedAt: BOOT - 60_000, statusUpdatedAt: BOOT - 120_000 };
      const fresh = { pid: 39096, sessionId: 'u-fresh', cwd: '/y', status: 'idle', startedAt: BOOT + 60_000 };
      // 秒の単位で書かれたようなおかしな時刻（1e12 未満）は、最後に書かれた時刻に数えない。
      const odd = { pid: 777, sessionId: 'u-odd', cwd: '/z', status: 'idle', startedAt: Math.floor(BOOT / 1000), updatedAt: BOOT + 60_000 };
      fs.writeFileSync(path.join(sessions, '12156.json'), JSON.stringify(stale));
      fs.writeFileSync(path.join(sessions, '39096.json'), JSON.stringify(fresh));
      fs.writeFileSync(path.join(sessions, '777.json'), JSON.stringify({ ...odd, updatedAt: undefined }));
      const seen: unknown[] = [];
      const isGone = (pid: number, stamp?: unknown) => { seen.push([pid, stamp]); return false; };
      readRegistry(dir, isGone);
      // 読む順は OS によって違うので、pid ごとに見る。
      expect(new Map(seen as [number, unknown][])).toEqual(new Map([[12156, { procStart: stale.procStart, writtenAt: BOOT - 60_000 }], [39096, { writtenAt: BOOT + 60_000 }], [777, {}]]));
      expect(readRegistry(dir, goneOn('win32', { bootedAt: () => BOOT, alive, reuse: noReuse })).map((l) => l.sessionId)).toEqual(['u-fresh', 'u-odd']);
      expect(fs.readdirSync(sessions).sort()).toEqual(['12156.json', '39096.json', '777.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 止める候補を決めるとき（boot/runs.ts の parkedIds）も、監視と同じ判定で読む。
  it('RegistryWatcher.readNow は、その場で読み直し、監視と同じ isGone を通す', () => {
    const dir = copyFixtureClaudeDir();
    try {
      const sessions = path.join(dir, 'sessions');
      for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
      fs.writeFileSync(path.join(sessions, '7.json'), JSON.stringify({ pid: 7, sessionId: 'u-dead', cwd: '/x', status: 'idle' }));
      fs.writeFileSync(path.join(sessions, '8.json'), JSON.stringify({ pid: 8, sessionId: 'u-alive', cwd: '/y', status: 'idle' }));
      const w = new RegistryWatcher(dir, 1_000_000, (pid) => pid === 7);
      expect(w.readNow().map((l) => l.sessionId)).toEqual(['u-alive']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
