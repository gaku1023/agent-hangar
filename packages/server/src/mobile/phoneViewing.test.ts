import { describe, expect, it } from 'vitest';
import { PEER_CHAT_WAIT_MAX_MS } from '@agent-hangar/shared';
import { PHONE_VIEWING_SLACK_MS, PhoneViewing } from './phoneViewing.ts';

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
