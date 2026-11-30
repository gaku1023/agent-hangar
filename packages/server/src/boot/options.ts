import desktop from '../../../../apps/desktop/package.json' with { type: 'json' };
import type { IsGone } from '../provider/claude-code/registry.ts';

/**
 * サーバの版。WebSocket の ready と GET /health と MCP が名乗る。
 * アプリの版（apps/desktop の package.json）をそのまま使い、決め打ちしない。
 * 配布物では bundle-server の esbuild が束ねるときに中身を取り込むので、build のときの版が入る。
 * 版を上げるのは release-plan.ts の set-version で、release の plan もこのファイルの版をタグと照らす。
 */
export const VERSION: string = desktop.version;

export type StartOptions = {
  /** 0 を渡すと空いているポートを使い、実際の番号を返り値の port に入れる。 */
  port?: number;
  host?: string;
  home?: string;
  /** 設定ファイルより優先する Claude Code のディレクトリ。テストがフィクスチャの複製を指すために使う。 */
  claudeDir?: string;
  uiDist?: string;
  /**
   * Claude の登録のうち、消えたプロセスの残りと見る pid。既定は OS で決める（provider/claude-code/registry.ts の goneOn）。
   * テストのサンプルの登録は実在しない pid を持つので、テストは「残りは無い」を渡す。
   */
  registryIsGone?: IsGone;
  /** Windows の Rust 側の実行ファイル。外のアプリをジョブの外で起動する起動役に使う（external/breakaway.ts）。 */
  launcher?: string;
  /**
   * 起動から ready の後しばらくまで CPU の標本を取り、長く止まった回のプロファイルを logs/ に残す（boot/stallWatch.ts）。
   * 本番の入口（main.ts）だけが立てる。試験は 1 つのプロセスで何度も起動するので取らない。
   */
  profileBoot?: boolean;
};
