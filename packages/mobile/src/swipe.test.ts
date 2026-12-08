import { describe, expect, it } from 'vitest';
import { blocksSwipe, lockAxis, settleMs, shouldComplete, SWIPE, Velocity } from './swipe.ts';

describe('lockAxis', () => {
  it('遊びの内では決めない', () => {
    expect(lockAxis(4, 3)).toBeNull();
    expect(lockAxis(-SWIPE.slop + 1, 0)).toBeNull();
  });
  it('横が勝てば x、縦が勝てば y（同じなら縦に譲る）', () => {
    expect(lockAxis(30, 5)).toBe('x');
    expect(lockAxis(-30, 5)).toBe('x');
    expect(lockAxis(5, 30)).toBe('y');
    expect(lockAxis(20, 20)).toBe('y');
  });
});

describe('shouldComplete', () => {
  it('幅の 35% を超えて動いたら、遅くても戻りきる', () => {
    expect(shouldComplete(400 * 0.36, 0, 400)).toBe(true);
    expect(shouldComplete(400 * 0.3, 0, 400)).toBe(false);
  });
  it('短くても速く払えば戻りきる。向きが逆の速さでは戻らない', () => {
    expect(shouldComplete(40, 0.6, 400)).toBe(true);
    expect(shouldComplete(40, 0.3, 400)).toBe(false);
    expect(shouldComplete(200, -0.6, 400)).toBe(false);
  });
  it('動いていなければ戻らない', () => {
    expect(shouldComplete(0, 1, 400)).toBe(false);
  });
});

describe('Velocity', () => {
  it('直近の動きから px/ms を出す（古い点は捨てる）', () => {
    const v = new Velocity();
    v.add(0, 0);
    v.add(500, 10);
    v.add(550, 60);
    v.add(600, 110);
    expect(v.get()).toBeCloseTo(1, 5);
  });
  it('点が 1 つなら 0', () => {
    const v = new Velocity();
    v.add(0, 100);
    expect(v.get()).toBe(0);
  });
});

describe('settleMs', () => {
  it('残りが短いほど短く、上限は base', () => {
    expect(settleMs(400, 400, 300)).toBe(300);
    expect(settleMs(100, 400, 300)).toBeLessThan(settleMs(300, 400, 300));
    expect(settleMs(0, 400, 300)).toBeGreaterThan(0);
  });
  it('動きを減らす設定（base 0）では 0', () => {
    expect(settleMs(200, 400, 0)).toBe(0);
  });
});

describe('blocksSwipe', () => {
  const build = (html: string): HTMLElement => {
    const root = document.createElement('div');
    root.setAttribute('role', 'dialog');
    root.append(...Array.from(new DOMParser().parseFromString(html, 'text/html').body.childNodes));
    document.body.append(root);
    return root;
  };
  it('ふつうの本文では払える', () => {
    const root = build('<div class="body"><p id="t">本文</p></div>');
    expect(blocksSwipe(root.querySelector('#t'), root)).toBe(false);
  });
  it('左へ戻せる横スクロールの枠の中では、枠に譲る', () => {
    const root = build('<pre id="pre"><code id="t">long</code></pre>');
    const pre = root.querySelector<HTMLElement>('#pre')!;
    expect(blocksSwipe(root.querySelector('#t'), root)).toBe(false);
    pre.scrollLeft = 40;
    Object.defineProperty(pre, 'scrollLeft', { value: 40, configurable: true });
    expect(blocksSwipe(root.querySelector('#t'), root)).toBe(true);
  });
  it('入力欄、中のシートと幕では払わない', () => {
    const root = build('<textarea id="ta"></textarea><input id="in"><div class="scrim" id="sc"></div><div role="dialog" class="bsheet"><button id="b">x</button></div>');
    expect(blocksSwipe(root.querySelector('#ta'), root)).toBe(true);
    expect(blocksSwipe(root.querySelector('#in'), root)).toBe(true);
    expect(blocksSwipe(root.querySelector('#sc'), root)).toBe(true);
    expect(blocksSwipe(root.querySelector('#b'), root)).toBe(true);
  });
  it('対象が無ければ払わない', () => {
    const root = build('');
    expect(blocksSwipe(null, root)).toBe(true);
  });
});
