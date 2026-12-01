import { describe, expect, it } from 'vitest';
import { initialStore } from '../store/store.ts';
import { presentAway } from './away.ts';

const store = (over: Record<string, unknown>) => ({ ...initialStore(), ...over }) as ReturnType<typeof initialStore>;
const settings = (deferAsk?: unknown) => ({ deferAsk }) as never;

describe('presentAway（ヘッダーの「任せる」）', () => {
  it('状態がまだ読めていなければ出さない', () => {
    expect(presentAway(store({ settings: settings() }), 1000)).toBeNull();
  });
  it('設定の「あとで決める」が切なら出さない', () => {
    const away = { on: false, since: null, by: null, deferAt: null };
    expect(presentAway(store({ away, settings: settings({ enabled: false, minutes: 10 }) }), 1000)).toBeNull();
  });
  it('消灯で待ちが無ければ、押せる状態だけで輪は無い', () => {
    const away = { on: false, since: null, by: null, deferAt: null };
    expect(presentAway(store({ away, settings: settings() }), 1000)).toEqual({ on: false, ring: null });
  });
  it('待ちの間は、時計の総量と経過を輪に渡す（線形に満ちる）', () => {
    const away = { on: false, since: null, by: null, deferAt: 1_000_000 + 6 * 60_000 };
    const p = presentAway(store({ away, settings: settings({ enabled: true, minutes: 10 }) }), 1_000_000);
    expect(p).toEqual({ on: false, ring: { key: away.deferAt, total: 600_000, elapsed: 240_000 } });
  });
  it('経過は 0 から総量の間に収める', () => {
    const late = { on: false, since: null, by: null, deferAt: 500 };
    expect(presentAway(store({ away: late, settings: settings() }), 9_999_999)!.ring!.elapsed).toBe(600_000);
    const early = { on: false, since: null, by: null, deferAt: 99_999_999 };
    expect(presentAway(store({ away: early, settings: settings() }), 0)!.ring!.elapsed).toBe(0);
  });
  it('点灯中は輪を出さず、on だけを渡す', () => {
    const away = { on: true, since: 5, by: 'timeout' as const, deferAt: null };
    expect(presentAway(store({ away, settings: settings() }), 1000)).toEqual({ on: true, ring: null });
  });
  it('時間切れなし（0 分）なら輪を出さない', () => {
    const away = { on: false, since: null, by: null, deferAt: 5000 };
    expect(presentAway(store({ away, settings: settings({ enabled: true, minutes: 0 }) }), 1000)!.ring).toBeNull();
  });
  it('仮に進んだ質問が残っていれば held を持つ（消灯でも淡い紫にする）', () => {
    const away = { on: false, since: null, by: null, deferAt: null };
    const h = { id: 'h1', sessionId: 's1', deviceId: 'd1', questions: [], context: null, by: 'away', at: 1 };
    expect(presentAway(store({ away, settings: settings(), heldAsks: [h] }), 1000)).toEqual({ on: false, ring: null, held: true });
  });
});
