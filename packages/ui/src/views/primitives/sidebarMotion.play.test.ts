// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LAYOUT_MOVING_ATTR } from './layoutMotion.ts';
import { MOVING_ATTR, playSidebarMotion } from './sidebarMotion.ts';

// jsdom は --dur を読めず 0 になり、動きを作らずに返る。ここでは長さがある場合の組み立てを見る。
vi.mock('./motion.ts', () => ({ motionMs: (t: string) => (t === '--dur-slide' ? 200 : 420), motionEase: (t: string) => t }));

type Call = { el: Element; keyframes: Keyframe[]; opts: KeyframeAnimationOptions };

function mount(collapsed: boolean) {
  document.body.innerHTML = `
    <div class="shell"${collapsed ? ' data-sidebar="collapsed"' : ''}>
      <nav class="sidebar"><div class="nav-row"><a class="nav-item"><svg></svg><span class="nav-label">ホーム</span></a><button class="btn sidebar-toggle"><svg></svg></button></div></nav>
      <header class="header"><div class="header-brand"><a class="brand"><img class="brand-mark"><span class="brand-word">Hangar</span></a></div><div class="header-row"></div></header>
      <div class="banners"></div>
      <main class="main"></main>
    </div>`;
  const calls: Call[] = [];
  const anim = () => ({ finished: new Promise(() => {}), cancel: () => {} });
  Element.prototype.animate = function (this: Element, keyframes: Keyframe[] | PropertyIndexedKeyframes | null, opts?: number | KeyframeAnimationOptions) {
    calls.push({ el: this, keyframes: keyframes as Keyframe[], opts: opts as KeyframeAnimationOptions });
    return anim() as unknown as Animation;
  };
  const shell = document.querySelector<HTMLElement>('.shell')!;
  shell.getAnimations = () => [];
  // 本文の左端は、サイドバーが開いていると 260、閉じていると 60 にある（jsdom は配置を持たないので差し替える）。
  const left = () => (shell.dataset.sidebar === 'collapsed' ? 60 : 260);
  for (const sel of ['.main', '.banners', '.header-row']) {
    document.querySelector<HTMLElement>(sel)!.getBoundingClientRect = () => ({ left: left(), top: 0, width: 800, height: 600, right: left() + 800, bottom: 600, x: left(), y: 0, toJSON: () => ({}) });
  }
  return { shell, calls };
}

afterEach(() => { delete (Element.prototype as { animate?: unknown }).animate; });

describe('サイドバーの開閉の動き（長さがあるとき）', () => {
  // 大きさは最初の 1 回で決める。列の幅（と --col1）は動かさず、補間もしない。
  it('列の幅と --col1 を動かさない', () => {
    for (const collapsed of [true, false]) {
      const { shell, calls } = mount(collapsed);
      playSidebarMotion(shell);
      expect(calls.some((c) => c.el === shell)).toBe(false);
      for (const c of calls) for (const k of c.keyframes) expect(Object.keys(k)).not.toEqual(expect.arrayContaining(['gridTemplateColumns']));
    }
  });
  // 端末の寸法合わせは、大きさが決まった最初の 1 回だけ。動いている間に止めておく印（data-layout-moving）を付けない。
  it('動いている間、端末の寸法合わせを止める印を付けない', () => {
    const { shell } = mount(true);
    playSidebarMotion(shell);
    expect(shell).not.toHaveAttribute(LAYOUT_MOVING_ATTR);
  });
  // 面（本文、バナー、ヘッダの右の行）は、前の左端から今の左端へ transform だけで滑る。長さは --dur-slide、曲線は --ease-enter。
  it('本文、バナー、ヘッダの右の行を、前の左端から transform で滑らせる', () => {
    for (const [collapsed, dx] of [[true, 200], [false, -200]] as const) {
      const { shell, calls } = mount(collapsed);
      playSidebarMotion(shell);
      for (const sel of ['.main', '.banners', '.header-row']) {
        const c = calls.find((x) => x.el.matches(sel))!;
        expect(c, sel).toBeDefined();
        expect(c.opts.duration).toBe(200);
        expect(c.opts.easing).toBe('--ease-enter');
        expect(Object.keys(c.keyframes[0]!)).toEqual(['transform']);
        expect(c.keyframes[0]!.transform).toBe(`translateX(${dx}px)`);
        expect(c.keyframes[1]!.transform).toBe('none');
      }
    }
  });
  // サイドバーの幅は、箱の中身だけが動くので、幅を補間して前の幅から今の幅へ寄せる。
  it('サイドバーの箱を、前の幅から今の幅へ同じ長さで動かす', () => {
    const { shell, calls } = mount(true);
    playSidebarMotion(shell);
    const side = calls.find((c) => c.el.classList.contains('sidebar'))!;
    expect(side.opts.duration).toBe(200);
    expect(Object.keys(side.keyframes[0]!)).toEqual(['width']);
  });
  // ロゴはヘッダにあって開閉では動かさない。図のハンガーだけが、サイドバーに引かれて揺れる。
  it('ヘッダの図を、閉じると右へ、開くと左へ揺らし、ロゴの箱は動かさない', () => {
    for (const collapsed of [true, false]) {
      const { shell, calls } = mount(collapsed);
      playSidebarMotion(shell);
      const swing = calls.find((c) => c.el.classList.contains('brand-mark'))!;
      expect(swing.opts.composite).toBe('add');
      const first = swing.keyframes.find((k) => /rotate\((-?[\d.]+)deg\)/.exec(String(k.transform)) && Number(/rotate\((-?[\d.]+)deg\)/.exec(String(k.transform))![1]) !== 0)!;
      const deg = Number(/rotate\((-?[\d.]+)deg\)/.exec(String(first.transform))![1]);
      expect(Math.sign(deg)).toBe(collapsed ? 1 : -1);
      expect(calls.some((c) => c.el.classList.contains('brand'))).toBe(false);
    }
  });
  it('開閉のボタンも、項目と同じく箱を動かす', () => {
    const { shell, calls } = mount(false);
    playSidebarMotion(shell);
    expect(calls.some((c) => c.el.classList.contains('sidebar-toggle'))).toBe(true);
    expect(calls.some((c) => c.el.classList.contains('nav-item'))).toBe(true);
  });
  // 開閉し直すと前の動きは取り消される。取り消された動きの後始末（遅れて来る）が、新しい動きの印を外してはならない。
  it('途中で開閉し直しても、印は新しい動きが終わるまで残る', async () => {
    const { shell } = mount(false);
    const slides: { resolve: () => void; reject: () => void }[] = [];
    Element.prototype.animate = function (this: Element) {
      if (!this.classList.contains('sidebar')) return { finished: new Promise(() => {}), cancel: () => {} } as unknown as Animation;
      let resolve!: () => void; let reject!: () => void;
      const finished = new Promise<void>((res, rej) => { resolve = res; reject = () => rej(new Error('cancelled')); });
      slides.push({ resolve, reject });
      return { finished, cancel: () => {} } as unknown as Animation;
    };
    playSidebarMotion(shell);
    playSidebarMotion(shell);
    slides[0]!.reject();
    await Promise.resolve(); await Promise.resolve();
    expect(shell).toHaveAttribute(MOVING_ATTR);
    slides[1]!.resolve();
    await Promise.resolve(); await Promise.resolve();
    expect(shell).not.toHaveAttribute(MOVING_ATTR);
  });
});
