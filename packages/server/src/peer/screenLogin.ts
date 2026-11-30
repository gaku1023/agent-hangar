import { randomUUID } from 'node:crypto';
import { sealPeerLaunch, type MessageKey, type PeerLaunchRequest, type PeerLoginBody, type PeerLoginOutcomeDto } from '@agent-hangar/shared';
import { defaultLanguage } from '../i18n/language.ts';
import { msg, render } from '../i18n/message.ts';
import { choosePeerRoute, resolvePeer } from './caller.ts';
import { getPeerRequest, recordPeerRequest, SCREEN_CALLER, type PeerRequestOp } from './outbox.ts';
import type { ScreenWakeDeps } from './screenWake.ts';
import { versionAtLeast } from './version.ts';

/**
 * 答えを待つ長さ（頼みごと）。受け側は、頼みが作られてからの時間で開始 20 秒、コード 30 秒を超えた頼みを断る（peer/launchInbox.ts）。
 * コードは、相手が画面を確かめて打つ間の分だけ長く待つ。
 */
export const LOGIN_WAIT_MS = { start: 25_000, code: 50_000, cancel: 25_000 } as const;
const POLL_MS = 500;
const SYNC_EVERY_MS = 3_000;

const OP = { start: 'login', code: 'login-code', cancel: 'login-cancel' } as const satisfies Record<PeerLoginBody['op'], PeerRequestOp>;

type LoginKey = Extract<MessageKey, `mcp.peer.login.${string}`>;

/** 接続先の断りの理由から、画面に出す文の鍵。ここに無い理由は「操作に失敗しました」にする。 */
const REASON_KEY: Record<string, LoginKey> = {
  'refused-by-setting': 'mcp.peer.login.refusedBySetting',
  'account-missing': 'mcp.peer.login.accountMissing',
  'agent-missing': 'mcp.peer.login.agentMissing',
  'code-rejected': 'mcp.peer.login.codeRejected',
  'code-mismatch': 'mcp.peer.login.codeMismatch',
  'login-not-running': 'mcp.peer.login.notRunning',
  'expired': 'mcp.peer.login.expired',
};

/**
 * 設定の別の PC のアカウントのログイン（開始、コードの送信、中止）を、その PC に頼み、答えを待つ。
 * 置き方と待ち方は「今すぐ試す」（peer/screenWake.ts）と同じで、親の会話は空（SCREEN_CALLER）。
 * 送る前に決まる断り（PC が引けない、黙っている、版が古い、Worker が古い）は、送らずに返す。
 * 答えは、画面にそのまま出す文（message）つきで返す。断りは通知カードにせず（peer/outbox.ts）、呼び手が設定の行の下に出す。
 * 形が合わなければ TypeError（口は 400 にする）。ほかの失敗は投げる。
 */
export async function loginOnPeer(deps: ScreenWakeDeps, body: PeerLoginBody): Promise<PeerLoginOutcomeDto> {
  if (!body || typeof body.deviceId !== 'string' || !body.deviceId.trim()) throw new TypeError('deviceId is required');
  if (typeof body.account !== 'string' || !body.account.trim()) throw new TypeError('account is required');
  if (!Object.hasOwn(OP, body.op)) throw new TypeError('op is not known');
  if (body.op === 'code' && (typeof body.code !== 'string' || !body.code.trim())) throw new TypeError('code is required');
  if (body.url !== undefined && typeof body.url !== 'string') throw new TypeError('url is not a string');
  if (body.op === 'code' && (typeof body.url !== 'string' || !body.url)) throw new TypeError('url is required');
  const lang = deps.language ?? defaultLanguage;
  const clock = deps.peer.now ?? Date.now;
  const refuse = (reason: string, key: LoginKey, device: string): PeerLoginOutcomeDto => ({ ok: false, reason, message: render(lang(), msg(key, { device: device.slice(0, 80) })) });
  const peer = resolvePeer(deps.db, deps.deviceId, body.deviceId);
  if (!peer) return refuse('device-unknown', 'mcp.peer.login.deviceUnknown', body.deviceId);
  if (!deps.peer.workerOk()) return refuse('worker-outdated', 'mcp.peer.login.workerOutdated', peer.name);
  if (peer.outdated || (deps.peer.version !== undefined && !versionAtLeast(peer.status?.hangar_version, deps.peer.version))) return refuse('device-outdated', 'mcp.peer.login.deviceOutdated', peer.name);
  const route = choosePeerRoute(peer, deps.peer, clock());
  if ('refuse' in route) {
    return route.refuse === 'worker-outdated' ? refuse('worker-outdated', 'mcp.peer.login.workerOutdated', peer.name)
      : route.refuse === 'device-outdated' ? refuse('device-outdated', 'mcp.peer.login.deviceOutdated', peer.name)
      : refuse('device-offline', 'mcp.peer.login.deviceOffline', peer.name);
  }
  const requestId = (deps.peer.newId ?? randomUUID)();
  const start = clock();
  const req: PeerLaunchRequest = {
    v: 1, createdAt: start, parentSessionId: SCREEN_CALLER, projectId: null, scratch: true, agent: 'claude-code',
    account: body.account, permissionMode: '', model: '', prompt: body.op === 'code' ? body.code! : '', op: OP[body.op],
    ...(body.op === 'code' && body.url ? { loginUrl: body.url } : {}),
  };
  const sealed = await sealPeerLaunch(await route.ring(), { requestId, from: deps.deviceId, to: peer.device_id }, req);
  await route.api.put({ id: requestId, to: peer.device_id, sealed, from: deps.deviceId });
  recordPeerRequest(deps.db, { requestId, to: peer.device_id, callerSessionId: SCREEN_CALLER, now: start, op: OP[body.op] });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const wait = LOGIN_WAIT_MS[body.op];
  let lastSync = start;
  for (;;) {
    const row = getPeerRequest(deps.db, requestId);
    if (row?.state === 'done') return { ok: true };
    if (row?.state === 'refused' || row?.state === 'expired') {
      const reason = row.state === 'expired' ? 'expired' : (row.reason ?? 'launch-failed');
      return refuse(reason, REASON_KEY[reason] ?? 'mcp.peer.login.failed', peer.name);
    }
    if (clock() - start >= wait) return refuse('timeout', 'mcp.peer.login.noReply', peer.name);
    await sleep(POLL_MS);
    if (clock() - lastSync >= SYNC_EVERY_MS) {
      lastSync = clock();
      await deps.sync().catch(() => undefined);
    }
  }
}
