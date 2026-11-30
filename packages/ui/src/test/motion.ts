import { vi } from 'vitest';

/**
 * 試験の中で、ルート（document.documentElement）の動きのトークンの値を差し込む。
 * jsdom は tokens.css を読まないので、計算済みの値を直に返す。
 * ほかの要素の getComputedStyle は本物のままにする（testing-library が見え方の判断に使う）。
 * jsdom は子要素へカスタムプロパティを継がせないので、li などの上で動かす試験は everywhere を真にする。
 * その場合は任意の要素で「--」で始まる名前だけ差し込み（無ければ空）、ほかの名前は本物の値を返す。
 * 返した関数で元に戻す。
 */
export function fakeMotionTokens(values: Record<string, string> = { '--dur-fast': '200ms', '--dur': '420ms', '--dur-exit': '250ms', '--ease-out': 'cubic-bezier(0.16, 1, 0.3, 1)', '--ease-in': 'cubic-bezier(0.4, 0, 1, 1)', '--rise': '6px', '--ease-enter': 'cubic-bezier(0.2, 0.8, 0.2, 1)', '--ease-leave': 'cubic-bezier(0.2, 0.8, 0.2, 1)', '--dur-press': '110ms', '--dur-fold-in': '180ms', '--dur-fold-out': '180ms', '--dur-dialog-in': '180ms', '--dur-dialog-out': '120ms', '--dur-palette-in': '150ms', '--dur-palette-out': '120ms', '--dur-notice-in': '220ms', '--dur-notice-out': '200ms', '--dur-notice-away': '140ms', '--dur-slide': '200ms', '--dur-late': '120ms', '--dur-pillar-in': '200ms', '--dur-pillar-out': '180ms', '--dur-menu-in': '130ms', '--dur-menu-out': '90ms', '--dur-screen-in': '180ms', '--dur-screen-out': '180ms' }, opts: { everywhere?: boolean } = {}): () => void {
  const real = window.getComputedStyle.bind(window);
  const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
    if (opts.everywhere) {
      return new Proxy(real(el, pseudo), {
        get(target, prop) {
          if (prop === 'getPropertyValue') return (n: string) => (n.startsWith('--') ? (values[n] ?? '') : target.getPropertyValue(n));
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    }
    return el === document.documentElement ? ({ getPropertyValue: (n: string) => values[n] ?? '' } as CSSStyleDeclaration) : real(el, pseudo);
  });
  return () => spy.mockRestore();
}
