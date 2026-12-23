import type { Input, State, Step, TakeoverRun } from './types.ts';

/**
 * resumeHere 領域：他端末の本文をローカルにダウンロードして再開するときの確認。
 *
 * 押した（session.resumeHere.open）ら、確認に出すもの（前の PC とこの PC）を取りに行き、到着したら確認の 1 枚を毎回出す。
 * 確認で承認すると session.resumeHere が来て、コピーして再開する。ローカルの方が小さいときは、さらに上書きの確認（409）が出る。
 *
 * この領域は overlayStep の後ろに置く。
 * 確認のダイアログを閉じるのは overlayStep の overlay.close であって、ここではない。
 * そのおかげで Esc と外側のクリックがそのまま効く。
 *
 * 送信中の状態は launch を共有する。
 * この操作は本文をダウンロードして新しい run を立てるので、再開やフォークと同じ「起動の進み」だからである。
 * 解くのも launchStep の launch.done と launch.failed に任せる。
 */
export function resumeHereStep(state: State, input: Input): Step | null {
  const takeoverStep = takeoverOf(state, input);
  if (takeoverStep) return takeoverStep;
  if (input.kind === 'runtime' && input.event.type === 'api.conflict' && input.event.kind === 'resumeHere') {
    const e = input.event;
    // 409 はその要求が終わった合図でもある。ここで送信中を解かないと、確認に答えられなくなる。
    const overlay = { kind: 'confirm' as const, confirm: { kind: 'overwriteTranscript' as const, sessionId: e.sessionId, localSize: e.localSize, remoteSize: e.remoteSize } };
    // 引き継ぎの再開が上書きの確認に止まった。カードは外し、承認後の再開は通常の再開として会話の画面へ移す。
    return { state: { ...state, overlay, launch: { kind: 'idle' }, takeovers: state.takeovers.filter((r) => r.sessionId !== e.sessionId) }, effects: [] };
  }
  if (input.kind === 'runtime' && input.event.type === 'resumeHere.plan') {
    const plan = input.event.plan;
    return { state: { ...state, overlay: { kind: 'confirm', confirm: { kind: 'resumeHere', sessionId: plan.sessionId, plan } } }, effects: [] };
  }
  if (input.kind === 'action' && input.action.type === 'session.resumeHere.open') {
    const id = input.action.id;
    // 送信中は取りに行かない。確認を出しても、承認が二重送信の歯止めで捨てられる。
    if (state.launch.kind === 'submitting') return { state, effects: [] };
    // 引き継ぎのカードが居る間は、二重に頼まない。
    if (state.takeovers.some((r) => r.sessionId === id && r.phase !== 'done')) return { state, effects: [] };
    return { state, effects: [{ kind: 'api.resumeHerePlan', sessionId: id }] };
  }
  if (input.kind !== 'action' || input.action.type !== 'session.resumeHere') return null;
  const i = input.action;
  // 起動と昇格と同じ歯止め。二重に走らせると run が 2 つできる。
  if (state.launch.kind === 'submitting') return { state, effects: [] };
  const overwrite = i.overwrite === true;
  // 確認ダイアログから承認したときだけ閉じる。ボタンから直接呼ばれたときは触らない。
  // 確認の 1 枚（resumeHere）からの承認は上書きを伴わないので、その確認が出ているときも閉じる。
  const fromConfirm = state.overlay.kind === 'confirm' && (overwrite || (state.overlay.confirm.kind === 'resumeHere' && state.overlay.confirm.sessionId === i.id));
  const overlay = fromConfirm ? { kind: 'none' as const } : state.overlay;
  return { state: { ...state, overlay, launch: { kind: 'submitting' } }, effects: [{ kind: 'api.resumeHere', sessionId: i.id, overwrite }] };
}

/**
 * ほかの PC で動いている会話を、停止を頼んでから引き継ぐ流れ。
 *
 * 確認の 1 枚（resumeHere）で承認すると、確認を閉じて右下のカード（state.takeovers）に移り、頼みを送る。
 * 画面は移さず、裏で進む。利用者は途中でほかの画面へ移ってよい。
 * 段の変化は takeover.update のサーバの知らせで到着する（頼みの応答も Runtime が同じ道で流す）。
 * ready なら再開に入る（phase: resuming）。再開が済んだあとの扱いは launchStep の launch.done にある。
 * timeout ならカードが警告に変わり、取り消す、もう少し待つ、このまま引き継ぐ（force）を選ばせる。
 *
 * 取り消し（session.takeover.cancel）だけがカードを外して取り下げを送る。
 * 再開が通ったあとに取り下げは送らない。サーバの cancel は force の頼みも取り下げるからである。
 */
function takeoverOf(state: State, input: Input): Step | null {
  const o = state.overlay;
  const set = (takeovers: TakeoverRun[], effects: Step['effects'] = []): Step => ({ state: { ...state, takeovers }, effects });
  const waitingOf = (id: string) => state.takeovers.find((r) => r.sessionId === id && r.phase === 'waiting');
  if (input.kind === 'server' && input.event.type === 'takeover.update') {
    const dto = input.event.takeover;
    // 待っているカードの会話の知らせだけを受ける。ほかの会話と、再開に入った後と、頼む前の知らせは捨てる。
    const run = waitingOf(dto.sessionId);
    if (!run) return null;
    const swap = (next: TakeoverRun) => state.takeovers.map((r) => (r.sessionId === dto.sessionId ? next : r));
    if (dto.stage === 'cancelled') return set(state.takeovers.filter((r) => r.sessionId !== dto.sessionId));
    if (dto.stage === 'ready') {
      return { state: { ...state, takeovers: swap({ ...run, takeover: dto, phase: 'resuming' }), launch: { kind: 'submitting' } }, effects: [{ kind: 'api.resumeHere', sessionId: dto.sessionId, overwrite: run.plan.replace !== null }] };
    }
    return set(swap({ ...run, takeover: dto }));
  }
  if (input.kind !== 'action') return null;
  const a = input.action;
  if (a.type === 'session.takeover.start') {
    const effects: Step['effects'] = [{ kind: 'api.takeoverStart', sessionId: a.id, force: a.force }];
    if (o.kind === 'confirm' && o.confirm.kind === 'resumeHere' && o.confirm.sessionId === a.id) {
      const run: TakeoverRun = { sessionId: a.id, plan: o.confirm.plan, takeover: null, phase: 'waiting' };
      return { state: { ...state, overlay: { kind: 'none' }, takeovers: [...state.takeovers.filter((r) => r.sessionId !== a.id), run] }, effects };
    }
    // 返事がないカードの「このまま引き継ぐ」。カードはそのまま、force の頼みを送る。
    if (waitingOf(a.id)) return { state, effects };
    // 確認もカードも無ければ、待ちを見せる先が無い。頼みを送らない。
    return { state, effects: [] };
  }
  if (a.type === 'session.takeover.cancel') {
    const next = state.takeovers.filter((r) => r.sessionId !== a.id);
    return { state: next.length === state.takeovers.length ? state : { ...state, takeovers: next }, effects: [{ kind: 'api.takeoverCancel', sessionId: a.id }] };
  }
  if (a.type === 'session.takeover.extend') return { state, effects: [{ kind: 'api.takeoverExtend', sessionId: a.id }] };
  if (a.type === 'takeover.dismiss') return set(state.takeovers.filter((r) => !(r.sessionId === a.sessionId && r.phase === 'done')));
  return null;
}
