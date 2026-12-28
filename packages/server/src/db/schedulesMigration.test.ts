import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dbVersionOf, seedDbAt } from '../../test/oldDb.ts';
import { openDb } from './open.ts';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-schedules-migration-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('版 45：予定と履歴の表', () => {
  it('版 44 の DB を開くと、空の schedules と schedule_runs ができる', () => {
    const file = path.join(tmp, 'hangar.db');
    seedDbAt(file, 44, () => undefined);
    const db = openDb(file, { backupDir: path.join(tmp, 'backups') });
    expect(dbVersionOf(file)).toBeGreaterThanOrEqual(45);
    expect(db.prepare('select count(*) c from schedules').get()).toEqual({ c: 0 });
    expect(db.prepare('select count(*) c from schedule_runs').get()).toEqual({ c: 0 });
    db.close();
  });
});

describe('版 85：届かなかった予定の確認済み', () => {
  it('すでに止まっている 1 回だけの予定は確認済みになり、ほかは未確認のまま', () => {
    const file = path.join(tmp, 'hangar.db');
    seedDbAt(file, 84, (db) => {
      const ins = db.prepare("insert into schedules (id, device_id, prompt, spec, target, enabled, anchor_at, created_at, updated_at) values (?, 'd', 'p', ?, '{}', ?, 1, 1, 7)");
      ins.run('old', '{"kind":"once","at":1}', 0);
      ins.run('next', '{"kind":"once","at":1}', 1);
      ins.run('every', '{"kind":"every","minutes":30}', 0);
    });
    const db = openDb(file, { backupDir: path.join(tmp, 'backups') });
    expect(db.prepare('select id, confirmed_at from schedules order by id').all()).toEqual([{ id: 'every', confirmed_at: null }, { id: 'next', confirmed_at: null }, { id: 'old', confirmed_at: 7 }]);
    db.close();
  });
});
