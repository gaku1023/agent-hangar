import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dbVersionOf, seedDbAt } from '../../test/oldDb.ts';
import { openDb } from './open.ts';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-launch-approvals-migration-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('版 80：起動の承認待ちの表', () => {
  it('版 79 の DB を開くと、空の launch_approvals ができる', () => {
    const file = path.join(tmp, 'hangar.db');
    seedDbAt(file, 79, () => undefined);
    const db = openDb(file, { backupDir: path.join(tmp, 'backups') });
    expect(dbVersionOf(file)).toBeGreaterThanOrEqual(80);
    expect(db.prepare('select count(*) c from launch_approvals').get()).toEqual({ c: 0 });
    db.prepare("insert into launch_approvals (id, from_session_id, launched_by, args, args_key, agent, model, ask, state, requested_at, device_id, peer_request_id) values ('a1', null, null, '{}', 'k', 'opencode', null, '{}', 'pending', 1, null, null)").run();
    db.close();
  });
});
