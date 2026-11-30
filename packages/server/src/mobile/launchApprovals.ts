import { launchPrepAskItems, type LaunchApprovalDto, type MobileLaunchApproval, type Translate } from '@agent-hangar/shared';

/**
 * 起動の承認待ち（sessions/launchApprovals.ts の一覧）を、スマホの受信箱の素の行にする（#882）。
 * 見出しと答えのボタンは、PC の言語で画面と同じ規則（launchPrepAskItems）で作る。
 * 答えを受けて起動中の行は、答えのボタンを持たない。
 */
export function mobileLaunchApprovals(list: LaunchApprovalDto[], t: Translate): MobileLaunchApproval[] {
  return list.map((a) => {
    const v = launchPrepAskItems(a.ask, t);
    return { id: a.id, from: a.from, device: a.device, title: v.title, body: v.body, hint: v.hint, choices: a.state === 'pending' ? v.choices : [], state: a.state };
  });
}
