import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { checkDirName, exists, makeProjectDir, parentDirOf, ProjectCreateError } from './create.ts';
import { insertProject } from './registry.ts';
import { repinIfPinned } from '../sessions/move.ts';
import { isStrictlyUnder } from '../platform/paths.ts';
import { isUnderScratch, legacyScratchRoot, quickSessionsRoot } from './scratch.ts';
import { DEFAULT_LANGUAGE } from '@agent-hangar/shared';
import { msg, render, type Message } from '../i18n/message.ts';

/** 昇格の失敗。作る処理と同じ型にして、HTTP の側の扱いをそろえる。 */
export const PromoteError = ProjectCreateError;
export type PromoteError = ProjectCreateError;

export type PromoteDeps = {
  db: Db;
  deviceId: string;
  home: string;
  workspaceRoot: string;
  runAlive: (sessionId: string) => boolean;
  gitInit?: (dir: string) => void;
};

/**
 * reason は、ファイルを移さなかったか、移しきれなかったときの理由（日本語）である。
 * reasonMessage は同じ理由の、まだ言語を決めていない文で、経路が応答の言語で出すのに使う。
 */
export type PromoteResult = { projectId: string; moved: boolean; reason: string | null; reasonMessage: Message | null };

type Move = { moved: boolean; reason: Message | null };

/** 移した 1 件。copied は rename が使えずコピーで移したもので、巻き戻しても移動先に残る。 */
type Done = { name: string; copied: boolean };

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * 移動元の実体を求める。
 * cwd がクイックセッションの下にあっても、シンボリックリンクなら指す先は外かもしれない。
 * 実体がクイックセッションの下に無ければ、外のファイルを動かさないために断る。
 */
function resolveScratchDir(home: string, from: string): { real: string } | { reason: Message } {
  // ディレクトリは 2 つある（quick-sessions と前の scratch）。cwd がどちらの綴りの下にあるかで、実体を比べるディレクトリを決める。
  const root = [quickSessionsRoot(home), legacyScratchRoot(home)].find((r) => isStrictlyUnder(path.resolve(from), path.resolve(r))) ?? quickSessionsRoot(home);
  let realRoot: string;
  let real: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch (e) {
    return { reason: msg('project.promote.scratchUnverified', { reason: why(e) }) };
  }
  try {
    real = fs.realpathSync(from);
  } catch {
    return { reason: msg('project.promote.sourceMissing', { from }) };
  }
  if (!isStrictlyUnder(real, realRoot)) {
    return { reason: msg('project.promote.outsideScratch', { from, real }) };
  }
  return { real };
}

/**
 * 移したものを元に戻す。
 * 戻せなかったものは名前を返し、呼ぶ側が利用者に何がどこにあるかを伝える。
 * 巻き戻しでもファイルは消さない。コピーで移したものは移動先にも残す。
 */
function rollback(from: string, to: string, done: Done[]): string[] {
  const left: string[] = [];
  for (const m of [...done].reverse()) {
    const src = path.join(from, m.name);
    const dst = path.join(to, m.name);
    try {
      // 元に同じ名前が現れていれば、上書きになるので触らない。
      if (exists(src)) {
        left.push(m.name);
        continue;
      }
      if (m.copied) {
        fs.cpSync(dst, src, { recursive: true });
        left.push(m.name);
      } else {
        fs.renameSync(dst, src);
      }
    } catch {
      left.push(m.name);
    }
  }
  return left;
}

/**
 * クイックセッションのディレクトリの中身を移し、空になった元を消す。
 * 先に移動先の衝突を全部調べ、1 つでもぶつかれば何も移動しない。
 * 中身の移動は同じボリュームなので rename で足りる。
 * 途中で失敗したら移したものを戻し、生の例外は外へ出さずに理由の文にして返す。
 */
function moveContents(from: string, to: string): Move {
  let names: string[];
  try {
    // 名前順に移す。失敗したときにどこまで進んだかを追えるようにするためである。
    names = fs.readdirSync(from).sort();
  } catch (e) {
    return { moved: false, reason: msg('project.promote.unreadable', { from, reason: why(e) }) };
  }
  const clash = names.find((name) => exists(path.join(to, name)));
  if (clash) return { moved: false, reason: msg('project.promote.clash', { name: clash }) };

  const done: Done[] = [];
  for (const name of names) {
    const src = path.join(from, name);
    const dst = path.join(to, name);
    try {
      fs.renameSync(src, dst);
      done.push({ name, copied: false });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EXDEV') {
        // 別ボリュームなど rename が使えないときはコピーしてから消す。
        try {
          fs.cpSync(src, dst, { recursive: true });
          fs.rmSync(src, { recursive: true, force: true });
          done.push({ name, copied: true });
          continue;
        } catch (e2) {
          return { moved: false, reason: undoneReason(from, to, done, name, why(e2)) };
        }
      }
      return { moved: false, reason: undoneReason(from, to, done, name, why(e)) };
    }
  }
  try {
    // 空になったときだけ消える。何か残っていれば ENOTEMPTY で落ちるので、取りこぼしに気付ける。
    fs.rmdirSync(from);
  } catch (e) {
    return { moved: true, reason: msg('project.promote.sourceNotRemoved', { to, from, reason: why(e) }) };
  }
  return { moved: true, reason: null };
}

/** 移動の途中で止まったときの理由の文。巻き戻しを試みてから、何がどこにあるかを述べる。 */
function undoneReason(from: string, to: string, done: Done[], name: string, cause: string): Message {
  const left = rollback(from, to, done);
  // 場合ごとに 1 つの文にする。前半と後半をつなぐ作りは、言語で語順を変えられない。
  if (done.length === 0) return msg('project.promote.failedNothingMoved', { name, cause, from });
  if (left.length === 0) return msg('project.promote.failedRolledBack', { name, cause, from });
  return msg('project.promote.failedLeftBoth', { name, cause, left, to, from });
}

/**
 * クイックセッションをプロジェクトに昇格する。
 * 設計文書の手順 1 から 4 をこの順で行い、run が生きていればファイルは移動しない。
 */
export function promoteSession(
  deps: PromoteDeps,
  o: { sessionId: string; name: string; gitInit: boolean; moveFiles: boolean; parent?: string | null },
): PromoteResult {
  const s = deps.db.prepare('select id, cwd from sessions where id = ? and deleted_at is null').get(o.sessionId) as { id: string; cwd: string } | undefined;
  if (!s) throw new PromoteError(404, msg('session.error.notFound'));
  const name = checkDirName(o.name);
  if (!isUnderScratch(deps.home, s.cwd)) throw new PromoteError(400, msg('project.promote.notScratch'));

  // 1. ディレクトリを作り、必要なら git init。失敗したら作ったものを片付けて終える（create.ts）。
  // 作る場所は、呼び手が選んだ parent か、設定の作成場所である。どちらも無ければ断る（parentDirOf）。
  const dir = makeProjectDir(parentDirOf(deps.workspaceRoot, o.parent), name, o.gitInit, deps.gitInit);

  // 2. プロジェクトとこの端末のルート。3. セッションの紐づけ。
  let projectId = '';
  const write = deps.db.transaction(() => {
    projectId = insertProject(deps.db, deps.deviceId, name, dir);
    const row = deps.db.prepare('select * from sessions where id = ?').get(s.id) as Record<string, unknown>;
    upsertShared(deps.db, 'sessions', { ...row, project_id: projectId }, deps.deviceId);
    // 利用者が移したセッションなら、移した先も新しいプロジェクトにする。残すと合わせ直しが昇格の前の所属へ戻す。
    repinIfPinned(deps.db, deps.deviceId, s.id, projectId);
  });
  write();

  // 4. run がすべて終わっていればファイルを移す。生きていれば移さず、その旨を返す。
  const result = (moved: boolean, reason: Message | null): PromoteResult => ({ projectId, moved, reason: reason ? render(DEFAULT_LANGUAGE, reason) : null, reasonMessage: reason });
  if (!o.moveFiles) return result(false, null);
  if (deps.runAlive(s.id)) return result(false, msg('project.promote.claudeRunning'));
  const src = resolveScratchDir(deps.home, s.cwd);
  if ('reason' in src) return result(false, src.reason);
  const move = moveContents(src.real, dir);
  return result(move.moved, move.reason);
}
