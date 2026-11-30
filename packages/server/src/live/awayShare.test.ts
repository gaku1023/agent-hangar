import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { onRowChange } from '../db/notify.ts';
import { AwayState } from '../asks/away.ts';
import { HookDecisions } from '../sessions/hookDecisions.ts';
import { AwayShare, AWAY_SHARE_STALE_MS } from './awayShare.ts';

let db: Db;
let clock: number;
let urgent: boolean[];
let off: () => void;
const me = { id: 'mac', name: 'Mac', platform: 'darwin' };
const row = (id: string) => db.prepare('select away_on, away_at from devices where id = ?').get(id) as { away_on: number | null; away_at: number | null } | undefined;
/** もう 1 台の PC の行が同期で降りてきた。 */
const remote = (on: boolean, at: number) => {
  db.prepare('insert or replace into devices (id, name, platform, away_on, away_at, updated_at, origin_device) values (?,?,?,?,?,?,?)').run('win', 'Win', 'win32', on ? 1 : 0, at, at, 'win');
};

function world() {
  const decisions = new HookDecisions({ now: () => clock });
  let share: AwayShare | null = null;
  const away = new AwayState({ decisions, isViewing: () => false, setting: () => ({ enabled: true, minutes: 5 }), now: () => clock, timers: false, onToggle: (on, at) => share?.publish(on, at) });
  share = new AwayShare({ db, device: me, away, now: () => clock });
  return { away, share };
}

beforeEach(() => {
  db = openDb(':memory:');
  clock = 1_000_000;
  urgent = [];
  off = onRowChange((c) => { if (c.table === 'devices' && c.origin === 'write') urgent.push(c.urgent === true); });
});
afterEach(() => { off(); db.close(); });

describe('AwayShare（「任せる」の点灯を 2 台で共有）', () => {
  it('この PC で点けたら devices の行に急ぎで書き、消したら消灯を書く', () => {
    const { away } = world();
    away.set(true);
    expect(row('mac')).toEqual({ away_on: 1, away_at: clock });
    expect(urgent).toEqual([true]);
    clock += 10;
    away.back();
    expect(row('mac')).toEqual({ away_on: 0, away_at: clock });
    expect(urgent).toEqual([true, true]);
  });

  it('ほかの PC の行の変化が、この PC の最後の変化より新しければ当てる', () => {
    const { away, share } = world();
    remote(true, clock + 5);
    share.pull();
    expect(away.current()).toMatchObject({ on: true, by: 'manual' });
    // 当てたことは書き戻さない。
    expect(row('mac')).toBeUndefined();
    remote(false, clock + 9);
    share.pull();
    expect(away.current().on).toBe(false);
  });

  it('この PC の変化の方が新しければ、古いほかの PC の行は当てない', () => {
    const { away, share } = world();
    clock += 100;
    away.set(true);
    remote(false, clock - 50);
    share.pull();
    expect(away.current().on).toBe(true);
  });

  it('古い点灯の行（取り残し）は当てない', () => {
    const { away, share } = world();
    clock += AWAY_SHARE_STALE_MS + 10;
    remote(true, 1_000_000);
    share.pull();
    expect(away.current().on).toBe(false);
  });

  it('start は起動時に引き、返り値で外れる', () => {
    const { away, share } = world();
    remote(true, clock + 1);
    const stop = share.start();
    expect(away.current().on).toBe(true);
    stop();
  });
});
