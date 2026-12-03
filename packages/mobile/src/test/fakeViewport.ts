/** 試験用の visualViewport。height を変えて resize を送ると、キーボードが出た・閉じたのと同じになる。 */
export type FakeViewport = { set: (height: number, offsetTop?: number) => void; restore: () => void };

export function fakeViewport(innerHeight = 844): FakeViewport {
  const target = new EventTarget();
  const vv = Object.assign(target, { height: innerHeight, offsetTop: 0, width: 390 });
  const prevVv = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const prevIh = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
  return {
    set(height, offsetTop = 0) {
      vv.height = height;
      vv.offsetTop = offsetTop;
      target.dispatchEvent(new Event('resize'));
    },
    restore() {
      if (prevVv) Object.defineProperty(window, 'visualViewport', prevVv);
      else delete (window as { visualViewport?: unknown }).visualViewport;
      if (prevIh) Object.defineProperty(window, 'innerHeight', prevIh);
    },
  };
}
