import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dbVersionOf, seedDbAt } from '../../test/oldDb.ts';
import { openDb } from './open.ts';

/** 版 80 は、使用制限の行に自動の続きの印（auto_sent_at、auto_failed_at）を足す。既存の行は印の無いまま残る。 */
const BEFORE = 79;
const AFTER = 80;

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-limit-auto-resume-migration-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('版 80：自動の続きの印', () => {
  it('版 79 の DB を開くと版 80 へ上がり、既存の使用制限の行は印が空のまま残る', () => {
    const file = path.join(tmp, 'hangar.db');
    seedDbAt(file, BEFORE, (db) => {
      db.prepare("insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device) values ('s1', 'claude-code', 'u1', '/w', 'd', 1, 'd')").run();
      db.prepare("insert into session_limits (session_id, kind, resets_at, auto, hit_at) values ('s1', 'five_hour', 10, 0, 5)").run();
    });
    expect(dbVersionOf(file)).toBe(BEFORE);
    const db = openDb(file, { backupDir: path.join(tmp, 'backups') });
    expect(dbVersionOf(file)).toBeGreaterThanOrEqual(AFTER);
    expect(db.prepare('select session_id, resets_at, auto_sent_at, auto_failed_at from session_limits').all()).toEqual([{ session_id: 's1', resets_at: 10, auto_sent_at: null, auto_failed_at: null }]);
    db.close();
  });
});
