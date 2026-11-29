import { describe, expect, it, vi } from 'vitest';
import type { CloudUsageBody, CloudUsageDto } from '@agent-hangar/shared';
import { FakeCloudClient } from '../../test/fake-cloud.ts';
import { CloudUsagePoller, toUsageDto, USAGE_POLL_MS } from './usage.ts';

const NOW = Date.parse('2026-10-02T06:48:00Z');
const BODY: CloudUsageBody = {
  configured: true, fetchedAt: NOW - 120_000, errors: [],
  today: { day: '2026-10-02', d1RowsWritten: 23480, workersRequests: 4120 },
  plan: { workersPaid: false, items: [{ id: 'r2_paid', name: 'R2 Paid', priceUsd: 0, frequency: 'monthly' }], periodStart: '2026-09-05T00:50:22Z', periodEnd: '2026-10-05T00:00:00Z' },
  month: { periodStart: '2026-09-05T00:00:00Z', throughDay: '2026-09-30', billedUsd: 0, currency: 'USD', services: [
    { family: 'R2', name: 'R2 Data Storage (First 10GB-Month included)', consumed: 0.165, unit: 'GB-months', billedUsd: 0 },
    { family: 'R2', name: 'R2 Storage Class A Operations (First 1M included)', consumed: 6470, unit: 'Count', billedUsd: 0 },
    { family: 'R2', name: 'R2 Infrequent Access Data Retrieval', consumed: 3, unit: 'GB', billedUsd: 0 },
  ] },
};

describe('toUsageDto', () => {
  it('Cloudflare の数を、上限と込み量を添えて写す', () => {
    const d = toUsageDto(BODY, { now: NOW, stale: false, lastGood: null });
    expect(d).toMatchObject({ source: 'cloudflare', fetchedAt: NOW - 120_000, stale: false, notice: null });
    expect(d.limits).toEqual({ d1RowsPerDay: 100_000, workersRequestsPerDay: 100_000 });
    expect(d.today).toEqual({ d1RowsWritten: 23480, workersRequests: 4120, resetAt: Date.parse('2026-10-03T00:00:00Z') });
    expect(d.plan).toEqual({ workersPaid: false, r2Paid: true });
    expect(d.month?.rows).toEqual([
      { label: 'R2 Data Storage (First 10GB-Month included)', consumed: 0.165, unit: 'GB-months', included: 10 },
      { label: 'R2 Storage Class A Operations (First 1M included)', consumed: 6470, unit: 'Count', included: 1_000_000 },
      { label: 'R2 Infrequent Access Data Retrieval', consumed: 3, unit: 'GB', included: null },
    ]);
    expect(d.month).toMatchObject({ periodStart: '2026-09-05T00:00:00Z', periodEnd: '2026-10-05T00:00:00Z', throughDay: '2026-09-30', billedUsd: 0 });
  });
  it('configured: false と null は「数は不明」で、今日の数を持たない', () => {
    for (const body of [{ configured: false } as const, null]) {
      const d = toUsageDto(body, { now: NOW, stale: false, lastGood: null });
      expect(d).toMatchObject({ source: 'unknown', plan: null, month: null, today: { d1RowsWritten: null, workersRequests: null, resetAt: Date.parse('2026-10-03T00:00:00Z') } });
    }
  });
  it('トークンの失効は「数は不明」にして、文を添える', () => {
    const msg = 'トークンが無効です。setup cloud --usage-token で入れ直してください';
    const d = toUsageDto({ ...BODY, today: null, plan: null, month: null, errors: ['today', 'plan', 'month'].map((part) => ({ part: part as 'today', message: msg })) }, { now: NOW, stale: false, lastGood: null });
    expect(d).toMatchObject({ source: 'unknown', notice: msg });
  });
  it('今日の数が取れず、前に取れた今日の数も無ければ、Cloudflare の数と偽らない', () => {
    const d = toUsageDto({ ...BODY, today: null, errors: [{ part: 'today', message: 'Cloudflare が誤りを返しました' }] }, { now: NOW, stale: false, lastGood: null });
    expect(d).toMatchObject({ source: 'unknown', stale: true, today: { d1RowsWritten: null, workersRequests: null } });
  });
  it('今日の数が取れなくても、前に取れた今日の数があれば Cloudflare の数として stale で出す', () => {
    const good = toUsageDto(BODY, { now: NOW, stale: false, lastGood: null });
    const d = toUsageDto({ ...BODY, today: null, errors: [{ part: 'today', message: 'Cloudflare が誤りを返しました' }] }, { now: NOW, stale: false, lastGood: good });
    expect(d).toMatchObject({ source: 'cloudflare', stale: true, today: { d1RowsWritten: 23480 } });
  });
  it('Workers Paid はプランの語を変える', () => {
    const d = toUsageDto({ ...BODY, plan: { ...BODY.plan!, workersPaid: true, items: [{ id: 'workers_paid', name: 'Workers Paid', priceUsd: 5, frequency: 'monthly' }] } }, { now: NOW, stale: false, lastGood: null });
    expect(d.plan).toEqual({ workersPaid: true, r2Paid: false });
  });
});

describe('CloudUsagePoller', () => {
  const setup = (o: { paused?: boolean } = {}) => {
    const client = new FakeCloudClient();
    client.usageBody = BODY;
    const sent: CloudUsageDto[] = [];
    let paused = o.paused ?? false;
    const p = new CloudUsagePoller({ client, isPaused: () => paused, broadcast: (u) => sent.push(u), now: () => NOW });
    return { client, sent, p, setPaused: (v: boolean) => { paused = v; } };
  };
  it('refresh で取りに行き、配る', async () => {
    const { p, sent } = setup();
    const d = await p.refresh();
    expect(d?.source).toBe('cloudflare');
    expect(sent).toHaveLength(1);
    expect(p.current()).toEqual(d);
  });
  it('一時停止の間は取りに行かず、最後の値を返す', async () => {
    const { p, client, setPaused } = setup();
    await p.refresh();
    setPaused(true);
    const before = client.calls.length;
    const d = await p.refresh();
    expect(client.calls.length).toBe(before);
    expect(d?.source).toBe('cloudflare');
  });
  it('取れたあとの失敗は、最後の値に stale を付ける', async () => {
    const { p, client } = setup();
    await p.refresh();
    client.offline = true;
    const d = await p.refresh();
    expect(d).toMatchObject({ source: 'cloudflare', stale: true, today: { d1RowsWritten: 23480 } });
  });
  it('一度も取れないまま失敗したら「数は不明」で、stale', async () => {
    const { p, client } = setup();
    client.offline = true;
    expect(await p.refresh()).toMatchObject({ source: 'unknown', stale: true });
  });
  it('同期を設定していない端末は null', async () => {
    const p = new CloudUsagePoller({ client: null, isPaused: () => false, broadcast: () => {}, now: () => NOW });
    expect(await p.refresh()).toBeNull();
  });
  it('stop の後に到着した結果は配らず、refresh も落ちない', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      let settle!: { resolve: (b: CloudUsageBody) => void; reject: (e: Error) => void };
      const client = { usage: () => new Promise<CloudUsageBody>((resolve, reject) => { settle = { resolve, reject }; }) } as unknown as ConstructorParameters<typeof CloudUsagePoller>[0]['client'];
      const sent: CloudUsageDto[] = [];
      const p = new CloudUsagePoller({ client, isPaused: () => false, broadcast: (u) => sent.push(u), now: () => NOW });
      const pending = p.refresh();
      p.stop();
      if (outcome === 'resolve') settle.resolve(BODY);
      else settle.reject(new Error('socket closed'));
      await expect(pending).resolves.toBeNull();
      expect(sent).toEqual([]);
      expect(p.current()).toBeNull();
    }
  });
  it('isPaused が投げても refresh は落ちない', async () => {
    const p = new CloudUsagePoller({ client: new FakeCloudClient(), isPaused: () => { throw new Error('closed'); }, broadcast: () => {}, now: () => NOW });
    await expect(p.refresh()).resolves.toBeNull();
  });
  it('broadcast が投げても refresh は落ちない（取れたときも、取れなかったときも）', async () => {
    const client = new FakeCloudClient();
    client.usageBody = BODY;
    const p = new CloudUsagePoller({ client, isPaused: () => false, broadcast: () => { throw new Error('hub closed'); }, now: () => NOW });
    await expect(p.refresh()).resolves.toMatchObject({ source: 'cloudflare' });
    client.offline = true;
    await expect(p.refresh()).resolves.toMatchObject({ source: 'cloudflare', stale: true });
  });
  it('start は 5 分ごとに取りに行き、stop で止まる', async () => {
    vi.useFakeTimers();
    try {
      const { p, client } = setup();
      p.start();
      await vi.advanceTimersByTimeAsync(0);
      const first = client.calls.filter((c) => c.method === 'usage').length;
      await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
      expect(client.calls.filter((c) => c.method === 'usage').length).toBe(first + 1);
      p.stop();
      await vi.advanceTimersByTimeAsync(USAGE_POLL_MS * 3);
      expect(client.calls.filter((c) => c.method === 'usage').length).toBe(first + 1);
    } finally { vi.useRealTimers(); }
  });
});
