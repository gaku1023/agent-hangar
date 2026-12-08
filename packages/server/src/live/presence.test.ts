import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPresent, notePresence, onPresenceLeft, PRESENCE_REPORT_TTL_MS, PRESENT_IDLE_MS, resetPresence } from './presence.ts';

afterEach(() => { resetPresence(); });

describe('利用者がこの PC の前にいるか（OS の操作の無い時間）', () => {
  it('定数：最後の入力から 2 分以内を在席とし、知らせが 60 秒途切れたら判定しない', () => {
    expect(PRESENT_IDLE_MS).toBe(120_000);
    expect(PRESENCE_REPORT_TTL_MS).toBe(60_000);
  });

  it('知らせが一度も無ければ在席としない（ブラウザだけの使い方、Linux の常駐、古いデスクトップ）', () => {
    expect(isPresent(1_000_000)).toBe(false);
  });

  it('最後の入力から 2 分未満なら在席、2 分を過ぎたら離席', () => {
    notePresence(30_000, 1_000_000);
    expect(isPresent(1_000_000)).toBe(true);
    // 知らせの時点で 30 秒操作が無かったので、最後の入力は 970_000。その後も操作が無いまま知らせが続く。
    notePresence(80_000, 1_050_000);
    expect(isPresent(970_000 + PRESENT_IDLE_MS - 1)).toBe(true);
    expect(isPresent(970_000 + PRESENT_IDLE_MS)).toBe(false);
  });

  it('知らせが途切れたら（アプリを閉じた、PC が眠った）在席としない', () => {
    notePresence(0, 1_000_000);
    expect(isPresent(1_000_000 + PRESENCE_REPORT_TTL_MS - 1)).toBe(true);
    expect(isPresent(1_000_000 + PRESENCE_REPORT_TTL_MS)).toBe(false);
  });

  it('新しい知らせで最後の入力を進める。古い入力の時刻へは戻さない', () => {
    notePresence(200_000, 1_000_000);
    expect(isPresent(1_000_000)).toBe(false);
    notePresence(0, 1_010_000);
    expect(isPresent(1_010_000)).toBe(true);
    // 時刻の前後した知らせ（idle が大きい）で、在席を取り消さない。
    notePresence(500_000, 1_011_000);
    expect(isPresent(1_011_000)).toBe(true);
  });

  it('在席から離席に変わったら onPresenceLeft に 1 回知らせる（2 分の境を過ぎたとき）', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const left = vi.fn();
      const off = onPresenceLeft(left);
      notePresence(0, Date.now());
      // 操作の無いまま、知らせだけが 30 秒ごとに続く（最後の入力は 1_000_000）。
      for (let i = 1; i <= 3; i++) {
        vi.advanceTimersByTime(30_000);
        notePresence(i * 30_000, Date.now());
      }
      vi.advanceTimersByTime(PRESENT_IDLE_MS - 90_000 - 1);
      expect(left).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(left).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(PRESENT_IDLE_MS * 3);
      expect(left).toHaveBeenCalledTimes(1);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it('知らせが途切れた（60 秒の TTL が切れた）ときも離席として知らせる', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const left = vi.fn();
      const off = onPresenceLeft(left);
      notePresence(0, Date.now());
      vi.advanceTimersByTime(PRESENCE_REPORT_TTL_MS - 1);
      expect(left).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(left).toHaveBeenCalledTimes(1);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it('知らせの操作の無い時間がもう 2 分を超えていれば、すぐ離席として知らせる', () => {
    const left = vi.fn();
    const off = onPresenceLeft(left);
    notePresence(0, 1_000_000);
    notePresence(PRESENT_IDLE_MS + 5_000, 1_000_000 + PRESENT_IDLE_MS + 5_000);
    expect(left).toHaveBeenCalledTimes(1);
    off();
  });

  it('形の違う値は捨てる', () => {
    for (const v of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) notePresence(v, 1_000_000);
    expect(isPresent(1_000_000)).toBe(false);
  });
});
