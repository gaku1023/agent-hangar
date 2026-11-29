// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rowVisible, slideCurrent } from './currentSlide.ts';

const rect = (top: number, height = 30): DOMRect => ({ top, bottom: top + height, height, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}) });
const at = (el: Element, top: number, height = 30) => { el.getBoundingClientRect = () => rect(top, height); };
const $ = (sel: string) => document.querySelector<HTMLElement>(sel)!;
const animate = vi.fn();

beforeEach(() => {
  animate.mockReset();
  HTMLElement.prototype.animate = animate as never;
  document.documentElement.style.setProperty('--dur-swap', '150ms');
  document.documentElement.style.setProperty('--ease-enter', 'cubic-bezier(0.2, 0.8, 0.2, 1)');
  document.body.innerHTML = '<section id="sec"><div class="side-live-scroll"><a class="side-live-row" data-id="a"></a><a class="side-live-row" data-id="b" aria-current="page"></a></div></section>';
  at($('.side-live-scroll'), 0, 300);
  at($('[data-id="a"]'), 40);
  at($('[data-id="b"]'), 100);
});

describe('slideCurrent', () => {
  it('前の行の位置から今の行の位置へ、背景の ::before を滑らせる。長さと曲線は動きのトークン', () => {
    expect(slideCurrent($('#sec'), 'a', 'b')).toBe(true);
    expect(animate).toHaveBeenCalledWith([{ transform: 'translateY(-60px)' }, { transform: 'none' }], expect.objectContaining({ duration: 150, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', pseudoElement: '::before' }));
  });
  it('前の行が畳まれて見えないなら、滑らせない', () => {
    at($('[data-id="a"]'), 0, 0);
    expect(slideCurrent($('#sec'), 'a', 'b')).toBe(false);
    expect(animate).not.toHaveBeenCalled();
  });
  it('前の行が一覧の外へスクロールしていれば、滑らせない', () => {
    at($('[data-id="a"]'), -200);
    expect(slideCurrent($('#sec'), 'a', 'b')).toBe(false);
  });
  it('前の行がもう無ければ、滑らせない', () => {
    $('[data-id="a"]').remove();
    expect(slideCurrent($('#sec'), 'a', 'b')).toBe(false);
  });
  it('動きを減らす設定（長さ 0）では、滑らせない', () => {
    document.documentElement.style.setProperty('--dur-swap', '0ms');
    expect(slideCurrent($('#sec'), 'a', 'b')).toBe(false);
  });
});

describe('rowVisible', () => {
  it('消えゆく（inert）行は見えていないとみなす', () => {
    $('[data-id="a"]').setAttribute('inert', '');
    expect(rowVisible($('[data-id="a"]'))).toBe(false);
  });
});
