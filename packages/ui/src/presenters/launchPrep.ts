import { launchPrepAskItems, type LaunchPrepAsk, type LaunchPrepChoice, type LaunchPrepDto, type LaunchPrepPhase, type LaunchPrepStepDto, type Translate } from '@agent-hangar/shared';
import { ramRefusalLaunch, type RefusalAction } from './ramRefusal.ts';

/**
 * 起動前の準備（docs/design.md「起動前の準備」）を画面の形にする。
 * 準備の進みは Store が鍵ごとに持つ launch.prep の全体で、ここはそれを 1 行の今の段、済んだ段の一覧、問い、失敗の理由に直す。
 * 経過時間は時計が要るので、ここでは持たず、画面が startedAt から数える（elapsedLabel）。
 */

/** 1 行の今の段。bar は load と reload の間だけ真で、バーの中身は不定である。 */
export type LaunchPrepLine = { text: string; bar: boolean };
/** 問いの答えのボタン。choice は起動の要求に添えて送り直す答えで、primary は主のボタンである。 */
export type LaunchPrepChoiceView = { id: string; label: string; choice: LaunchPrepChoice; primary: boolean };
export type LaunchPrepAskView = { title: string; body: string; hint: string | null; choices: LaunchPrepChoiceView[] };
export type LaunchPrepView = {
  key: string;
  phase: LaunchPrepPhase;
  startedAt: number;
  line: LaunchPrepLine;
  /** 済んだ段（確かめと飛ばした段と失敗した段は載せない）。 */
  done: { id: string; text: string }[];
  /** 利用者に聞くこと。phase が asking のときだけ持つ。 */
  ask: LaunchPrepAskView | null;
  /** 失敗の理由。phase が failed のときだけ持ち、理由が無ければ空の文字列である。 */
  failure: string | null;
  /** RAM の上限による断りのときの数字の行（「合計 + 必要 > 上限」）と、設定を開く操作。断りでなければ null。 */
  failureDetail: string | null;
  failureAction: RefusalAction | null;
  /** 失敗のカードの見出し。接続先の準備のコマンドで落ちたらその接続先の名前、ほかはモデルのロードの失敗。 */
  failureTitle: string;
};


/** コンテキスト長。65536 は 64K。分からなければ ?。 */
export const contextLabel = (n: number | null): string => (n === null ? '?' : `${Math.round(n / 1024)}K`);

/** 経過時間（m:ss）。 */
export function elapsedLabel(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 段の進行中の文。run は接続先の準備のコマンドで、target は接続先の名前である。 */
function lineOf(s: LaunchPrepStepDto | undefined, t: Translate): LaunchPrepLine {
  if (!s) return { text: t('launchPrep.step.starting'), bar: false };
  const context = contextLabel(s.toContext);
  switch (s.action) {
    case 'server-start': return { text: t('launchPrep.server.starting'), bar: false };
    case 'check': return { text: t('launchPrep.step.check'), bar: false };
    case 'load': return { text: t('launchPrep.step.load', { model: s.target, context }), bar: true };
    case 'reload': return { text: t('launchPrep.step.reload', { model: s.target, context }), bar: true };
    case 'unload': return { text: t('launchPrep.step.unload', { model: s.target }), bar: false };
    case 'run': return { text: t('launchPrep.step.run', { name: s.target }), bar: false };
    default: return { text: t('launchPrep.step.starting'), bar: false };
  }
}

/** 済んだ段の文。確かめは、一覧に載せる文が無いので null。 */
function doneOf(s: LaunchPrepStepDto, t: Translate): string | null {
  const time = elapsedLabel((s.endedAt ?? s.startedAt) - s.startedAt);
  switch (s.action) {
    case 'server-start': return t('launchPrep.server.done');
    case 'load': return t('launchPrep.done.load', { model: s.target, context: contextLabel(s.toContext), time });
    case 'reload': return t('launchPrep.done.reload', { model: s.target, from: contextLabel(s.fromContext), to: contextLabel(s.toContext), time });
    case 'unload': return t('launchPrep.done.unload', { model: s.target });
    case 'run': return t('launchPrep.done.run', { name: s.target, time });
    default: return null;
  }
}

/**
 * 問いを画面の形にする。組み立ての規則はスマホと共有する（shared の launchPrepAskItems）。
 * model は起動の要求のモデルで、今は使わない（1 つに寄せる答えは問いの suggestRef から作る）。
 */
export function askOf(a: LaunchPrepAsk, t: Translate, _model: string | null): LaunchPrepAskView {
  return launchPrepAskItems(a, t);
}

export function presentLaunchPrep(prep: LaunchPrepDto, t: Translate, model: string | null): LaunchPrepView {
  const running = prep.steps.find((s) => s.state === 'running');
  const failedRun = prep.steps.find((s) => s.state === 'failed' && s.kind === 'command');
  const failedServer = prep.steps.some((s) => s.state === 'failed' && s.kind === 'local-server');
  const refusal = prep.refusal ? ramRefusalLaunch(prep.refusal, t) : null;
  return {
    key: prep.key,
    phase: prep.phase,
    startedAt: prep.startedAt,
    line: lineOf(running, t),
    done: prep.steps.flatMap((s) => {
      if (s.state !== 'done') return [];
      const text = doneOf(s, t);
      return text === null ? [] : [{ id: s.id, text }];
    }),
    ask: prep.phase === 'asking' && prep.ask ? askOf(prep.ask, t, model) : null,
    failure: prep.phase === 'failed' ? refusal?.text ?? prep.reason ?? '' : null,
    failureDetail: prep.phase === 'failed' ? refusal?.figures ?? null : null,
    failureAction: prep.phase === 'failed' ? refusal?.action ?? null : null,
    failureTitle: refusal ? t('launchPrep.failed.title') : failedServer ? t('launchPrep.server.failedTitle') : failedRun ? t('launchPrep.failed.run', { name: failedRun.target }) : t('launchPrep.failed.title'),
  };
}
