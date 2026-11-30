import { describe, expect, it } from 'vitest';
import { DEFAULT_DEFER_ASK, type AwayDto, type DeferAskSetting } from '@agent-hangar/shared';
import { HookDecisions } from '../sessions/hookDecisions.ts';
import { AwayState } from './away.ts';

const MIN = 60_000;
const bash = { providerSessionId: 'u1', tool: 'Bash', input: 'git push', toolInput: { command: 'git push' }, suggestions: [] as unknown[] };
const uq = (q = 'Which?') => ({ providerSessionId: 'u1', tool: 'AskUserQuestion', input: '', toolInput: { questions: [{ question: q, multiSelect: false, options: [{ label: 'A (Recommended)' }, { label: 'B' }] }] }, suggestions: [] as unknown[] });

function world(setting: DeferAskSetting = DEFAULT_DEFER_ASK) {
  let now = 1_000_000;
  const viewing = new Set<string>();
  const events: AwayDto[] = [];
  const decisions = new HookDecisions({ now: () => now });
  const cfg = { s: setting };
  const away = new AwayState({ decisions, isViewing: (id) => viewing.has(id), setting: () => cfg.s, now: () => now, broadcast: (a) => { events.push(a); }, timers: false });
  decisions.onChange(() => away.evaluate());
  const advance = (ms: number) => { now += ms; away.evaluate(); };
  return { decisions, away, viewing, events, cfg, advance, at: () => now };
}
const output = async (d: HookDecisions, sessionId: string, id: string) => {
  const r = await d.wait(sessionId, id, 10);
  return r.t === 'answer' ? (r.output as { hookSpecificOutput: { decision: { message?: string } } }).hookSpecificOutput.decision : r;
};

describe('AwayState（答えがないとき任せる）', () => {
  it('質問の待ちが開いて minutes 経つと点き、開いている待ちが全部 defer・hold で決まる', async () => {
    const w = world();
    const q1 = w.decisions.open('s1', uq('one'));
    const q2 = w.decisions.open('s2', uq('two'));
    const p = w.decisions.open('s1', bash);
    w.advance(5 * MIN - 1);
    expect(w.away.current().on).toBe(false);
    w.advance(1);
    expect(w.away.current()).toMatchObject({ on: true, by: 'timeout', since: w.at(), deferAt: null });
    expect((await output(w.decisions, 's1', q1)) as { message: string }).toMatchObject({ message: expect.stringContaining('"one" -> "A (Recommended)"') });
    expect((await output(w.decisions, 's2', q2)) as { message: string }).toMatchObject({ message: expect.stringContaining('"two"') });
    expect((await output(w.decisions, 's1', p)) as { message: string }).toMatchObject({ message: expect.stringContaining('cannot approve') });
    expect(w.events.at(-1)?.on).toBe(true);
  });

  it('許可の待ちだけでは時計は動かない', () => {
    const w = world();
    w.decisions.open('s1', bash);
    w.advance(60 * MIN);
    expect(w.away.current().on).toBe(false);
  });

  it('点いている間に開いた待ちは、すぐ同じに決まる', async () => {
    const w = world();
    w.away.set(true);
    const q = w.decisions.open('s1', uq());
    const p = w.decisions.open('s1', bash);
    expect((await output(w.decisions, 's1', q)) as { message: string }).toMatchObject({ message: expect.stringContaining('provisionally') });
    expect((await output(w.decisions, 's1', p)) as { message: string }).toMatchObject({ message: expect.stringContaining('cannot approve') });
  });

  it('見ている間は数えず、離れたら残りから数える', () => {
    const w = world();
    w.decisions.open('s1', uq());
    w.advance(3 * MIN);
    w.viewing.add('s1');
    w.advance(20 * MIN);
    expect(w.away.current().on).toBe(false);
    expect(w.away.current().deferAt).toBeNull();
    w.viewing.delete('s1');
    w.advance(MIN);
    expect(w.away.current().deferAt).toBe(w.at() + 2 * MIN);
    w.advance(2 * MIN - 1);
    expect(w.away.current().on).toBe(false);
    w.advance(1);
    expect(w.away.current().on).toBe(true);
  });

  it('時計は最初の 1 件から 1 本で、あとから開いた質問で延びない', () => {
    const w = world();
    w.decisions.open('s1', uq('a'));
    w.advance(4 * MIN);
    w.decisions.open('s2', uq('b'));
    w.advance(MIN);
    expect(w.away.current().on).toBe(true);
  });

  it('待ちが全部閉じたら数え直す', () => {
    const w = world();
    w.decisions.open('s1', uq());
    w.advance(4 * MIN);
    w.decisions.closeSession('s1');
    w.decisions.open('s1', uq());
    w.advance(4 * MIN);
    expect(w.away.current().on).toBe(false);
  });

  it('back で消え、次の待ちからまた数える', () => {
    const w = world();
    w.decisions.open('s1', uq());
    w.advance(5 * MIN);
    expect(w.away.current().on).toBe(true);
    w.decisions.closeSession('s1');
    w.away.back();
    expect(w.away.current().on).toBe(false);
    w.decisions.open('s1', uq());
    w.advance(4 * MIN);
    expect(w.away.current().on).toBe(false);
    w.advance(MIN);
    expect(w.away.current().on).toBe(true);
  });

  it('API の切り（set(false)）でも消える', () => {
    const w = world();
    w.away.set(true);
    expect(w.away.current()).toMatchObject({ on: true, by: 'manual' });
    expect(w.away.set(false).on).toBe(false);
  });

  it('minutes 0 では時間で点かず、手でだけ点く。enabled false では手でも点かない', () => {
    const w = world({ enabled: true, minutes: 0 });
    w.decisions.open('s1', uq());
    w.advance(600 * MIN);
    expect(w.away.current().on).toBe(false);
    expect(w.away.set(true).on).toBe(true);
    const off = world({ enabled: false, minutes: 5 });
    off.decisions.open('s1', uq());
    off.advance(600 * MIN);
    expect(off.away.current().on).toBe(false);
    expect(off.away.set(true).on).toBe(false);
  });

  it('設定を切ると、点いていても消える', () => {
    const w = world();
    w.away.set(true);
    w.cfg.s = { enabled: false, minutes: 5 };
    w.away.evaluate();
    expect(w.away.current().on).toBe(false);
  });
});
