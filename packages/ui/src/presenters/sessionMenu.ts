import { turnPhaseOf, type PaneId, type SessionDto, type SessionStatus, type Translate, type UiAction } from '@agent-hangar/shared';
import { asideOf } from '../lib/aside.ts';
import { aliveRunOf, remoteAsideOf, remoteLiveOf, tabsOf, unreadBadgeOn, type Store } from '../store/store.ts';
import type { IconName } from '../views/primitives/Icon.tsx';
import { resumeHereOf } from './resumeHere.ts';
import { ACTIVE_LABEL, STATUS_LABEL } from './row.ts';
import { hiddenOwnerOf, isPinnedMark } from './sidebarHidden.ts';

/** 停止に要るもの。止めるときの確認（作業中、裏の作業、シェルタブ）はセッション画面の「停止」と同じに数える。 */
export type SessionMenuStop = { runId: string; working: boolean; aside: boolean; shellTabs: number };
/** ほかの PC で動いている会話の停止に要るもの。その PC に頼む（POST /api/peer-stop）。working は他の PC の動きで決める。 */
export type SessionMenuPeerStop = { peer: true; working: boolean; aside: boolean };

/**
 * セッションのメニュー（1A）の中身。ホームとプロジェクト画面の一覧、ホームのバナー、サイドバーで同じものを出す。
 * status は状態で、Active は null。
 * resumeHere はほかの PC の会話の「この PC で再開」で、disabled は押せない理由。ほかの PC の会話でなければ null。
 * stop は動いている会話の停止。hangar の run があればその中身、ほかの PC で動いていれば peer、hangar の外で動いていれば external、動いていなければ null。
 * moveBlocked は、移動を押せない理由。押せるなら null。
 * 削除は動いていない（stop が null の）ときだけ出す。動いている間は停止を出し、止めると削除に入れ替わる。
 */
export type SessionMenuProps = { id: string; name: string; status: SessionStatus | null; resumeHere: { setLocation: string | null } | null;
  /** いまの状態を選び直せるか（canSetAgain）。 */
  again?: boolean;
  /** 起動元（SessionDto.spawnedBy）が store にあるか。あれば「起動元から外す」を出す。 */
  spawned?: boolean;
  stop: SessionMenuStop | SessionMenuPeerStop | 'external' | null; moveBlocked: string | null;
  /** そのセッションが分割の木にあるときのペイン。あれば分割のまとまりの先頭に「表示中のペインへ移動」を出す。木に無ければ null か省く。 */
  pane?: PaneId | null;
  /** ピン留めしているか。真なら「ピン留めを外す」を出す。 */
  pinned?: boolean;
  /** サイドバーで非表示にしているか。真なら「サイドバーの非表示を解除する」を出す。 */
  /** 非表示の印を持つ会話の id（自分か、印を持つ最も近い祖先）。非表示でなければ null。子の行の解除は祖先の印を外す。 */
  hidden?: string | null;
  /** ミュートしているか（静かな会話）。真なら「ミュートを解除する」を出し、「未読に戻す」は出さない。ミュートする項目は出さない（スヌーズに替えた）。 */
  muted?: boolean;
  /** 完了までスヌーズしているか。真なら「スヌーズを解除する」を出し、「未読に戻す」は出さない。 */
  snoozed?: boolean;
  /** 「完了までスヌーズ」を出すか。ターンの段階が running か aside のときだけ真（休み、入力待ち、登録に居ない、終了では移り変わりが起きず戻らない）。スヌーズ中の解除は、これによらず出す。 */
  snoozable?: boolean;
  /** 「未読に戻す」を出さない。すでに未読か、未読の数を出さない設定のとき（戻しても何も見えない）。 */
  hideMarkUnread?: boolean };

/** 状態の色の点。プロジェクトの状態の点（.st-dot）と同じ 4 色を使う。 */
export type SessionMenuDot = 'active' | 'paused' | 'done' | 'archived';

/**
 * メニューの 1 項目。画面の部品（MenuItem）に依らない形で持ち、View が押したときに send を出す。
 * send が null の項目は、押しても何もしない（いまの状態を選び直したとき）。
 * checked を持つ項目は、選べる状態の 1 つで、いまの状態に ✓ を付ける。
 * separatorBefore は、この項目の前に区切りを置くこと。
 */
export type SessionMenuEntry = { key: string; label: string; send: UiAction | null; disabled: string | null; kbd?: string; icon?: IconName; dot?: SessionMenuDot; checked?: boolean; separatorBefore?: boolean; danger?: boolean; note?: string;
  /** 押せない理由（disabled）を項目の下に出さず、ホバーの title だけに出す。 */
  quietReason?: boolean;
  /** 押すと開くサブメニュー（ペインの右クリックのステータス）。持つ項目は send を持たない。 */
  sub?: SessionMenuEntry[] };

/**
 * 移せる先。いまの所属のほかの、一覧から消していないプロジェクトである。しまったプロジェクトは数えない。
 * クイックセッションは全 PC で 1 つのプロジェクトにまとめてある（projects/scratch.ts）ので、その 1 つを並べる。この PC の場所は quick-sessions である。
 * 移す先の選び方（presenters/moveSession.ts）も、メニューの押せるかどうかも、これで決める。
 */
export function moveTargetIds(store: Store, current: string | null): string[] {
  return Object.values(store.projects).filter((p) => p.id !== current && p.status !== 'archived').map((p) => p.id);
}

/**
 * ターンの段階が running か aside か。この PC の live があればそれ、無ければほかの PC のロック（remoteLiveOf と remoteAsideOf、サイドバーの点と同じ読み方）で決める。
 * 黙った PC と未知は idle に読むので、出さない。
 */
function snoozablePhase(s: SessionDto): boolean {
  const p = s.live !== null ? turnPhaseOf({ status: s.live, aside: s.liveAside })
    : s.lock ? turnPhaseOf({ status: remoteLiveOf(s.lock), aside: remoteAsideOf(s.lock) })
    : 'none';
  return p === 'running' || p === 'aside';
}

/**
 * いまの Done・Archived を選び直したときに、もう一度送るか。送ると利用者の決定として新しい時刻で書き直され、休みになれば Claude が止まる（shared の isParked）。
 * hangar が自動で付けたものと、付けた後に開き直して動いたまま残っているものがこれに当たる。終わった会話と、もう止める対象のもの（parked）では何も変わらないので送らない。
 */
export function canSetAgain(store: Store, s: SessionDto): boolean {
  const status = s.state?.status ?? null;
  if (status !== 'done' && status !== 'archived') return false;
  const running = aliveRunOf(store, s.id) !== null || s.live !== null || (s.lock != null && !s.lock.stale);
  return s.state!.setBy === 'import' || (running && !s.parked);
}

/**
 * 1 つのセッションのメニューの中身を、Store から作る。
 * 動いているかは、Claude が見えているか（live）か、hangar の run が生きているかで決める。
 * サーバの削除は、この PC で run が生きているか Claude が見えていれば 409 で断るので、削除を出すかどうかも同じ見方（stop の有無）にする。
 * 区切りを付けて休みのまま残っているもの（parked）も、プロセスが残っている間は動いているものとして扱う。
 * ほかの PC で動いている（この PC の run も live も無く、黙っていないロックがある）会話は、その PC に停止を頼む。
 * 黙った PC（stale）には頼みが到着しないので、今までどおり削除を出す。
 */
export function presentSessionMenu(store: Store, s: SessionDto, t: Translate): SessionMenuProps {
  const run = aliveRunOf(store, s.id);
  const running = run !== null || s.live !== null;
  const stop: SessionMenuProps['stop'] = run
    ? { runId: run.id, working: s.live === 'busy' || s.live === 'waiting', aside: asideOf(s.live, s.liveAside) !== null, shellTabs: tabsOf(store, run.id).filter((tab) => tab.kind === 'shell').length }
    : running ? 'external'
    : s.lock && !s.lock.stale ? { peer: true, working: ['busy', 'waiting'].includes(remoteLiveOf(s.lock)), aside: remoteAsideOf(s.lock) !== null }
    : null;
  const here = resumeHereOf(store, s, t);
  return {
    id: s.id,
    name: s.name ?? t('common.label.noName'),
    status: s.state?.status ?? null,
    again: canSetAgain(store, s),
    resumeHere: here ? { setLocation: here.noRoot?.projectId ?? null } : null,
    stop,
    moveBlocked: moveTargetIds(store, s.projectId).length === 0 ? t('row.menu.moveNone') : null,
    spawned: s.spawnedBy != null && store.sessions[s.spawnedBy] !== undefined,
    // ピン留めと非表示は排他で、両方の印があるときは新しい方だけが効く。
    pinned: isPinnedMark(s),
    hidden: hiddenOwnerOf(store.sessions, s.id),
    muted: (s.mutedAt ?? null) !== null,
    snoozed: (s.snoozedAt ?? null) !== null,
    snoozable: snoozablePhase(s),
    // ミュートした会話は未読を積まないので、戻しても丸が出ない。
    hideMarkUnread: !unreadBadgeOn(store) || (s.unread?.count ?? 0) > 0 || (s.mutedAt ?? null) !== null || (s.snoozedAt ?? null) !== null,
  };
}

const STATES: { key: SessionMenuDot; kbd: string }[] = [{ key: 'active', kbd: 'u' }, { key: 'paused', kbd: 'p' }, { key: 'done', kbd: 'd' }, { key: 'archived', kbd: 'a' }];

/**
 * メニューの項目を並べる（試作の 1A）。
 * 条件付きの「この PC で再開」、状態の 4 つ、区切り、分割の項目（木にあれば「表示中のペインへ移動」、「右に分割して開く」、「下に分割して開く」）、区切り、「プロジェクトを変更…」、「セッション ID をコピー」、区切り、「停止」（動いているとき）か「削除…」（動いていないとき）の順に置く。
 * 動いている間に押せない「削除…」を並べない。サイドバーは動いているものだけを並べるので、そこでは削除がいつも押せないまま出ることになるからである。
 * 状態はいまのものに ✓ を付ける。いまの状態を選び直したときは、Paused なら戻る日のダイアログを開き（日を変えるため）、again ならもう一度送り、ほかは何もしない。
 * 停止は確認の要否を Mediator に任せる（作業中やシェルタブがあれば確認を出す）。hangar の外で動いているものは押せない理由を添える。
 * 危険色は停止と削除だけにする。停止の補足の 1 行は出さない。
 */
export function sessionMenuEntries(t: Translate, m: SessionMenuProps): SessionMenuEntry[] {
  const states = statusEntries(m.id, m.status, m.again);
  const stop = m.stop;
  // 分割で開く 2 つ（画面の分割）は、状態の 4 つの後ろに、区切りを置いてまとめる。最初のフォーカスは今までどおり状態に置く。
  // 木にあるセッションなら、まとまりの先頭に「表示中のペインへ移動」を足す。
  // 開く先は操作中のペイン（target は null）で、すでに木にあるセッションは mediator が新しく開かずそのペインへ移す。
  // ほかの PC の会話の「この PC で再開」は、その会話の主の操作なので、状態より先（先頭）に置く。
  const goToPane: SessionMenuEntry[] = m.pane ? [{ key: 'goToPane', label: t('row.menu.goToPane'), icon: 'paneOpen', disabled: null, send: { type: 'pane.focus', pane: m.pane } }] : [];
  const split = ([
    ...goToPane,
    { key: 'splitRight', label: t('row.menu.splitRight'), icon: 'splitRight', disabled: null, send: { type: 'pane.open', sessionId: m.id, target: null, side: 'right' } },
    { key: 'splitDown', label: t('row.menu.splitDown'), icon: 'splitDown', disabled: null, send: { type: 'pane.open', sessionId: m.id, target: null, side: 'down' } },
  ] satisfies SessionMenuEntry[]).map((e, i): SessionMenuEntry => (i === 0 ? { ...e, separatorBefore: true } : e));
  // 未読に戻す、ピン留め、ミュート、同じ設定で新しいセッションは、状態の後ろに区切ってまとめる。
  const keep = ([
    ...(m.hideMarkUnread ? [] : [{ key: 'markUnread', label: t('row.menu.markUnread'), icon: 'markUnread', disabled: null, send: { type: 'session.unread.mark', id: m.id } }] satisfies SessionMenuEntry[]),
    m.pinned
      ? { key: 'pin', label: t('row.menu.unpin'), icon: 'unpin', disabled: null, send: { type: 'session.pin', id: m.id, pinned: false } }
      : { key: 'pin', label: t('row.menu.pin'), icon: 'pin', disabled: null, send: { type: 'session.pin', id: m.id, pinned: true } },
    // サイドバーで非表示。ピン留めの隣に置き、押すたびに語と向きが入れ替わる。
    m.hidden
      ? { key: 'hide', label: t('row.menu.unhide'), icon: 'hide', disabled: null, send: { type: 'session.hide', id: m.hidden, hidden: false } }
      : { key: 'hide', label: t('row.menu.hide'), icon: 'hide', disabled: null, send: { type: 'session.hide', id: m.id, hidden: true } },
    // 完了までスヌーズ。ピン留めと同じく、押すたびに語と向きが入れ替わる。
    // 押せるのは作業中か裏だけのときだけ。それ以外は作業の完了が発生せず戻らないので、灰色にして理由をホバーで出す（2026-11-30 の利用者の決定）。解除はいつでも押せる。
    m.snoozed
      ? { key: 'snooze', label: t('row.menu.unsnooze'), icon: 'moon', disabled: null, send: { type: 'session.snooze', id: m.id, snoozed: false } }
      : { key: 'snooze', label: t('row.menu.snooze'), icon: 'moon', disabled: m.snoozable ? null : t('row.menu.snoozeNotWorking'), ...(m.snoozable ? {} : { quietReason: true }), send: { type: 'session.snooze', id: m.id, snoozed: true } },
    // ミュートは新しくは付けない。すでにミュートしている会話にだけ、解除を残す。
    ...(m.muted ? [{ key: 'mute', label: t('row.menu.unmute'), icon: 'bell', disabled: null, send: { type: 'session.mute', id: m.id, muted: false } }] satisfies SessionMenuEntry[] : []),
    { key: 'duplicate', label: t('row.menu.duplicate'), icon: 'duplicate', disabled: null, send: { type: 'session.duplicate', id: m.id } },
  ] satisfies SessionMenuEntry[]).map((e, i): SessionMenuEntry => (i === 0 ? { ...e, separatorBefore: true } : e));
  return [
    ...(m.resumeHere ? [{ key: 'resumeHere', label: t('session.action.resumeHere'), icon: 'resumeHere' as const, disabled: null, send: m.resumeHere.setLocation ? { type: 'project.resolve.open' as const, id: m.resumeHere.setLocation } : { type: 'session.resumeHere.open' as const, id: m.id } }] : []),
    ...states,
    ...keep,
    ...split,
    ...(m.spawned ? [{ key: 'detachSpawn', label: t('row.menu.detachSpawn'), icon: 'detachSpawn' as const, separatorBefore: true, disabled: null, send: { type: 'session.spawn.detach', id: m.id } as const }] : []),
    { key: 'move', label: t('row.menu.move'), icon: 'moveSession', kbd: 'm', separatorBefore: !m.spawned, disabled: m.moveBlocked, send: { type: 'session.move.open', id: m.id } },
    { key: 'copyId', label: t('session.action.copyId'), icon: 'copy', disabled: null, send: { type: 'session.copyId', id: m.id } },
    stop
      ? { key: 'stop', label: t('sidebar.live.stop'), icon: 'stop', danger: true, separatorBefore: true, disabled: stop === 'external' ? t('sidebar.live.stopExternal') : null, send: stop === 'external' ? null : 'peer' in stop ? { type: 'session.peerStop', id: m.id, working: stop.working, aside: stop.aside } : { type: 'session.kill', ...stop } }
      : { key: 'delete', label: t('row.menu.delete'), icon: 'trash', danger: true, separatorBefore: true, disabled: null, send: { type: 'session.delete.open', id: m.id } },
  ];
}

/**
 * 状態の 4 つ。セッションのメニューとペインの右クリックのサブメニューで同じものを出す。
 * いまの状態に ✓ を付ける。いまの状態を選び直したときは、Paused なら戻る日のダイアログを開き、again（canSetAgain）ならもう一度送り、ほかは何もしない。
 */
export function statusEntries(id: string, status: SessionStatus | null, again = false): SessionMenuEntry[] {
  const current: SessionMenuDot = status ?? 'active';
  return STATES.map(({ key, kbd }): SessionMenuEntry => {
    const send: UiAction | null = key === 'paused' ? { type: 'session.pause.open', id, from: 'menu' }
      : key === current && !again ? null
        : { type: 'session.state.set', id, status: key === 'active' ? null : key };
    return { key, label: key === 'active' ? ACTIVE_LABEL : STATUS_LABEL[key], dot: key, kbd, checked: key === current, send, disabled: null };
  });
}
