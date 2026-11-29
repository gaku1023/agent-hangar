// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { showPathAsk } from './pathAsk.ts';

afterEach(() => { document.body.innerHTML = ''; });

describe('showPathAsk', () => {
  it('押した所の下に 2 つのボタンを出し、選んだ方を返して閉じる', async () => {
    const choose = vi.fn();
    showPathAsk({ x: 40, y: 100, labels: { reveal: 'Finder で表示', run: '実行' }, choose });
    const pop = document.querySelector<HTMLElement>('.term-path-pop')!;
    expect(pop.style.top).toBe('106px');
    const buttons = [...pop.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons).toEqual(['Finder で表示', '実行']);
    pop.querySelectorAll('button')[1]!.click();
    expect(choose).toHaveBeenCalledWith('run');
    await vi.waitFor(() => expect(document.querySelector('.term-path-pop')).toBeNull());
  });

  it('外を押すか Esc で、何も選ばずに閉じる。新しく出すと前のものは閉じる', async () => {
    const choose = vi.fn();
    showPathAsk({ x: 0, y: 0, labels: { reveal: 'a', run: 'b' }, choose });
    showPathAsk({ x: 0, y: 0, labels: { reveal: 'a', run: 'b' }, choose });
    await vi.waitFor(() => expect(document.querySelectorAll('.term-path-pop')).toHaveLength(1));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await vi.waitFor(() => expect(document.querySelector('.term-path-pop')).toBeNull());
    expect(choose).not.toHaveBeenCalled();
  });
});
