import { afterEach, describe, expect, it } from 'vitest';
import { isViewing, noteViewing, resetViewing, setRemoteViewing, VIEWING_TTL_MS } from './viewing.ts';
import { REMOTE_VIEWING_TTL_MS } from './viewingShare.ts';

// PC の画面の「見ている」の印には期限がある。古い印が残っても、スマホへの通知（mobile/publisher.ts の viewing）を止め続けない。

afterEach(() => { resetViewing(); });

describe('PC の画面で見ている印の期限', () => {
  it('期限の値：この PC は送り直しが 75 秒、ほかの PC は刻み直しが 5 分途切れたら見ていない', () => {
    expect(VIEWING_TTL_MS).toBe(75_000);
    expect(REMOTE_VIEWING_TTL_MS).toBe(300_000);
  });

  it('この PC の画面の印は、送り直しが VIEWING_TTL_MS 途切れたら外れる（ウィンドウを閉じた、画面が落ちた）', () => {
    noteViewing('c1', 's1', 1_000);
    expect(isViewing('s1', 1_000 + VIEWING_TTL_MS)).toBe(true);
    expect(isViewing('s1', 1_000 + VIEWING_TTL_MS + 1)).toBe(false);
  });

  it('ほかの PC の判定が倒れたら、見ていない扱い（通知を止めない）', () => {
    setRemoteViewing(() => { throw new Error('db closed'); });
    const logged = console.error;
    console.error = () => {};
    try {
      expect(isViewing('s1', 1_000)).toBe(false);
    } finally {
      console.error = logged;
    }
  });
});
