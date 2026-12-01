import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AgentDriver, LaunchPlan, LaunchSpec, LiveSource, SessionMode } from '../../agent/types.ts';
import { claudeAsks } from './hooks/asks.ts';
import { buildClaudeArgs } from './launch/args.ts';
import { hookSettingsJson, writeHookSettings, type HookSettingsInput } from './launch/hookSettings.ts';
import { mcpConfigJson, writeMcpConfig, writePrivateFile } from './launch/mcpConfig.ts';
import type { ProcOps } from './process/procs.ts';
import { RegistryWatcher, watchDir, type IsGone } from './registry.ts';
import type { CompatSink } from './compat/types.ts';
import type { ClaudeTranscriptSource } from './transcript/source.ts';
import type { LaunchMode, LiveSession } from './types.ts';

/**
 * Claude の driver に呼び手が渡すもの。
 * このディレクトリから hangar の層（launch/、runs/）を読まないよう、hook のスクリプトの場所と外す変数の一覧は呼び手が渡す。
 * live は状態の面（claudeLiveSource で作る）。driver の live としてそのまま出し、止めるときにバックグラウンドの id を引くのにも使う。
 * transcript はトランスクリプトの面（transcript/source.ts の claudeTranscriptSource で作る）。driver の transcript としてそのまま出す。
 * report は、hook の設定を書けなかったとき、バックグラウンドのセッションを止められなかったとき、attach の前に起動し直しの設定を書けなかったときに呼ぶ（起動も停止も止めない）。
 * files は、設定のファイルを書く口。試験で差し替える。
 */
export type ClaudeDriverDeps = {
  home: string;
  /** hook のスクリプトを走らせる node。 */
  nodeBin: () => string;
  /** hook のスクリプトの絶対パス。呼ぶたびにスクリプトを置き直してよい。 */
  hookScript: () => string;
  /** 起動するものへ持ち込まない変数（launch/env.ts の RUN_DROPPED_ENV）。 */
  droppedEnv: readonly string[];
  claudeBin: () => string | null;
  live: ClaudeLiveSource;
  transcript: ClaudeTranscriptSource;
  procs: () => Pick<ProcOps, 'runClaude'>;
  report: (what: 'hook-settings' | 'stop' | 'respawn-config', e: unknown) => void;
  files?: { mcpConfig?: typeof writeMcpConfig; hookSettings?: (home: string, sessionId: string, o: HookSettingsInput) => string | undefined };
};

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** フォークには新しい UUID が要る。空のまま組み立てると --session-id '' という壊れたコマンドになるので、ここで弾く。 */
function launchModeOf(mode: SessionMode): LaunchMode {
  if (mode.kind === 'start') return { kind: 'start', sessionUuid: mode.id };
  if (mode.kind === 'resume') return { kind: 'resume', sessionUuid: mode.id };
  if (!mode.newId?.trim()) throw new Error('フォークには新しいセッションの UUID が必要です');
  return { kind: 'fork', sessionUuid: mode.id, newSessionUuid: mode.newId.trim() };
}

/**
 * ディレクトリを足さない起動（最初のアカウント）は、tmux サーバが持っている CLAUDE_CONFIG_DIR も外す。
 * tmux サーバを別のアカウントのシェルから起動していると、足さないだけではそのディレクトリで動いてしまう。
 */
function unsetFor(droppedEnv: readonly string[], env: Record<string, string>): readonly string[] {
  return env.CLAUDE_CONFIG_DIR ? droppedEnv : [...droppedEnv, 'CLAUDE_CONFIG_DIR'];
}

/** Claude の状態の面。登録のずれを数え直す口（renoteDrifts）だけ、境界の型より多く持つ。 */
export type ClaudeLiveSource = LiveSource & {
  /** 最後に数えた登録を忘れ、次の読み直しで残っている登録のずれを 1 回だけ数え直す（RegistryWatcher.renoteDrifts）。 */
  renoteDrifts(): void;
  /** その場で登録を読み直す。監視と同じ判定で、消えたプロセスの残りを外す（RegistryWatcher.readNow）。 */
  readNow(): LiveSession[];
};

/**
 * Claude の状態の面を作る。中身は登録（~/.claude/sessions/<pid>.json）の監視（registry.ts の RegistryWatcher）で、振る舞いはそのままである。
 * pollMs は作業中があるか監視できない間の読み直しの間隔、idleMs は監視できていて作業中が無い間の間隔である。
 * isGone は消えたプロセスの残りと見る pid（省けば OS で決める）。enrich は読み直しのたびに通す足し付けで、LiveHub.enrich を渡す。
 * compat は形のずれを受け取る口。
 */
export function claudeLiveSource(o: { claudeDir: string; pollMs: number; idleMs: number; isGone?: IsGone; enrich: (live: LiveSession[]) => LiveSession[]; compat: CompatSink }): ClaudeLiveSource {
  const w = new RegistryWatcher(o.claudeDir, o.pollMs, o.isGone, o.enrich, o.compat, { idleMs: o.idleMs, watch: watchDir });
  return {
    start: () => w.start(),
    stop: () => w.stop(),
    current: () => w.current(),
    onChange: (cb) => w.onChange(cb),
    kick: (ms) => w.kick(ms),
    isRunning: (providerSessionId, pid) => w.current().some((l) => l.sessionId === providerSessionId && l.pid === pid),
    renoteDrifts: () => w.renoteDrifts(),
    readNow: () => w.readNow(),
  };
}

export type ClaudeDriver = AgentDriver & {
  readonly live: ClaudeLiveSource;
  readonly transcript: ClaudeTranscriptSource;
  /**
   * バックグラウンドのサービスが持つセッションに `claude attach` でつなぐ。Claude にしか無い起動し方なので、境界の型には無い。
   * respawn を渡せば、attach の前に、ジョブの起動し直しの引数（respawnFlags）が指すファイルへ今の会話の MCP の設定と hook の settings を書く。
   */
  attachPlan(bin: string, jobId: string, env: Record<string, string>, respawn?: AttachRespawn): LaunchPlan;
};

/**
 * attach の前に書く起動し直しの設定。
 * targets は respawnFlags のうち hangar の MCP の置き場の中を指すパス（process/jobState.ts の mcpRespawnTargets）。
 * spec は今の会話の宛先と鍵、統括の permissions で、通常の起動（launch.plan）と同じ中身を書く。
 */
export type AttachRespawn = {
  targets: { mcpConfig?: string; settings?: string };
  spec: Pick<LaunchSpec, 'hangarSessionId' | 'mcp' | 'permissions' | 'readDirs'>;
};

/** Claude Code の driver。起動、状態、トランスクリプト、許可と質問、追記の 5 つの面を持つ。 */
export function createClaudeDriver(deps: ClaudeDriverDeps): ClaudeDriver {
  const files = { mcpConfig: deps.files?.mcpConfig ?? writeMcpConfig, hookSettings: deps.files?.hookSettings ?? writeHookSettings };

  /**
   * AskUserQuestion の問いの文を本文より先に受け取る hook の設定を書く（launch/hookSettings.ts）。
   * 書けなくても起動は止めない。問いの文は今までどおり本文から取る。
   */
  const hookSettings = (sessionId: string, mcpConfigPath: string, permissions?: { allow: string[]; deny: string[] }, readDirs?: string[]): string | undefined => {
    try {
      return files.hookSettings(deps.home, sessionId, { node: deps.nodeBin(), script: deps.hookScript(), mcpConfigPath, ...(permissions ? { permissions } : {}), ...(readDirs?.length ? { additionalDirectories: readDirs } : {}) });
    } catch (e) {
      deps.report('hook-settings', e);
      return undefined;
    }
  };

  /**
   * daemon は respawnFlags をそのまま渡して claude を起動し直すので、そのパスに今の会話の設定を置く。
   * 前の会話の設定が消えていると claude は `Settings file not found` で終わり、残っていても前の鍵は無効で MCP が 401 になるからである。
   * MCP の設定の先が無いときは、hook の参照先に今の会話の名前の設定を書く。
   * 書けなくても attach は止めない。今までと同じ attach になるだけである。
   */
  const writeRespawn = ({ targets, spec }: AttachRespawn): void => {
    try {
      let mcpPath: string | undefined;
      if (targets.mcpConfig) mcpPath = writePrivateFile(targets.mcpConfig, mcpConfigJson(spec.mcp.url, spec.mcp.secret));
      if (targets.settings) {
        mcpPath ??= files.mcpConfig(deps.home, spec.hangarSessionId, spec.mcp.url, spec.mcp.secret);
        const input: HookSettingsInput = { node: deps.nodeBin(), script: deps.hookScript(), mcpConfigPath: mcpPath, ...(spec.permissions ? { permissions: spec.permissions } : {}), ...(spec.readDirs?.length ? { additionalDirectories: spec.readDirs } : {}) };
        writePrivateFile(targets.settings, hookSettingsJson(input));
      }
    } catch (e) {
      deps.report('respawn-config', e);
    }
  };

  return {
    kind: 'claude-code',
    caps: { accounts: true, effort: true, permissionMode: true, remoteControl: true, fork: true, attachExternal: true, promptJump: true },
    launch: {
      newSessionId: () => crypto.randomUUID(),
      /**
       * claude の引数を組み立てる。実行ファイルは呼び手が決める。設定や環境変数で差し替えられるので、ここに `claude` を書かない。
       * MCP の秘密を argv に載せないため、設定は 0600 のファイルに置き、パスだけを claude に渡す。
       */
      plan(bin: string, mode: SessionMode, spec: LaunchSpec): LaunchPlan {
        const launchMode = launchModeOf(mode);
        const mcpConfigPath = files.mcpConfig(deps.home, spec.hangarSessionId, spec.mcp.url, spec.mcp.secret);
        const settingsPath = hookSettings(spec.hangarSessionId, mcpConfigPath, spec.permissions, spec.readDirs);
        // settings を書けなかったときは、hangar の置き場も --add-dir で渡す。起動のときに尋ねられても、添付は読める。
        const addDirs = settingsPath === undefined && spec.readDirs?.length ? [...(spec.addDirs ?? []), ...spec.readDirs] : spec.addDirs;
        const argv = [bin, ...buildClaudeArgs({
          mode: launchMode,
          // 段の文は末尾の改行まで含むので、区切りを足さずにつなぐ（launch/injection.ts の renderInjection と同じ文になる）。
          systemPrompt: spec.instructions.map((e) => e.text).join(''),
          mcpConfigPath,
          settingsPath,
          name: spec.name,
          prompt: spec.prompt,
          model: spec.model,
          effort: spec.effort,
          permissionMode: spec.mode,
          worktree: spec.worktree,
          addDirs,
          remoteControl: spec.remoteControl,
        })];
        return { argv, env: {}, unset: unsetFor(deps.droppedEnv, spec.env), watchRemoteUrl: spec.remoteControl != null };
      },
      /**
       * バックグラウンドのサービスが持つセッションなら、その本体も止める。止めにいったら true を返す。
       * attach の run の tmux を落としても画面の口が閉じるだけで、claude は動き続けるからである。
       * 止め終わるのは待たない。失敗しても run は閉じ、report にだけ渡す。
       * 画面が閉じた（tui-gone）ときは、claude も一緒に終わっているので何もしない。
       */
      release(target, cause) {
        if (cause === 'tui-gone') return false;
        const jobId = deps.live.current().find((l) => l.sessionId === target.providerSessionId)?.background?.jobId;
        const bin = deps.claudeBin();
        if (!jobId || !bin) return false;
        const cwd = isDirectory(target.cwd) ? target.cwd : deps.home;
        deps.procs().runClaude(bin, ['stop', jobId], cwd).catch((e) => deps.report('stop', e));
        return true;
      },
    },
    live: deps.live,
    transcript: deps.transcript,
    asks: claudeAsks,
    // 追記は起動の引数（--append-system-prompt）でだけ渡せる。動いている会話の指示は差し替えられない。
    instructions: { when: 'launch' },
    attachPlan(bin, jobId, env, respawn) {
      if (respawn) writeRespawn(respawn);
      return { argv: [bin, 'attach', jobId], env: {}, unset: unsetFor(deps.droppedEnv, env) };
    },
  };
}
