import { fadeOut, liftIn } from '../views/primitives/motionKit.ts';

/**
 * 端末の中の実行ファイルのパスを押したときの吹き出し。本文の吹き出し（Markdown.tsx の md-path-pop）と同じ見た目で、押した所のすぐ下に出す。
 * 端末は React の外にあるので、DOM を直に組む。外を押す、Esc、どちらかのボタンで閉じる。同時に出るのは 1 つだけ。
 */
let current: (() => void) | null = null;

export function showPathAsk(o: { x: number; y: number; labels: { reveal: string; run: string }; choose: (mode: 'reveal' | 'run') => void; doc?: Document }): () => void {
  current?.();
  const doc = o.doc ?? document;
  const pop = doc.createElement('div');
  pop.className = 'md-path-pop term-path-pop';
  pop.setAttribute('role', 'dialog');
  pop.style.left = `${Math.round(o.x)}px`;
  pop.style.top = `${Math.round(o.y + 6)}px`;
  const button = (label: string, cls: string, mode: 'reveal' | 'run') => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', () => { close(); o.choose(mode); });
    return b;
  };
  pop.append(button(o.labels.reveal, 'btn', 'reveal'), button(o.labels.run, 'btn btn-danger', 'run'));
  const away = (e: Event) => { if (!pop.contains(e.target as Node)) close(); };
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    if (current === close) current = null;
    doc.removeEventListener('pointerdown', away, true);
    doc.removeEventListener('keydown', esc, true);
    void fadeOut(pop).then(() => pop.remove());
  }
  doc.body.append(pop);
  liftIn(pop);
  doc.addEventListener('pointerdown', away, true);
  doc.addEventListener('keydown', esc, true);
  current = close;
  return close;
}
