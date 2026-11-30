import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveEpochKeys, openPeerLaunch, randomEpochKey, type DeviceStatus, type LaunchPrepAsk, type PeerKeyring, type PeerLaunchApi } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { getLaunchApproval, requestLaunchApproval } from '../sessions/launchApprovals.ts';
import { FakeCloudClient } from '../../test/fake-cloud.ts';
import { forwardPrepAnswer, peerKnowsPrep, sendPrep, type PrepSendDeps } from './launchPrep.ts';

const ME = 'pc-a';
const PEER = 'pc-b';
const NOW = 10_000_000;
const ASK: LaunchPrepAsk = { kind: 'unload-manual', model: 'qwen', want: 65536, blocking: [] };

const status = (over: Partial<DeviceStatus> = {}): DeviceStatus => ({ accounts: [], agents: ['opencode'], lan_ips: [], ssh_host_key: null, hangar_version: '9.9.9', ...over });

let db: Db;
let a: FakeCloudClient;
let ring: PeerKeyring;
let api: PeerLaunchApi;
let deps: PrepSendDeps;
let n: number;

const putPeer = (s: DeviceStatus | null = status()) => {
  upsertShared(db, 'devices', { id: PEER, name: 'Mac', platform: 'darwin', last_seen_at: NOW - 60_000, status: s === null ? null : JSON.stringify(s) }, PEER);
};
/** 置かれた頼みを、宛先の PC として開く。 */
const placed = async (id: string) => {
  const b = a.asDevice(PEER);
  const l = ((await b.pullChanges(0, 10)).peerLaunches ?? []).find((x) => x.id === id);
  return l ? openPeerLaunch(ring, { requestId: id, from: ME, to: PEER }, l.sealed) : null;
};

beforeEach(async () => {
  db = openDb(':memory:');
  a = new FakeCloudClient({ deviceId: ME, now: () => NOW });
  await a.asDevice(PEER).wire.pullChanges(0, 10);
  const keys = await deriveEpochKeys(1, randomEpochKey());
  ring = { current: () => keys, at: (k) => (k === 1 ? keys : null) };
  api = a.peerLaunch;
  n = 0;
  deps = { db, deviceId: ME, link: () => ({ api, ring: async () => ring }), version: '1.0.0', now: () => NOW, newId: () => `q${++n}` };
  upsertShared(db, 'devices', { id: ME, name: 'Win', platform: 'win32', last_seen_at: NOW }, ME);
  putPeer();
});
afterEach(() => { db.close(); });

describe('準備の問いと答えを別の PC へ置く（#882）', () => {
  it('問い（prep-ask）を封じて置く。起動の欄は形の検査を通る値にする', async () => {
    expect(await sendPrep(deps, PEER, { op: 'prep-ask', prepFor: 'o1', agent: 'opencode', model: 'lmstudio/qwen', name: '調べ物', prepAsk: ASK })).toBe(true);
    expect(await placed('q1')).toEqual({
      v: 1, createdAt: NOW, parentSessionId: '', projectId: null, scratch: true, agent: 'opencode', account: '', permissionMode: '', model: 'lmstudio/qwen', prompt: '',
      op: 'prep-ask', prepFor: 'o1', name: '調べ物', prepAsk: ASK,
    });
  });

  it('問い（prep-ask）は相手の版にかかわらず置く。様子の欄が無い、口が無いときは置かずに false', async () => {
    putPeer(status({ hangar_version: '0.1.0' }));
    expect(await sendPrep(deps, PEER, { op: 'prep-ask', prepFor: 'o1', agent: 'opencode', model: '', prepAsk: ASK })).toBe(true);
    putPeer(null);
    expect(await sendPrep(deps, PEER, { op: 'prep-ask', prepFor: 'o1', agent: 'opencode', model: '', prepAsk: ASK })).toBe(false);
    putPeer();
    expect(await sendPrep({ ...deps, link: () => null }, PEER, { op: 'prep-ask', prepFor: 'o1', agent: 'opencode', model: '', prepAsk: ASK })).toBe(false);
    expect(await sendPrep(deps, 'pc-unknown', { op: 'prep-ask', prepFor: 'o1', agent: 'opencode', model: '', prepAsk: ASK })).toBe(false);
  });

  it('peerKnowsPrep：相手の版がこの版以上のときだけ、確実にこの機能を持つとみなす', () => {
    expect(peerKnowsPrep(deps, PEER)).toBe(true);
    putPeer(status({ hangar_version: '0.1.0' }));
    expect(peerKnowsPrep(deps, PEER)).toBe(false);
    putPeer(null);
    expect(peerKnowsPrep(deps, PEER)).toBe(false);
  });

  it('写しへの答えは起動中にして、起動先へ prep-answer を置く。中止も同じ', async () => {
    const mirror = (prepFor: string) => {
      const r = requestLaunchApproval(db, { fromSessionId: 'caller', launchedBy: 'session', args: { agent: 'opencode', model: 'lmstudio/qwen', peerRequestId: prepFor }, ask: ASK, now: NOW, deviceId: PEER, peerRequestId: prepFor });
      if (r.outcome !== 'pending') throw new Error('not pending');
      return getLaunchApproval(db, r.id)!;
    };
    const row = mirror('o1');
    expect(await forwardPrepAnswer(deps, row, { choice: { unload: ['i1'] } })).toBe('launched');
    expect(getLaunchApproval(db, row.id)).toMatchObject({ state: 'launching' });
    expect(await placed('q1')).toMatchObject({ op: 'prep-answer', prepFor: 'o1', prepChoice: { unload: ['i1'] } });
    // 2 回目の答えは受けない。
    expect(await forwardPrepAnswer(deps, getLaunchApproval(db, row.id)!, { cancel: true })).toBe('missing');
    const other = mirror('o2');
    expect(await forwardPrepAnswer(deps, other, { cancel: true })).toBe('cancelled');
    expect(await placed('q2')).toMatchObject({ op: 'prep-answer', prepFor: 'o2', prepCancel: true });
  });

  it('置けなければ答え待ちに戻して failed', async () => {
    const r = requestLaunchApproval(db, { fromSessionId: 'caller', launchedBy: 'session', args: { agent: 'opencode', peerRequestId: 'o1' }, ask: ASK, now: NOW, deviceId: PEER, peerRequestId: 'o1' });
    if (r.outcome !== 'pending') throw new Error('not pending');
    putPeer(status({ hangar_version: '0.1.0' }));
    expect(await forwardPrepAnswer(deps, getLaunchApproval(db, r.id)!, { choice: {} })).toBe('failed');
    expect(getLaunchApproval(db, r.id)).toMatchObject({ state: 'pending', ask: ASK });
  });
});
