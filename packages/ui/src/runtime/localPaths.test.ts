import { describe, expect, it, vi } from 'vitest';
import { createLocalPathResolver, NOT_FOUND_TTL_MS } from './localPaths.ts';

describe('createLocalPathResolver', () => {
  it('同じ会話の候補をまとめて 1 回で聞き、在ったものと無かったものを覚える', async () => {
    let t = 0;
    const jobs: (() => void)[] = [];
    const fetch = vi.fn(async (_sid: string, paths: string[]) => ({ paths: paths.filter((p) => p === '/a/b').map((p) => ({ path: p, length: p.length, kind: 'dir' as const })) }));
    const r = createLocalPathResolver(fetch, { now: () => t, schedule: (fn) => jobs.push(fn) });
    const seen = vi.fn();
    r.subscribe(seen);
    r.request('s1', '/a/b');
    r.request('s1', '/x/y');
    r.request('s1', '/a/b');
    expect(r.get('s1', '/a/b')).toBeUndefined();
    expect(jobs).toHaveLength(1);
    jobs.shift()!();
    await vi.waitFor(() => expect(seen).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith('s1', ['/a/b', '/x/y']);
    expect(r.get('s1', '/a/b')).toEqual({ path: '/a/b', length: 4, kind: 'dir' });
    expect(r.get('s1', '/x/y')).toBeNull();
    expect(r.get('s2', '/a/b')).toBeUndefined();

    // 在ったものは聞き直さない。無かったものは時間が経てば聞き直す。
    r.request('s1', '/a/b');
    r.request('s1', '/x/y');
    expect(jobs).toHaveLength(0);
    t += NOT_FOUND_TTL_MS;
    r.request('s1', '/x/y');
    expect(jobs).toHaveLength(1);
  });

  it('聞けなかったときは無かったものとして覚える', async () => {
    const jobs: (() => void)[] = [];
    const r = createLocalPathResolver(async () => { throw new Error('down'); }, { schedule: (fn) => jobs.push(fn) });
    const seen = vi.fn();
    r.subscribe(seen);
    r.request('s1', '/a/b');
    jobs.shift()!();
    await vi.waitFor(() => expect(seen).toHaveBeenCalled());
    expect(r.get('s1', '/a/b')).toBeNull();
  });
});
