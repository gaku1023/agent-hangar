import type { ConfigInboxOp } from '@agent-hangar/shared';
import { CLAUDE_TARGET_NAME, parseTargetItemId, targetNameOfId } from './targets/index.ts';

/**
 * 3 方向の判定（設定の同期の設計書の 3 章）。
 * 項目ごとに、ローカル（自分）、他の PC の束、前回の共通（config_base）の 3 つの指紋を比べ、何をするかを決める。
 * 純粋な関数で、ファイルも DB も触らない。
 *
 * | ローカル | 他の PC | 前回の共通 | 結果 |
 * |---|---|---|---|
 * | あり | なし | なし | ローカルだけ。送るだけで何も受けない |
 * | なし | あり | なし | create |
 * | 同じ | 同じ | - | 何もしない。共通の中身として覚える |
 * | 前回と同じ | 違う | あり | overwrite（他の PC だけが変えた） |
 * | 前回と違う | 前回と同じ | あり | 何もしない（ローカル側が新しい。送るだけ） |
 * | 前回と違う | 前回と違う | - | conflict |
 * | 前回と同じ | なし | あり | delete（他の PC が消した） |
 * | 前回と違う | なし | あり | conflict（他の PC は消し、ローカル側は変えた） |
 * | なし | 前回と同じ | あり | 何もしない（ローカルで消した。消した側が送る） |
 * | なし | 前回と違う | あり | conflict（ローカル側は消し、他の PC は変えた） |
 *
 * 他の PC が複数いるとき、項目ごとに見るのは「その項目を持つ束のうち、いちばん新しいもの」1 つだけである。
 * 束ごとに別々に判定すると、2 台が違う版を持つときに、ローカル側がその 2 つのあいだを行き来し続ける。
 * 項目が消えたと見なすのは、どの PC の束にもその項目が無いときだけである。
 * 1 台の束から消えても、別の PC がまだ持っているあいだは消さない（本当に消えたのか、その PC が持っていなかっただけなのかが、束からは分からない）。
 * 消した PC が 3 台のうち 1 台だけのとき、その消去は他の PC に伝わらない（安全な側に倒した割り切り）。
 *
 * 対象（Claude、Codex など）ごとに、その対象を扱う他の PC の束だけで holder と「どの束にも無い」を決める。
 * 古い版の束は、新しい対象を知らず、自分の束に新しい項目を入れない。それを「消した」と読まないための決まりである。
 * - その対象を扱う他の PC が 1 台もいない id は、何もしない（delete も forget もしない。基準の行は残す）。
 * - ローカルでその対象が切（localTargets に無い）の id は、何もしない（create もしない）。
 * 競合でローカル側を採った PC は、基準を他の PC の指紋に付け替える（apply.ts の updateBase）。
 * その PC は束の項目に、付け替えた基準の指紋（base）と決めた時刻（baseAt）を添えて上げ直す。
 * 受け手は、他の PC の base がローカルの指紋と同じなら、他の PC はローカルの値を見たうえで自分の値を採ったと読み、overwrite にする。
 * 両方がローカル側を採り合った（自分の基準も他の PC の指紋になっている）ときは、後に決めた側の値にそろえる。
 * 時刻が同じなら端末 ID の大きい側にそろえ、両方が同時に動いて値が入れ替わり続けることを防ぐ。
 * base を知らない古い版の束は、これまでどおりに判定する。
 *
 * 種類（configKinds）でも同じに扱う。対象は有効でも、その中の種類だけ切のことがあるためである。
 * - ローカルでその種類が切（localOffKinds にある）の id は、何もしない。
 * - 送り手でその種類が切（束の offKinds にある）なら、その束はその id を扱う他の PC に数えない。
 */

export type RemoteSnapshot = {
  deviceId: string;
  /** 束を上げた時刻（config_snapshots.updated_at）。新しい方を採る。 */
  at: number;
  /** base と baseAt は、送り手が競合でローカル側を採ったときの基準の指紋と、その時刻。 */
  items: ReadonlyMap<string, { sha256: string; base?: string; baseAt?: number }>;
  /** その束で集めた対象の名前。省くと古い版の束と同じに、Claude だけを扱う他の PC と読む。 */
  targets?: ReadonlySet<string>;
  /** その束で切だった種類。省くと切の種類は無い。 */
  offKinds?: ReadonlySet<string>;
};

export type Action = {
  id: string;
  op: ConfigInboxOp;
  /** 採る側（または消した側）の PC。 */
  fromDeviceId: string;
  /** 他の PC の指紋。他の PC が消した項目は null。 */
  remoteSha256: string | null;
  /** ローカルの指紋。ローカルに無ければ null。 */
  localSha256: string | null;
};

export type Judgement = {
  actions: Action[];
  /** ローカルと他の PC が同じだった項目。共通の中身として config_base に書く。 */
  agreed: Map<string, string>;
  /** どこにも無くなった項目。config_base の行を消す。 */
  forget: string[];
};

/** 新しい束を前にする。同じ新しさなら端末 ID の大きい方を前にする。 */
const newerFirst = (a: RemoteSnapshot, b: RemoteSnapshot): number => b.at - a.at || (a.deviceId < b.deviceId ? 1 : a.deviceId > b.deviceId ? -1 : 0);

const OLD_BUNDLE_TARGETS: ReadonlySet<string> = new Set([CLAUDE_TARGET_NAME]);

export function judge(i: {
  local: ReadonlyMap<string, string>; base: ReadonlyMap<string, string>; remotes: readonly RemoteSnapshot[];
  /** ローカルで集める対象。省くと、全部の対象が入りとして扱う。 */
  localTargets?: ReadonlySet<string>;
  /** ローカルで切の種類。省くと、切の種類は無い。 */
  localOffKinds?: ReadonlySet<string>;
  /** ローカルの基準を書いた時刻（config_base.synced_at）。ローカル側を採り合ったときに、後に決めた側を選ぶのに使う。 */
  baseAt?: ReadonlyMap<string, number>;
  /** ローカルの端末 ID。ローカル側を採り合った時刻が同じときの決め手に使う。 */
  localDeviceId?: string;
}): Judgement {
  const out: Judgement = { actions: [], agreed: new Map(), forget: [] };
  if (i.remotes.length === 0) return out;
  const remotes = [...i.remotes].sort(newerFirst);
  const ids = new Set<string>([...i.local.keys(), ...i.base.keys()]);
  for (const r of remotes) for (const id of r.items.keys()) ids.add(id);

  for (const id of [...ids].sort()) {
    const l = i.local.get(id) ?? null;
    const b = i.base.get(id) ?? null;
    const target = targetNameOfId(id);
    if (i.localTargets && !i.localTargets.has(target)) continue; // ローカルで切の対象
    const kind = parseTargetItemId(id)?.kind ?? null;
    if (kind && i.localOffKinds?.has(kind)) continue; // ローカルで切の種類
    const handlers = remotes.filter((r) => (r.targets ?? OLD_BUNDLE_TARGETS).has(target) && !(kind && r.offKinds?.has(kind)));
    if (handlers.length === 0) continue; // その対象を扱う他の PC がいない。消去と見なさない
    const holder = handlers.find((r) => r.items.has(id));
    const held = holder ? holder.items.get(id)! : null;
    const rsha = held ? held.sha256 : null;

    if (!holder) {
      if (l === null) { if (b !== null) out.forget.push(id); continue; }
      if (b === null) continue; // ローカルだけ
      out.actions.push({ id, op: l === b ? 'delete' : 'conflict', fromDeviceId: handlers[0]!.deviceId, remoteSha256: null, localSha256: l });
      continue;
    }
    const from = holder.deviceId;
    if (l === rsha) { out.agreed.set(id, l!); continue; }
    if (l === null) {
      if (b === null) out.actions.push({ id, op: 'create', fromDeviceId: from, remoteSha256: rsha, localSha256: null });
      else if (b !== rsha) out.actions.push({ id, op: 'conflict', fromDeviceId: from, remoteSha256: rsha, localSha256: null });
      continue; // b === rsha は、ローカルで消したもの
    }
    if (b === l || (held!.base === l && !localWinsMutual(b === rsha, i.baseAt?.get(id) ?? 0, held!.baseAt ?? 0, i.localDeviceId ?? '', from))) {
      out.actions.push({ id, op: 'overwrite', fromDeviceId: from, remoteSha256: rsha, localSha256: l });
    } else if (b !== rsha) out.actions.push({ id, op: 'conflict', fromDeviceId: from, remoteSha256: rsha, localSha256: l });
    // b === rsha で l が違うときは、ローカル側が新しい。
  }
  return out;
}

/**
 * 他の PC がローカルの値を超えて採った値を持つとき、ローカルの値を保つか。
 * ローカル側も他の PC の値を超えて採っていた（mutual）ときだけ、後に決めた側、同時なら端末 ID の大きい側を残す。
 */
function localWinsMutual(mutual: boolean, localAt: number, remoteAt: number, localId: string, remoteId: string): boolean {
  if (!mutual) return false;
  if (localAt !== remoteAt) return localAt > remoteAt;
  return localId > remoteId;
}
