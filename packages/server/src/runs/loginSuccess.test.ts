import { describe, expect, it } from 'vitest';
import { watchLoginSuccess } from './loginSuccess.ts';

const SCREEN = '● Login reached its time limit · Please run /login\n  Login\n  Logged in as someone@example.com\n  ✔ Login successful. Press Enter to continue\n';

function manualTimers() {
  const fns = new Map<number, () => void>();
  let n = 0;
  return {
    timers: { setInterval: ((fn: () => void) => { fns.set(++n, fn); return n as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval, clearInterval: ((id: number) => { fns.delete(id); }) as unknown as typeof clearInterval },
    tick: () => { for (const fn of [...fns.values()]) fn(); },
    active: () => fns.size,
  };
}

describe('watchLoginSuccess', () => {
  it('入力待ち（active）の間にこの画面が出たら 1 回だけ呼び、画面が変わるまで重ねて呼ばない', () => {
    const m = manualTimers();
    let screen = '❯ ';
    let active = true;
    let n = 0;
    watchLoginSuccess({ capture: () => screen, active: () => active, onSuccess: () => { n++; }, timers: m.timers });
    m.tick();
    expect(n).toBe(0);
    screen = SCREEN;
    m.tick();
    m.tick();
    expect(n).toBe(1);
    screen = '❯ ';
    m.tick();
    screen = SCREEN;
    m.tick();
    expect(n).toBe(2);
    active = false;
    m.tick();
    active = true;
    m.tick();
    expect(n).toBe(3);
  });

  it('active でない間は画面を読まない。止めると何も呼ばない', () => {
    const m = manualTimers();
    let reads = 0;
    let n = 0;
    const stop = watchLoginSuccess({ capture: () => { reads++; return SCREEN; }, active: () => false, onSuccess: () => { n++; }, timers: m.timers });
    m.tick();
    expect(reads).toBe(0);
    stop();
    expect(m.active()).toBe(0);
    expect(n).toBe(0);
  });

  it('読みに失敗した回は投げずに次を待つ', async () => {
    const m = manualTimers();
    let n = 0;
    let fail = true;
    watchLoginSuccess({ capture: () => (fail ? Promise.reject(new Error('x')) : Promise.resolve(SCREEN)), active: () => true, onSuccess: () => { n++; }, timers: m.timers });
    m.tick();
    await new Promise((r) => setTimeout(r, 0));
    fail = false;
    m.tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(n).toBe(1);
  });
});
