import { afterEach, describe, expect, it } from 'vitest';
import { isPresent, notePresence, PRESENCE_REPORT_TTL_MS, PRESENT_IDLE_MS, resetPresence } from './presence.ts';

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

  it('形の違う値は捨てる', () => {
    for (const v of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) notePresence(v, 1_000_000);
    expect(isPresent(1_000_000)).toBe(false);
  });
});
