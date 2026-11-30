import os from 'node:os';
import type { Hono } from 'hono';
import { listPageOf, type BootstrapDto } from '@agent-hangar/shared';
import { listArtifacts } from '../../artifacts/queries.ts';
import { listProjects, listSessions } from '../../db/queries.ts';
import { listTodos } from '../../projects/todos.ts';
import { interruptedGroup } from '../../runs/interrupted.ts';
import { listDeleteApprovals } from '../../sessions/deleteApprovals.ts';
import { listLaunchApprovals } from '../../sessions/launchApprovals.ts';
import { sessionCounts } from '../../sessions/counts.ts';
import { aliveIdsOf, FIRST_PAGE_SIZE } from '../../sessions/listPage.ts';
import { accountNamerOf, listSchedules } from '../../schedule/store.ts';
import { buildAccountsDto } from '../accounts.ts';
import type { AppDeps } from '../deps.ts';
import { syncStatusOf } from './common.ts';
import { toSettingsDto } from './settings.ts';

/** 起動時の取得が使う依存。画面の最初の状態を 1 回で返すので、ほかの経路より広い。 */
export type BootstrapRouteDeps = Pick<AppDeps, 'db' | 'deviceId' | 'deviceName' | 'version' | 'live' | 'settings' | 'runs' | 'summary' | 'indexer' | 'retention' | 'cloudUsage' | 'accounts' | 'devices' | 'sync' | 'syncSkipped' | 'syncSweep' | 'syncOncePass' | 'syncDiskShort' | 'configBundle' | 'peerQueued' | 'peerAsks' | 'remoteShell' | 'limitResumes'>;

/** 起動時の取得。画面が最初に読む状態を、1 回の応答にまとめて返す。 */
export function bootstrapRoutes(api: Hono, deps: BootstrapRouteDeps): void {
  const { db, deviceId } = deps;
  const syncStatus = syncStatusOf(deps);
  const accountsDeps = deps.accounts;

  api.get('/bootstrap', (c) => {
    const live = deps.live();
    const alive = deps.runs.listAlive();
    const sessions = listSessions(db, live, { deviceId });
    const retention = deps.retention.current();
    const body: BootstrapDto = {
      sync: syncStatus(),
      devices: deps.devices(),
      device: { id: deviceId, name: deps.deviceName },
      settings: toSettingsDto(deps.settings()),
      projects: listProjects(db, deviceId, live),
      // 会話はまだ全件を送る（RB-12 の段 1）。件数の集計と一覧の 1 ページ目は、画面が全件を持たなくても出せるように先に載せておく。
      sessions,
      sessionCounts: sessionCounts(db, { retentionDays: retention?.days ?? null, now: Date.now() }),
      firstPage: listPageOf(sessions, {}, aliveIdsOf(sessions, alive.runs), 0, FIRST_PAGE_SIZE),
      live,
      runs: alive.runs,
      tabs: alive.tabs,
      todos: listTodos(db),
      artifacts: listArtifacts(db),
      summaryPending: deps.summary.pending(),
      deleteApprovals: listDeleteApprovals(db),
      launchApprovals: listLaunchApprovals(db),
      schedules: listSchedules(db, deviceId, undefined, accountNamerOf(accountsDeps)),
      index: deps.indexer.progress(),
      version: deps.version,
      retention,
      cloudUsage: deps.cloudUsage.current(),
      accounts: buildAccountsDto(accountsDeps, { checkLinks: true }),
      // 画面はディレクトリをホームの下なら ~ に縮めて出す。/Users/<誰か> の形から推測しないよう、本当のホームを渡す。
      home: os.homedir(),
      // ホームのバナーの「前回実行中」の群。
      interrupted: interruptedGroup(db),
      // 作り直した設定の同期は、クラウドに参加している端末だけが持つ。持たない端末には項目ごと送らない。
      ...(deps.configBundle ? { configSync: deps.configBundle.dto() } : {}),
      // ほかの PC から来た文の保留。画面を開き直しても、渡すまではバナーと印を出し続けるために運ぶ。
      ...(deps.peerQueued ? { peerQueued: deps.peerQueued() } : {}),
      // この PC の会話の、いま出ている確認。画面を開き直しても、答えるまでは確認を出し続けるために運ぶ。
      ...(deps.peerAsks ? { peerAsks: deps.peerAsks() } : {}),
      // 開いている SSH のシェルタブと上書きの Host 名。どちらもこの PC だけの表で、同期しない。
      // 自動で続きを送った会話の束。画面を開き直しても、閉じるまでは右下の知らせを出し続けるために運ぶ。
      ...(deps.limitResumes ? { limitResumes: deps.limitResumes.batches() } : {}),
      ...(deps.remoteShell ? { remoteTabs: deps.remoteShell.tabs(), remoteHosts: deps.remoteShell.hosts() } : {}),
    };
    return c.json(body);
  });
}
