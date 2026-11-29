import type { SettingsDto } from '@agent-hangar/shared';
import { agentSettingsKeys } from '../agent/entry.ts';
import { saveSettings, type Settings } from './paths.ts';
import { setAgentBinPaths } from './tools.ts';

const SHELL_KEYS = agentSettingsKeys('shell');
const ENABLED_KEYS = agentSettingsKeys('enabled');

export type SettingsUpdateDeps = {
  home: string;
  /** いまの設定の保存先。書き替えた値をここへ戻す。 */
  box: { current: Settings };
  /** tmux のパスを、今後起動する run と新しい attach へ行き渡らせる。変わっていなくても毎回呼ぶ。 */
  applyTmux: (s: Settings) => void;
  /** tmuxPath、opencodeEnabled、opencodeIntercept の欄が来たとき。包みの本体を書き直す（tmux のパスと、opencode() を書くか）。 */
  onTmuxPath: () => void;
  /** claudePath の欄が来たとき。今後起動する run と要約が新しい場所を使い、包みのサブコマンドとこの PC の版も読み直す。 */
  onClaudePath: (s: Settings) => void;
  /** summaryHourlyCap の欄が来たとき。上限だけは要約器が内側に持つので、作り直す。 */
  onSummaryCap: () => void;
  /** 設定の同期の入り切りを、ヘッダと Settings の表示に載せ直す。 */
  publishConfigSync: (s: Settings) => void;
  /** opencodeEnabled などエージェントの入り切りと phoneChatAccept の欄が来たとき。スマホの一覧（受信箱の素）の中身が変わるので、作り直させる。 */
  onOpencodeEnabled?: () => void;
  /** peerLaunchAccept の欄が来たとき。 */
  onPeerLaunchAccept?: () => void;
  /** orchestrator の欄が来たとき。統括の keeperが、入り切りとモデルの変更を受けて起動する・止まる。 */
  onOrchestrator?: () => void;
  /** voice の欄が来たとき。声のサービスが、聞く状態と語彙のヒントを合わせる。 */
  onVoice?: () => void;
};

/**
 * 設定の書き替えを 1 か所で受け、保存して、動いている部品へ行き渡らせる。
 * 部品への渡し方は呼び手（boot/http.ts）が口として渡す。ここは、どの欄でどの口を呼ぶかだけを決める。
 */
export function applySettingsPatch(deps: SettingsUpdateDeps, patch: Partial<SettingsDto>): Settings {
  const settings: Settings = { ...deps.box.current, ...patch };
  deps.box.current = settings;
  saveSettings(deps.home, settings);
  // tmuxPath が変われば、今後起動する run も新しい attach も新しいパスを使う。
  deps.applyTmux(settings);
  if (patch.tmuxPath !== undefined || SHELL_KEYS.some((k) => patch[k] !== undefined)) deps.onTmuxPath();
  if (patch.claudePath !== undefined) deps.onClaudePath(settings);
  if (patch.codexPath !== undefined || patch.opencodePath !== undefined) setAgentBinPaths(settings);
  if (patch.summaryHourlyCap !== undefined) deps.onSummaryCap();
  // スマホから会話に入力する（phoneChatAccept）も、受信箱の素の caps.chat の input に載るので作り直させる。
  if (ENABLED_KEYS.some((k) => patch[k] !== undefined) || patch.phoneChatAccept !== undefined || patch.phoneLaunchAccept !== undefined) deps.onOpencodeEnabled?.();
  // ほかの PC からの起動を受けるかは PC の様子に載るので、すぐ書き直して同期に載せる。
  if (patch.peerLaunchAccept !== undefined) deps.onPeerLaunchAccept?.();
  if (patch.orchestrator !== undefined) deps.onOrchestrator?.();
  if (patch.voice !== undefined) deps.onVoice?.();
  deps.publishConfigSync(settings);
  return settings;
}
