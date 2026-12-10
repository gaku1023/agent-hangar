import { describe, expect, it } from 'vitest';
import { openDb } from '../db/open.ts';
import { parseStatusline, UsageTracker } from './statusline.ts';
import type { Drift } from '../provider/claude-code/compat/types.ts';

const first = { session_id: 'u1', session_name: 'n', cwd: '/x', transcript_path: '/t.jsonl', model: { id: 'claude-opus-4-1', display_name: 'Opus' }, effort: 'high', cost: { total_cost_usd: 0.05 }, context_window: { context_window_size: 200_000, current_usage: null } };
const second = { ...first, cost: { total_cost_usd: 0.12 }, context_window: { context_window_size: 200_000, current_usage: { input_tokens: 40_000, output_tokens: 1_000, cache_creation_input_tokens: 5_000, cache_read_input_tokens: 5_000 } }, rate_limits: { five_hour: { used_percentage: 47, resets_at: 1_760_000_000 }, seven_day: { used_percentage: 7, resets_at: 1_760_500_000 } } };

describe('parseStatusline', () => {
  it('必要な項目だけを取り出す', () => {
    expect(parseStatusline(second)).toEqual({ providerSessionId: 'u1', model: 'claude-opus-4-1', effort: 'high', contextUsed: 50_000, contextSize: 200_000, costUsd: 0.12, rateLimits: { fiveHour: { usedPercent: 47, resetsAt: 1_760_000_000_000 }, sevenDay: { usedPercent: 7, resetsAt: 1_760_500_000_000 } }, requestedAt: null });
    expect(parseStatusline(first)).toMatchObject({ contextUsed: null, contextSize: 200_000, rateLimits: null });
    expect(parseStatusline({ model: { display_name: 'Opus' }, context_window: { current_usage: 12_345 } })).toMatchObject({ providerSessionId: null, model: 'Opus', contextUsed: 12_345, contextSize: null });
    expect(parseStatusline('x')).toBeNull();
    expect(parseStatusline(null)).toBeNull();
  });
  it('トークンの項目を 1 つも持たない current_usage は null にする', () => {
    expect(parseStatusline({ context_window: { current_usage: { output_tokens: 7 } } })).toMatchObject({ contextUsed: null });
    expect(parseStatusline({ context_window: { current_usage: {} } })).toMatchObject({ contextUsed: null });
    expect(parseStatusline({ context_window: { current_usage: { input_tokens: 0, output_tokens: 7 } } })).toMatchObject({ contextUsed: 0 });
  });
});

describe('UsageTracker', () => {
  it('resets_at がミリ秒に見える値ならそのまま使い、ずれとして知らせる', () => {
    const db = openDb(':memory:');
    const seen: Drift[] = [];
    const tr = new UsageTracker(db, { now: () => 1_000, compat: { note: (d) => seen.push(d) } });
    const r = tr.ingest({ ...second, version: '2.1.300', rate_limits: { five_hour: { used_percentage: 47, resets_at: 1_760_000_000_000 }, seven_day: { used_percentage: 7, resets_at: 1_760_500_000 } } })!;
    expect(r.usage.fiveHour).toEqual({ usedPercent: 47, resetsAt: 1_760_000_000_000 });
    expect(r.usage.sevenDay).toEqual({ usedPercent: 7, resetsAt: 1_760_500_000_000 });
    expect(seen).toEqual([{ contract: 'statusline', value: 'rate_limits.five_hour.resets_at=ms', version: '2.1.300' }]);
  });
  it('1 回目は rate_limits が無く、直前の値を保つ。2 回目で埋まる', () => {
    const db = openDb(':memory:');
    let t = 1_000;
    const tr = new UsageTracker(db, { now: () => t });
    expect(tr.current()).toEqual({ fiveHour: null, sevenDay: null, updatedAt: null });
    const a = tr.ingest(first)!;
    expect(a.usageChanged).toBe(false);
    expect(a.usage.updatedAt).toBeNull();
    t = 2_000;
    const b = tr.ingest(second)!;
    expect(b.usageChanged).toBe(true);
    expect(b.usage).toEqual({ fiveHour: { usedPercent: 47, resetsAt: 1_760_000_000_000 }, sevenDay: { usedPercent: 7, resetsAt: 1_760_500_000_000 }, updatedAt: 2_000 });
    t = 3_000;
    const c = tr.ingest(first)!;
    expect(c.usageChanged).toBe(false);
    expect(c.usage).toEqual(b.usage);
    expect((db.prepare('select count(*) c from usage_snapshots').get() as { c: number }).c).toBe(3);
    const ls = db.prepare('select * from session_live_stats where provider_session_id = ?').get('u1') as Record<string, unknown>;
    // 3 回目の payload は current_usage が null なので、2 回目の値を保つ。cost は 3 回目の値。
    expect(ls).toMatchObject({ model: 'claude-opus-4-1', effort: 'high', context_used: 50_000, context_size: 200_000, cost_usd: 0.05, updated_at: 3_000 });
  });
  it('トークンの項目を持たない current_usage は既存の context_used を上書きしない', () => {
    const db = openDb(':memory:');
    let t = 1_000;
    const tr = new UsageTracker(db, { now: () => t });
    tr.ingest(second);
    t = 2_000;
    tr.ingest({ ...first, context_window: { context_window_size: 200_000, current_usage: { output_tokens: 7 } } });
    const ls = db.prepare('select * from session_live_stats where provider_session_id = ?').get('u1') as Record<string, unknown>;
    expect(ls).toMatchObject({ context_used: 50_000, context_size: 200_000, updated_at: 2_000 });
  });
  it('起動時に直近のスナップショットから復元し、古いものを keep 件に切る', () => {
    const db = openDb(':memory:');
    let t = 10;
    const tr = new UsageTracker(db, { now: () => t, keep: 3 });
    tr.ingest(second);
    for (let i = 0; i < 4; i++) { t += 10; tr.ingest(first); }
    expect((db.prepare('select count(*) c from usage_snapshots').get() as { c: number }).c).toBe(3);
    // keep で second のスナップショットは消えたが、復元は残っている行だけを見る。
    const fresh = new UsageTracker(db, { now: () => t, keep: 3 });
    expect(fresh.current()).toEqual({ fiveHour: null, sevenDay: null, updatedAt: null });
    t += 10;
    tr.ingest(second);
    const again = new UsageTracker(db, { now: () => t, keep: 3 });
    expect(again.current()).toEqual({ fiveHour: { usedPercent: 47, resetsAt: 1_760_000_000_000 }, sevenDay: { usedPercent: 7, resetsAt: 1_760_500_000_000 }, updatedAt: t });
  });
  it('週だけの読みが到着したら、5 時間の枠は撤廃されたとみなし、前の値を引き継がない', () => {
    const db = openDb(':memory:');
    let t = 1_000;
    const tr = new UsageTracker(db, { now: () => t });
    tr.ingest(second);
    // 持っている 5 時間の期間が終わってからの週だけの読み。
    t = 1_760_000_000_001;
    const r = tr.ingest({ ...second, rate_limits: { seven_day: { used_percentage: 9, resets_at: 1_760_500_000 } } })!;
    expect(r.usageChanged).toBe(true);
    expect(r.usage).toEqual({ fiveHour: null, sevenDay: { usedPercent: 9, resetsAt: 1_760_500_000_000 }, updatedAt: t });
    // 起動し直しても、それより古い行の 5 時間で埋めない。
    expect(new UsageTracker(db, { now: () => t }).current()).toEqual(r.usage);
  });
  it('5 時間だけの読みは、週を前の値のままにする', () => {
    const db = openDb(':memory:');
    let t = 1_000;
    const tr = new UsageTracker(db, { now: () => t });
    tr.ingest(second);
    t = 2_000;
    const r = tr.ingest({ ...second, rate_limits: { five_hour: { used_percentage: 50, resets_at: 1_760_000_000 } } })!;
    expect(r.usage).toEqual({ fiveHour: { usedPercent: 50, resetsAt: 1_760_000_000_000 }, sevenDay: { usedPercent: 7, resetsAt: 1_760_500_000_000 }, updatedAt: 2_000 });
    expect(new UsageTracker(db, { now: () => t }).current()).toEqual(r.usage);
  });
  it('同じミリ秒の 2 件は at をずらして両方残す。壊れた payload は null', () => {
    const db = openDb(':memory:');
    const tr = new UsageTracker(db, { now: () => 5 });
    tr.ingest(first); tr.ingest(first);
    expect((db.prepare('select at from usage_snapshots order by at').all() as { at: number }[]).map((r) => r.at)).toEqual([5, 6]);
    expect(tr.ingest('not json')).toBeNull();
  });
});

describe('アカウントごとの使用量', () => {
  const payload = (sid: string, five: number, seven: number) => ({ session_id: sid, rate_limits: { five_hour: { used_percentage: five, resets_at: 1000 }, seven_day: { used_percentage: seven, resets_at: 2000 } } });
  const accountOf = (sid: string | null) => (sid === 'univ-session' ? 'a1' : 'primary');

  it('セッションのアカウントへ振り分け、互いに上書きしない', () => {
    const db = openDb(':memory:');
    let t = 100;
    const u = new UsageTracker(db, { now: () => t, accountOf });
    const r1 = u.ingest(payload('work-session', 82, 41))!;
    const r2 = u.ingest(payload('univ-session', 12, 9))!;
    expect([r1.accountId, r2.accountId]).toEqual(['primary', 'a1']);
    expect(r2.usage.fiveHour?.usedPercent).toBe(12);
    expect(u.current().fiveHour?.usedPercent).toBe(82);
    expect(u.of('a1')).toEqual({ fiveHour: { usedPercent: 12, resetsAt: 1_000_000 }, sevenDay: { usedPercent: 9, resetsAt: 2_000_000 }, updatedAt: 101 });
    expect(u.of('unknown')).toEqual({ fiveHour: null, sevenDay: null, updatedAt: null });
  });

  it('起動時に、アカウントごとの直近の値と時刻を復元する', () => {
    const db = openDb(':memory:');
    let t = 100;
    const u = new UsageTracker(db, { now: () => t, accountOf });
    u.ingest(payload('univ-session', 12, 9));
    u.ingest(payload('work-session', 82, 41));
    const again = new UsageTracker(db, { now: () => t, accountOf });
    expect(again.of('a1').fiveHour?.usedPercent).toBe(12);
    expect(again.of('a1').updatedAt).toBe(100);
    expect(again.current().updatedAt).toBe(101);
  });

  it('keep はアカウントごとに数える。片方が多くても、もう片方の値は押し出されない', () => {
    const db = openDb(':memory:');
    let t = 100;
    const u = new UsageTracker(db, { now: () => t, keep: 3, accountOf });
    u.ingest(payload('univ-session', 12, 9));
    for (let i = 0; i < 10; i++) u.ingest(payload('work-session', 50 + i, 41));
    expect((db.prepare("select count(*) n from usage_snapshots where account = 'primary'").get() as { n: number }).n).toBe(3);
    expect((db.prepare("select count(*) n from usage_snapshots where account = 'a1'").get() as { n: number }).n).toBe(1);
    expect(new UsageTracker(db, { now: () => t, accountOf }).of('a1').fiveHour?.usedPercent).toBe(12);
  });

  it('v15 より前に積まれた行（account が null）は primary として復元する', () => {
    const db = openDb(':memory:');
    db.prepare('insert into usage_snapshots (at, payload) values (?, ?)').run(50, JSON.stringify(payload('old', 70, 30)));
    expect(new UsageTracker(db, { now: () => 0 }).current().fiveHour?.usedPercent).toBe(70);
  });

  it('戻る時刻を過ぎた期間は、新しい値が到着しなくても 0% として読む', () => {
    const db = openDb(':memory:');
    let t = 100;
    const u = new UsageTracker(db, { now: () => t, accountOf });
    u.ingest(payload('work-session', 35, 30));
    t = 1_000_000;
    expect(u.current()).toEqual({ fiveHour: { usedPercent: 0, resetsAt: null }, sevenDay: { usedPercent: 30, resetsAt: 2_000_000 }, updatedAt: 100 });
    t = 2_000_000;
    expect(new UsageTracker(db, { now: () => t, accountOf }).current().sevenDay).toEqual({ usedPercent: 0, resetsAt: null });
  });
});

describe('止まった会話の古い使用率', () => {
  // Claude Code は、最後に API を呼んだときの使用率を statusline に出し続ける。
  // 止まった会話も 10 秒ごとに古い値を送るので、最後に到着した値を採ると計器が会話の数だけ揺れる。
  const rl = (sid: string, five: number | null, seven: number, fiveReset = 1_000, sevenReset = 2_000) => ({ session_id: sid, rate_limits: { ...(five === null ? {} : { five_hour: { used_percentage: five, resets_at: fiveReset } }), seven_day: { used_percentage: seven, resets_at: sevenReset } } });

  it('同じ期間（戻る時刻が同じ）では、大きい方の値を保つ', () => {
    const db = openDb(':memory:');
    let t = 100;
    const u = new UsageTracker(db, { now: () => t });
    u.ingest(rl('busy', 45, 87));
    const seen: number[] = [];
    for (const [sid, five, seven] of [['idle1', 30, 5], ['idle2', 44, 52], ['busy', 45, 87], ['idle3', 10, 8]] as const) {
      t += 1;
      const r = u.ingest(rl(sid, five, seven))!;
      seen.push(r.usage.sevenDay!.usedPercent);
      expect(r.usageChanged).toBe(false);
      expect(r.usage.fiveHour?.usedPercent).toBe(45);
    }
    expect(seen).toEqual([87, 87, 87, 87]);
    t += 1;
    expect(u.ingest(rl('busy', 46, 88))!.usageChanged).toBe(true);
    expect(u.current()).toMatchObject({ fiveHour: { usedPercent: 46 }, sevenDay: { usedPercent: 88 } });
  });

  it('戻る時刻の新しい期間が到着したら、値が小さくても新しい期間に替える。古い期間の読みでは戻さない', () => {
    const db = openDb(':memory:');
    let t = 100;
    const u = new UsageTracker(db, { now: () => t });
    u.ingest(rl('old', 90, 87, 1_000, 2_000));
    t += 1;
    u.ingest(rl('new', 3, 1, 1_500, 2_600));
    expect(u.current()).toMatchObject({ fiveHour: { usedPercent: 3, resetsAt: 1_500_000 }, sevenDay: { usedPercent: 1, resetsAt: 2_600_000 } });
    t += 1;
    expect(u.ingest(rl('old', 90, 87, 1_000, 2_000))!.usageChanged).toBe(false);
    expect(u.current()).toMatchObject({ fiveHour: { usedPercent: 3 }, sevenDay: { usedPercent: 1 } });
  });

  it('5 時間の枠が撤廃された後、止まった会話の期限切れの 5 時間では枠を戻さない', () => {
    const db = openDb(':memory:');
    let t = 1_200_000;
    const u = new UsageTracker(db, { now: () => t });
    u.ingest(rl('new', null, 10));
    t += 1;
    const r = u.ingest(rl('idle', 70, 9, 1_000, 2_000))!;
    expect(r.usageChanged).toBe(false);
    expect(u.current()).toMatchObject({ fiveHour: null, sevenDay: { usedPercent: 10 } });
  });

  it('5 時間の期間の途中に届く週だけの読み（5 時間の期間が切れた止まった会話）では、5 時間を消さない', () => {
    const db = openDb(':memory:');
    let t = 100;
    const u = new UsageTracker(db, { now: () => t });
    u.ingest(rl('busy', 53, 34));
    for (let i = 0; i < 3; i++) {
      t += 1;
      expect(u.ingest(rl('stale', null, 17))!.usageChanged).toBe(false);
      t += 1;
      expect(u.ingest(rl('busy', 53, 34))!.usageChanged).toBe(false);
    }
    expect(u.current()).toMatchObject({ fiveHour: { usedPercent: 53 }, sevenDay: { usedPercent: 34 } });
    expect(new UsageTracker(db, { now: () => t }).current()).toMatchObject({ fiveHour: { usedPercent: 53 }, sevenDay: { usedPercent: 34 } });
  });

  it('起動し直しても、同じ規則で復元する（最後の行ではなく期間ごとの最大）', () => {
    const db = openDb(':memory:');
    let t = 100;
    const u = new UsageTracker(db, { now: () => t });
    u.ingest(rl('busy', 45, 87));
    t += 1;
    u.ingest(rl('idle', 30, 5));
    expect(new UsageTracker(db, { now: () => t }).current()).toMatchObject({ fiveHour: { usedPercent: 45 }, sevenDay: { usedPercent: 87 } });
  });
});

describe('最後に API を呼んだ時刻で新旧を決める', () => {
  // 週の期間の途中で使用率が下がることがある（戻る時刻は同じまま 70% → 5%）。
  // 止まった会話は下がる前の値を出し続けるので、大きい方を採ると古い値が残る。
  // statusline の prompt_cache.expires_at から ttl を引いた時刻が、その会話が最後に API を呼んだ時刻である。
  const rl = (sid: string, seven: number, requestSec: number | null, five: number | null = null) => ({
    session_id: sid,
    ...(requestSec === null ? {} : { prompt_cache: { ttl: '1h', expires_at: requestSec + 3600 } }),
    rate_limits: { ...(five === null ? {} : { five_hour: { used_percentage: five, resets_at: 1_000_000 } }), seven_day: { used_percentage: seven, resets_at: 2_000_000 } },
  });

  it('parseStatusline が最後の呼び出しの時刻（ミリ秒）を取り出す。ttl が分単位でも読む', () => {
    expect(parseStatusline(rl('a', 1, 500))!.requestedAt).toBe(500_000);
    expect(parseStatusline({ session_id: 'a', prompt_cache: { ttl: '5m', expires_at: 800 } })!.requestedAt).toBe(500_000);
    expect(parseStatusline({ session_id: 'a', prompt_cache: { ttl: 'x', expires_at: 800 } })!.requestedAt).toBeNull();
    expect(parseStatusline({ session_id: 'a' })!.requestedAt).toBeNull();
  });

  it('同じ期間では、最後に呼んだ時刻の新しい会話の値を採る。止まった会話の大きい値は後から到着しても採らない', () => {
    const db = openDb(':memory:');
    let t = 900_000;
    const u = new UsageTracker(db, { now: () => t });
    u.ingest(rl('stale', 70, 100, 40));
    t += 1;
    u.ingest(rl('busy', 18, 800, 5));
    expect(u.current()).toMatchObject({ fiveHour: { usedPercent: 5 }, sevenDay: { usedPercent: 18 } });
    for (let i = 0; i < 3; i++) {
      t += 1;
      expect(u.ingest(rl('stale', 70, 100, 40))!.usageChanged).toBe(false);
    }
    expect(u.current()).toMatchObject({ fiveHour: { usedPercent: 5 }, sevenDay: { usedPercent: 18 } });
    expect(new UsageTracker(db, { now: () => t }).current()).toMatchObject({ fiveHour: { usedPercent: 5 }, sevenDay: { usedPercent: 18 } });
  });

  it('呼び出しの時刻の分からない読みが混ざるときは、従来どおり大きい方を採る', () => {
    const db = openDb(':memory:');
    let t = 900_000;
    const u = new UsageTracker(db, { now: () => t });
    u.ingest(rl('busy', 18, 800));
    t += 1;
    u.ingest(rl('old', 30, null));
    expect(u.current().sevenDay?.usedPercent).toBe(30);
  });

  it('別の PC の古い大きい値より、手元の新しい呼び出しの値を採り、共有表には呼び出しの時刻で書く', () => {
    const db = openDb(':memory:');
    const t = 900_000;
    type Row = { fiveHour: null; sevenDay: { usedPercent: number; resetsAt: number } | null; plan: null; observedAt: number };
    let shared: Row = { fiveHour: null, sevenDay: { usedPercent: 92, resetsAt: 2_000_000_000 }, plan: null, observedAt: 300_000 };
    const published: number[] = [];
    const share = {
      nameOf: () => '会社',
      usage: { read: () => shared, publish: (_a: string, _n: string, v: Row) => { shared = v; published.push(v.observedAt); } },
    };
    const u = new UsageTracker(db, { now: () => t, share: share as never });
    expect(u.current().sevenDay?.usedPercent).toBe(92);
    u.ingest(rl('busy', 18, 800));
    expect(u.current().sevenDay?.usedPercent).toBe(18);
    expect(published).toEqual([800_000]);
  });
});
