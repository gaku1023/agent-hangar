import { describe, expect, it, vi } from 'vitest';
import { PEER_CHAT_WAIT_MAX_MS } from '@agent-hangar/shared';
import { FakeTimers } from '../../test/fake-timers.ts';
import { PHONE_VIEWING_GRACE_MS, PHONE_VIEWING_SLACK_MS, PhoneViewing } from './phoneViewing.ts';

describe('PhoneViewing', () => {
  it('tail を受けてから答えるまでの間だけ、その会話を開いていると数える', () => {
    let now = 0;
    const v = new PhoneViewing(() => now);
    expect(v.has('s1')).toBe(false);
    const end = v.begin('s1');
    expect(v.has('s1')).toBe(true);
    expect(v.has('s2')).toBe(false);
    now = 1000;
    end();
    expect(v.has('s1')).toBe(false);
  });

  it('同じ会話の tail が重なっても、全部答えるまで開いている', () => {
    const v = new PhoneViewing(() => 0);
    const a = v.begin('s1');
    const b = v.begin('s1');
    a();
    expect(v.has('s1')).toBe(true);
    b();
    expect(v.has('s1')).toBe(false);
  });

  it('whenGone は、tail が答えてから PHONE_VIEWING_GRACE_MS 次の tail が来なければ 1 回呼ぶ', async () => {
    const timers = new FakeTimers();
    const v = new PhoneViewing(() => timers.now, timers);
    const end = v.begin('s1');
    const gone = vi.fn();
    v.whenGone('s1', gone);
    await timers.advance(5_000);
    expect(gone).not.toHaveBeenCalled();
    end();
    await timers.advance(PHONE_VIEWING_GRACE_MS - 1);
    expect(gone).not.toHaveBeenCalled();
    await timers.advance(1);
    expect(gone).toHaveBeenCalledTimes(1);
    await timers.advance(60_000);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('答えた後すぐ次の tail が来れば（ページを見ている）、呼ばずに待ち続ける', async () => {
    const timers = new FakeTimers();
    const v = new PhoneViewing(() => timers.now, timers);
    const end1 = v.begin('s1');
    const gone = vi.fn();
    v.whenGone('s1', gone);
    end1();
    await timers.advance(100);
    const end2 = v.begin('s1');
    await timers.advance(PHONE_VIEWING_GRACE_MS * 2);
    expect(gone).not.toHaveBeenCalled();
    end2();
    await timers.advance(PHONE_VIEWING_GRACE_MS);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('答えない tail が残っても、待ちの上限と余裕を過ぎたら呼ぶ', async () => {
    const timers = new FakeTimers();
    const v = new PhoneViewing(() => timers.now, timers);
    v.begin('s1');
    const gone = vi.fn();
    v.whenGone('s1', gone);
    await timers.advance(PEER_CHAT_WAIT_MAX_MS + PHONE_VIEWING_SLACK_MS + PHONE_VIEWING_GRACE_MS + 10);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('開いていない会話の whenGone は、猶予の後に呼ぶ', async () => {
    const timers = new FakeTimers();
    const v = new PhoneViewing(() => timers.now, timers);
    const gone = vi.fn();
    v.whenGone('s1', gone);
    await timers.advance(PHONE_VIEWING_GRACE_MS);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('離れたページの tail が残っても、待ちの上限と余裕を過ぎたら数えない', () => {
    let now = 0;
    const v = new PhoneViewing(() => now);
    v.begin('s1');
    now = PEER_CHAT_WAIT_MAX_MS + PHONE_VIEWING_SLACK_MS;
    expect(v.has('s1')).toBe(true);
    now += 1;
    expect(v.has('s1')).toBe(false);
  });
});
