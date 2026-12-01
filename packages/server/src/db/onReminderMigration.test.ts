import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dbVersionOf, seedDbAt } from '../../test/oldDb.ts';
import { openDb } from './open.ts';

/**
 * 版 82 は、session_states に on_reminder と candidate_on_reminder を足す。
 * 既存の Paused と Paused の提案は notify にし、日付だけで時刻の無いものには 09:00 を補う。日付の無い Paused はそのまま残す。
 */
const BEFORE = 81;
const AFTER = 82;

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-on-reminder-migration-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('版 82：リマインダーの動き', () => {
  it('既存の Paused は notify、時刻の無い日付付きのものには 09:00 を補う。日付なしと Done は触らない', () => {
    const file = path.join(tmp, 'hangar.db');
    seedDbAt(file, BEFORE, (db) => {
      for (const id of ['dated', 'timed', 'undated', 'done', 'cand', 'cand_none', 'cand_done']) {
        db.prepare("insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device) values (?, 'claude-code', ?, '/w', 'd', 1, 'd')").run(id, `u-${id}`);
      }
      const ins = db.prepare('insert into session_states (session_id, status, return_on, return_time, candidate_status, candidate_return_on, candidate_return_time, candidate_source, candidate_at, updated_at, origin_device) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)');
      ins.run('dated', 'paused', '2026-12-05', null, null, null, null, null, null, 'd');
      ins.run('timed', 'paused', '2026-12-05', '13:30', null, null, null, null, null, 'd');
      ins.run('undated', 'paused', null, null, null, null, null, null, null, 'd');
      ins.run('done', 'done', null, null, null, null, null, null, null, 'd');
      ins.run('cand', null, null, null, 'paused', '2026-12-06', null, 'in_session', 100, 'd');
      ins.run('cand_none', null, null, null, 'paused', null, null, 'in_session', 100, 'd');
      ins.run('cand_done', null, null, null, 'done', null, null, 'in_session', 100, 'd');
    });
    expect(dbVersionOf(file)).toBe(BEFORE);
    const db = openDb(file, { backupDir: path.join(tmp, 'backups') });
    expect(dbVersionOf(file)).toBeGreaterThanOrEqual(AFTER);
    const rows = db.prepare('select session_id id, on_reminder, return_time, candidate_on_reminder, candidate_return_time from session_states order by session_id').all();
    expect(rows).toEqual([
      { id: 'cand', on_reminder: null, return_time: null, candidate_on_reminder: 'notify', candidate_return_time: '09:00' },
      { id: 'cand_done', on_reminder: null, return_time: null, candidate_on_reminder: null, candidate_return_time: null },
      { id: 'cand_none', on_reminder: null, return_time: null, candidate_on_reminder: 'notify', candidate_return_time: null },
      { id: 'dated', on_reminder: 'notify', return_time: '09:00', candidate_on_reminder: null, candidate_return_time: null },
      { id: 'done', on_reminder: null, return_time: null, candidate_on_reminder: null, candidate_return_time: null },
      { id: 'timed', on_reminder: 'notify', return_time: '13:30', candidate_on_reminder: null, candidate_return_time: null },
      { id: 'undated', on_reminder: 'notify', return_time: null, candidate_on_reminder: null, candidate_return_time: null },
    ]);
    db.close();
  });
});
