import { addDays, eventsAvailable, isReturnTime, localDate, returnAtMs, type OnReminder, type SessionDto, type Translate, type WakeOn } from '@agent-hangar/shared';
import type { State } from '../mediator/types.ts';
import type { Store } from '../store/store.ts';
import { translatorOf } from './i18n.ts';

/**
 * 戻る日のチップ（B1）。pick（日付を選ぶ…）だけは日を持たず、選んだときに暦の欄を出す。
 */
export type PauseChoice = { key: 'today' | 'tomorrow' | 'monday' | 'nextWeek' | 'pick'; label: string; returnOn: string | null };
/**
 * Paused の入力。draft は理由の欄の下書きで、いまの Paused の理由を入れる。
 * today は暦の欄の下限で、initialReturnOn は開いたときに選んでおく日である。
 * 日付は必須なので、今の Paused に日が無ければ明日を入れる。
 * initialOnReminder は時刻が来たときの動きの初期値で、今の Paused のもの、無ければ自動再開。
 * wake は起動する条件（#563、A4）。
 * クラウドを設定していなければ null で、画面は条件の欄を出さない。
 * repo と pr は自分で選ぶときの下書き（会話の PR から読む）である。
 * initialReturnTime は時刻の欄に入れておく時刻（HH:MM）で、無ければ空（その日のうち）。
 */
export type PauseWake = { repo: string; pr: number | null };
export type PauseProps = { wake: PauseWake | null; sessionId: string; sessionName: string; from: 'menu'; draft: string; initialReturnOn: string; initialOnReminder: OnReminder; initialReturnTime: string; today: string; now: number; choices: PauseChoice[] };

/**
 * 戻る日のチップを今のローカルの暦から作る。
 * 戻る日は日付だけで持つので、「今日の夕方」は今日、「明日」は明日として扱う。
 * 月曜は次の月曜で、今日が月曜なら 7 日後にする。来週は 7 日後である。
 */
export function pauseChoices(now: number, t: Translate): PauseChoice[] {
  const today = localDate(now);
  const toMonday = ((8 - new Date(now).getDay()) % 7) || 7;
  return [
    { key: 'today', label: t('pause.choice.today'), returnOn: today },
    { key: 'tomorrow', label: t('pause.choice.tomorrow'), returnOn: addDays(today, 1) },
    { key: 'monday', label: t('pause.choice.monday'), returnOn: addDays(today, toMonday) },
    { key: 'nextWeek', label: t('pause.choice.nextWeek'), returnOn: addDays(today, 7) },
    { key: 'pick', label: t('pause.choice.pick'), returnOn: null },
  ];
}

/**
 * 会話の PR の URL（https://github.com/owner/repo/pull/N）から repo と番号を読む。
 * 読めなければ空と null。
 */
function prefillOf(s: SessionDto): { repo: string; pr: number | null } {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(s.stats?.prUrl ?? '');
  return m ? { repo: m[1]!, pr: Number(m[2]) } : { repo: '', pr: null };
}

/**
 * Paused の入力。overlay が pause のときだけ props を作る。
 * 提案から開いたときは根拠を下書きに入れ、提案の日を選んでおく。「⋯」から開いたときは、Paused なら今の理由と日を、ほかは空と明日を入れておく。
 */
export function presentPause(state: State, store: Store, now: number): PauseProps | null {
  if (state.overlay.kind !== 'pause') return null;
  const { sessionId, from } = state.overlay;
  const s = store.sessions[sessionId];
  if (!s) return null;
  const st = s.state;
  const own = st?.status === 'paused' ? st : null;
  const t = translatorOf(store);
  const choices = pauseChoices(now, t);
  // クラウドを設定していない、解除された、Worker の版が足りない PC には、起動する条件を出さない（eventsAvailable）。
  const cloud = eventsAvailable(store.sync);
  const tomorrow = choices.find((c) => c.key === 'tomorrow')!.returnOn!;
  // 今の Paused の時点がもう過去なら、開き直したときの日付は明日にする（過去の時点では送れない）。時刻があれば時点で、無ければ日で比べる。
  const ownOn = own?.returnOn ?? null;
  const ownPast = ownOn !== null && (own?.returnTime && isReturnTime(own.returnTime) ? returnAtMs(ownOn, own.returnTime) <= now : ownOn < localDate(now));
  return {
    wake: cloud ? prefillOf(s) : null,
    sessionId, sessionName: s.name ?? t('pause.session.unnamed'), from,
    draft: own?.note ?? '',
    initialReturnOn: ownOn === null || ownPast ? tomorrow : ownOn,
    initialOnReminder: own?.onReminder ?? 'resume',
    initialReturnTime: own?.returnTime ?? '',
    today: choices.find((c) => c.key === 'today')!.returnOn!,
    now,
    choices,
  };
}
