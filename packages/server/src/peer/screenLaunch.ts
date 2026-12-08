import { randomUUID } from 'node:crypto';
import { isAgentKind, MOBILE_IMAGE_MAX_BYTES, PEER_LAUNCH_IMAGES_MAX, sealPeerChatBlob, sealPeerLaunch, type MobileImageRef, type PeerDeviceDto, type PeerKeyring, type PeerLaunchBody, type PeerLaunchOutcomeDto, type PeerLaunchRefusal, type PeerLaunchRequest, type PeerRoute } from '@agent-hangar/shared';
import { readPeerStatuses } from '../config/deviceStatus.ts';
import type { Db } from '../db/open.ts';
import { defaultLanguage, type GetLanguage } from '../i18n/language.ts';
import { msg, render } from '../i18n/message.ts';
import { choosePeerRoute, peerRefusalMessage, resolvePeer, type PeerCallDeps, type PeerCallRefusal } from './caller.ts';
import { recordPeerRequest, SCREEN_CALLER } from './outbox.ts';
import { screenRefusalText } from './text.ts';
import { versionAtLeast } from './version.ts';
import type { PeerDeviceStatus } from '@agent-hangar/shared';

/**
 * 画面からの起動（案 1C）。新規ダイアログで選んだ PC に、人が直接起動を頼む（D8：人が画面から起動するときは承認しない）。
 * MCP の create_session（mcp/peerTools.ts）と同じ封じ方と置き方で、違いは次のとおり。
 * - 呼び出し元の会話が無い。親の会話は空（SCREEN_CALLER）で記録し、接続先は結び付きも結果の返却も作らない。
 * - ほかのプロジェクトやクイックセッションも、そのまま置く。
 * - 置く前に、接続先の様子（同期で到着したもの）で断れるものは断る。選ぶ前に画面が見せているので、ここは食い違いと直接の呼び出しへの備えである。
 * 起きたかどうかの答えは、後から PeerOutbox が画面の通知カードで知らせる。
 */

type RouteDeps = Pick<PeerCallDeps, 'link' | 'workerOk' | 'version'>;

/** 頼めるか。経路と、接続先がこの機能（親の会話が空の頼み）を読む版かで決める。 */
function stateOf(p: PeerDeviceStatus, deps: RouteDeps, now: number): PeerDeviceDto['state'] {
  if (!deps.workerOk()) return 'worker-outdated';
  if (p.outdated || (deps.version !== undefined && !versionAtLeast(p.status?.hangar_version, deps.version))) return 'outdated';
  const route = choosePeerRoute(p, deps, now);
  if (!('refuse' in route)) return p.status?.accepts_launch === false ? 'refusing' : 'ready';
  return route.refuse === 'device-outdated' ? 'outdated' : route.refuse === 'worker-outdated' ? 'worker-outdated' : 'offline';
}

/** 接続先に、解決済みのディレクトリがあるプロジェクトと、そのディレクトリ（他の PC のパス）。 */
function rootsOn(db: Db, deviceId: string): { id: string; path: string }[] {
  return db.prepare('select r.project_id id, min(r.path) path from project_roots r join projects p on p.id = r.project_id where r.device_id = ? and r.deleted_at is null and r.resolved = 1 and p.deleted_at is null and p.is_scratch = 0 group by r.project_id order by r.project_id').all(deviceId) as { id: string; path: string }[];
}

/** 接続先に、解決済みのディレクトリがあるプロジェクトの id。 */
function projectsOn(db: Db, deviceId: string): string[] {
  return rootsOn(db, deviceId).map((r) => r.id);
}

/** 新規ダイアログの PC の選択（GET /api/peers）。自分は含めない。 */
export function listPeersForScreen(db: Db, selfId: string, deps: RouteDeps, now: number): PeerDeviceDto[] {
  return readPeerStatuses(db, selfId).map((p) => ({
    id: p.device_id, name: p.name, platform: p.platform, state: stateOf(p, deps, now),
    accounts: (p.status?.accounts ?? []).map((a) => ({ name: a.name, agent: a.agent, loggedIn: a.logged_in })),
    agents: p.status?.agents ?? [],
    ...(() => {
      // ディレクトリのパスは他の PC のもの。作成画面は、この PC に無いプロジェクトも接続先のディレクトリで出す。
      const roots = rootsOn(db, p.device_id);
      return { projects: roots.map((r) => r.id), paths: Object.fromEntries(roots.map((r) => [r.id, r.path])) };
    })(),
    // 接続先の opencode の一覧（#698）。作成画面は、別の PC を選んだときにこれからモードとモデルを出す。
    ...(p.status?.opencode ? { opencode: p.status.opencode } : {}),
  }));
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/** 本体の形を確かめる。合わなければ TypeError（呼び手は 400 にする）。 */
function check(b: PeerLaunchBody): void {
  if (!b || typeof b.device !== 'string' || !b.device.trim()) throw new TypeError('device is required');
  if (!isAgentKind(b.agent)) throw new TypeError('agent is not known');
  if (typeof b.scratch !== 'boolean') throw new TypeError('scratch is required');
  if (b.scratch ? b.projectId !== null : typeof b.projectId !== 'string' || !b.projectId) throw new TypeError('projectId and scratch do not agree');
}

export type ScreenLaunchDeps = { db: Db; deviceId: string; peer: PeerCallDeps; language?: GetLanguage };

/**
 * 添付の画像を読み、封をして /peer/blobs/<頼みの ID>/<n> に置く。画像が無ければ何もしない。
 * 接続先が画像を受け取れない版（様子に launch_images が無い）なら、黙って落とさずに断る（古い版は画像を読み捨てるため）。
 * 読めない添付（保存先の外、画像でない、大きすぎる）と、枚数の超過も断る。
 */
async function placeImages(deps: ScreenLaunchDeps, body: PeerLaunchBody, peer: PeerDeviceStatus, route: PeerRoute, ring: PeerKeyring): Promise<{ images: MobileImageRef[] } | { refused: PeerLaunchOutcomeDto }> {
  const refs = Array.isArray(body.images) ? body.images : [];
  if (refs.length === 0) return { images: [] };
  const lang = deps.language ?? defaultLanguage;
  const refused = (reason: PeerCallRefusal | PeerLaunchRefusal, message: string) => ({ refused: { status: 'refused' as const, reason, message } });
  if (peer.status?.launch_images !== true) return refused('device-outdated', render(lang(), peerRefusalMessage('device-outdated', peer.name, deps.peer)));
  const put = deps.peer.images?.putBlob() ?? null;
  if (!deps.peer.images || !put) return refused('worker-outdated', render(lang(), peerRefusalMessage('worker-outdated', peer.name, deps.peer)));
  const unsupported = () => refused('image-missing', render(lang(), msg('mcp.peer.screenImagesUnsupported', { device: peer.name, max: PEER_LAUNCH_IMAGES_MAX })));
  if (refs.length > PEER_LAUNCH_IMAGES_MAX) return unsupported();
  const read: { bytes: Uint8Array; mime: MobileImageRef['mime'] }[] = [];
  for (const ref of refs) {
    const img = typeof ref === 'string' ? deps.peer.images.readImage(ref) : null;
    if (!img || img.bytes.byteLength === 0 || img.bytes.byteLength > MOBILE_IMAGE_MAX_BYTES) return unsupported();
    read.push(img);
  }
  const images: MobileImageRef[] = [];
  for (const [n, img] of read.entries()) {
    try {
      await put(route.requestId, n, route.to, await sealPeerChatBlob(ring, route, n, img.bytes));
    } catch (e) {
      return refused('launch-failed', screenRefusalText(lang(), { device: peer.name, reason: 'launch-failed', detail: e instanceof Error ? e.message : String(e) }));
    }
    images.push({ n, mime: img.mime, bytes: img.bytes.byteLength });
  }
  return { images };
}

export async function launchFromScreen(deps: ScreenLaunchDeps, body: PeerLaunchBody): Promise<PeerLaunchOutcomeDto> {
  check(body);
  const lang = deps.language ?? defaultLanguage;
  const now = deps.peer.now?.() ?? Date.now();
  const peer = resolvePeer(deps.db, deps.deviceId, body.device);
  const names = readPeerStatuses(deps.db, deps.deviceId).map((p) => p.name);
  const refuse = (reason: PeerCallRefusal | PeerLaunchRefusal, device: string, message: string): PeerLaunchOutcomeDto => ({ status: 'refused', reason, message });
  const launchRefusal = (reason: PeerLaunchRefusal, p: PeerDeviceStatus, detail?: string) => refuse(reason, p.name, screenRefusalText(lang(), { device: p.name, reason, ...(detail ? { detail } : {}) }));
  if (!peer) return refuse('device-unknown', body.device, render(lang(), msg('mcp.device.unknown', { device: body.device.slice(0, 40), names })));
  const state = stateOf(peer, deps.peer, now);
  if (state === 'refusing') return launchRefusal('refused-by-setting', peer);
  if (state !== 'ready') {
    const reason: PeerCallRefusal = state === 'outdated' ? 'device-outdated' : state === 'worker-outdated' ? 'worker-outdated' : 'device-offline';
    return refuse(reason, peer.name, render(lang(), peerRefusalMessage(reason, peer.name, deps.peer)));
  }
  const st = peer.status!;
  if (!st.agents.includes(body.agent)) return launchRefusal('agent-missing', peer);
  if (!body.scratch && !projectsOn(deps.db, peer.device_id).includes(body.projectId!)) return launchRefusal('project-missing', peer);
  const account = body.agent === 'opencode' ? '' : str(body.account) ?? '';
  if (account) {
    const a = st.accounts.find((x) => x.agent === body.agent && x.name === account);
    if (!a) return launchRefusal('account-missing', peer, account);
    if (a.logged_in === false) return launchRefusal('account-logged-out', peer, account);
  }
  const route = choosePeerRoute(peer, deps.peer, now);
  if ('refuse' in route) return refuse(route.refuse, peer.name, render(lang(), peerRefusalMessage(route.refuse, peer.name, deps.peer)));
  const requestId = (deps.peer.newId ?? randomUUID)();
  // 頼みの封と画像の封は同じ世代の鍵で封じる（途中で世代が変わっても食い違わない）。
  const ring = await route.ring();
  const keys = ring.current();
  const fixed: PeerKeyring = { current: () => keys, at: (n) => ring.at(n) };
  const placed = await placeImages(deps, body, peer, { requestId, from: deps.deviceId, to: peer.device_id }, fixed);
  if ('refused' in placed) return placed.refused;
  const req: PeerLaunchRequest = {
    v: 1, createdAt: now, parentSessionId: SCREEN_CALLER, projectId: body.scratch ? null : body.projectId, scratch: body.scratch, agent: body.agent,
    account, permissionMode: body.agent === 'opencode' ? '' : str(body.permissionMode) ?? '', model: str(body.model) ?? '', prompt: str(body.prompt) ?? '',
    ...(str(body.effort) && body.agent !== 'opencode' ? { effort: str(body.effort)! } : {}), ...(str(body.mode) ? { mode: str(body.mode)! } : {}),
    ...(body.autoApprove === true ? { autoApprove: true } : {}), ...(str(body.name) ? { name: str(body.name)! } : {}),
    ...(placed.images.length > 0 ? { images: placed.images } : {}),
  };
  const sealed = await sealPeerLaunch(fixed,{ requestId, from: deps.deviceId, to: peer.device_id }, req);
  await route.api.put({ id: requestId, to: peer.device_id, sealed, from: deps.deviceId });
  recordPeerRequest(deps.db, { requestId, to: peer.device_id, callerSessionId: SCREEN_CALLER, now });
  return { status: 'requested', requestId, device: peer.name };
}
