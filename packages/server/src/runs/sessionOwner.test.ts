import { describe, expect, it } from 'vitest';
import type { PaneKey } from '../tmux/pane.ts';
import { watchSessionOwner } from './sessionOwner.ts';

const OWNER = '⏺ ok\n  This session belongs to another account\n  Started as    another account\n  Logged in as  someone@example.com\n  ❯ Exit Claude Code\n    Change login\n    Copy to someone@example.com and continue\n  Enter to confirm · Esc to exit\n';
const CONFIRM = '⏺ ok\n  Copy this session to someone@example.com?\n  Continuing this conversation in a new account shares its history.\n    Continue\n  ❯ Go Back\n  Enter to confirm · Esc to cancel\n';
const PROMPT = '⏺ ok\n∷ Copied to someone@example.com.\n❯ \n';

function manualTimers() {
  const fns = new Map<number, () => void>();
  let n = 0;
  return {
    timers: { setInterval: ((fn: () => void) => { fns.set(++n, fn); return n as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval, clearInterval: ((id: number) => { fns.delete(id); }) as unknown as typeof clearInterval },
    tick: () => { for (const fn of [...fns.values()]) fn(); },
    active: () => fns.size,
  };
}

describe('watchSessionOwner', () => {
  it('copies the session through both questions, then reports the new ID once and stops', () => {
    const m = manualTimers();
    let screen = '';
    let moved: string | null = null;
    const sent: PaneKey[][] = [];
    const got: string[] = [];
    watchSessionOwner({ capture: () => screen, keys: (k) => { sent.push(k); }, movedTo: () => moved, onMoved: (to) => { got.push(to); }, timers: m.timers });
    m.tick();
    expect(sent).toEqual([]);
    screen = OWNER;
    m.tick();
    m.tick();
    expect(sent).toEqual([['down', 'down', 'enter']]);
    screen = CONFIRM;
    m.tick();
    expect(sent).toEqual([['down', 'down', 'enter'], ['up', 'enter']]);
    screen = PROMPT;
    m.tick();
    expect(got).toEqual([]);
    moved = 'new-id';
    m.tick();
    m.tick();
    expect(got).toEqual(['new-id']);
    expect(m.active()).toBe(0);
  });

  // Claude Code 2.1.340 以降は、Copy を選ぶと確かめの段を出さずにすぐ写す。
  it('reports the new ID when the copy happens without the confirm question', () => {
    const m = manualTimers();
    let screen = OWNER;
    let moved: string | null = null;
    const sent: PaneKey[][] = [];
    const got: string[] = [];
    watchSessionOwner({ capture: () => screen, keys: (k) => { sent.push(k); }, movedTo: () => moved, onMoved: (to) => { got.push(to); }, timers: m.timers });
    m.tick();
    expect(sent).toEqual([['down', 'down', 'enter']]);
    screen = PROMPT;
    moved = 'new-id';
    m.tick();
    expect(got).toEqual(['new-id']);
    expect(m.active()).toBe(0);
  });

  it('answers the same question again when the keys did not land', () => {
    const m = manualTimers();
    const sent: PaneKey[][] = [];
    watchSessionOwner({ capture: () => OWNER, keys: (k) => { sent.push(k); }, movedTo: () => null, onMoved: () => {}, timers: m.timers, retryTicks: 3 });
    for (let i = 0; i < 4; i++) m.tick();
    expect(sent.length).toBe(2);
  });

  it('continues in place without waiting for a new ID', () => {
    const m = manualTimers();
    const sent: PaneKey[][] = [];
    const inPlace = OWNER.replace('    Change login', '    Continue this session as someone@example.com\n    Change login');
    let screen = inPlace;
    const got: string[] = [];
    watchSessionOwner({ capture: () => screen, keys: (k) => { sent.push(k); }, movedTo: () => 'x', onMoved: (to) => { got.push(to); }, timers: m.timers });
    m.tick();
    expect(sent).toEqual([['down', 'enter']]);
    screen = PROMPT;
    m.tick();
    expect(got).toEqual([]);
  });

  it('gives up when no question shows up in time', () => {
    const m = manualTimers();
    watchSessionOwner({ capture: () => PROMPT, keys: () => {}, movedTo: () => null, onMoved: () => {}, timers: m.timers, giveUpTicks: 5 });
    for (let i = 0; i < 5; i++) m.tick();
    expect(m.active()).toBe(0);
  });

  it('skips a tick whose read fails, and stop() ends it', () => {
    const m = manualTimers();
    const stop = watchSessionOwner({ capture: () => { throw new Error('gone'); }, keys: () => {}, movedTo: () => null, onMoved: () => {}, timers: m.timers });
    m.tick();
    expect(m.active()).toBe(1);
    stop();
    expect(m.active()).toBe(0);
  });
});
