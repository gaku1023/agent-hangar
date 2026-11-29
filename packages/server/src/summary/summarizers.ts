import type { UsageDto } from '@agent-hangar/shared';
import type { Settings } from '../config/paths.ts';
import type { CompatSink } from '../provider/claude-code/compat/types.ts';
import { ClaudeHeadlessSummarizer, type SpawnText, type SummaryAccount } from '../provider/claude-code/summary/claude.ts';
import type { Summarizer } from './types.ts';

/**
 * run が終わったときの要約の受け付け方。
 * RunManager.kill は tmux kill-session の直後に同期で runEnded を出すが、
 * レジストリは ~/.claude/sessions を 500 ミリ秒周期で読んだキャッシュなので、
 * その瞬間は必ず「生きている」と出て受理を断ってしまう。
 * run の終了はこちらが知っているので、生存判定だけを飛ばす。
 * 土台かどうかと 5 ターンの判定は残す。
 */
export const RUN_ENDED_SUMMARY_OPTS = { ignoreLive: true } as const;

export type SummarizerSetDeps = {
  settings: () => Pick<Settings, 'summaryEngine' | 'summaryClaudeModel' | 'summaryHourlyCap'>;
  claudeBin: () => string | null;
  /** アカウントごとの使用率。Claude の要約エンジンが、要約するセッションのアカウントの 7 日の使用率で止めるのに使う。 */
  usage: (accountId: string) => UsageDto;
  /** 要約するセッションを最後に動かしたアカウント。Claude の要約エンジンは、そのディレクトリ（CLAUDE_CONFIG_DIR）で走る。 */
  accountOf?: (sessionId: string) => SummaryAccount;
  compat: CompatSink;
  /** claude を起動する入口。試験で差し替える。 */
  spawn?: SpawnText;
};

/**
 * 要約器の列を持つ。列は設定の要約エンジン（summaryEngine）で決まる。
 * off は空の列で、SummaryJob は要約を受け付けない。claude は Claude だけ。
 * Claude の呼び出しの件数はプロセスの寿命で数えるので、Claude の要約器は 1 度だけ作り、
 * 設定の変更は列の組み立てで反映する。毎回作り直すと 1 時間の期間が空になる。
 * モデルは呼ぶたびに設定から読む。claude の場所と上限だけは要約器が内側に持つので、変わったときに rebuildClaude で作り直す。
 */
export class SummarizerSet {
  private claude: ClaudeHeadlessSummarizer;

  constructor(private readonly deps: SummarizerSetDeps) {
    this.claude = this.build();
  }

  private build(): ClaudeHeadlessSummarizer {
    return new ClaudeHeadlessSummarizer({ claudeBin: this.deps.claudeBin(), hourlyCap: this.deps.settings().summaryHourlyCap, model: () => this.deps.settings().summaryClaudeModel, usage: this.deps.usage, accountOf: this.deps.accountOf, compat: this.deps.compat, spawn: this.deps.spawn });
  }

  rebuildClaude(): void {
    this.claude = this.build();
  }

  list = (): Summarizer[] => (this.deps.settings().summaryEngine === 'claude' ? [this.claude] : []);
}
