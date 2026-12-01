// README に載せる画面の画像を撮るスクリプトの入口。
//   node --import tsx scripts/readme-shots/run.ts [--only hero,search [--solo]] [--hold] [--keep]
//   ... --stale [--shoot]      古い場面を一覧にして終わる（--shoot を付けると、その古い場面だけを撮る）
//   ... --record-only          撮らずに、docs/images/shots.json の行を今の HEAD で書く（--only で場面を選べる）
// scenes/<名前>.ts を全部読み、サンプルの HOME を作り、偽の claude で動かしたサーバを 4177 以外のポートで起動して、Playwright で撮る。
// 出力は docs/images/（motion は <名前>.webp、still は <名前>.png）。場面の足し方は README.md。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CONTEXT_SIZE, CONTEXT_TOKENS, PAST, PROJECTS } from './data.mjs';
import { api, type Env, prepare, requireBuilt, requireTools, startServer, teardown, waitHealthy } from './env.ts';
import type { ApiMock, LiveScript, PastSession, Project, Scene, Seed } from './kit.ts';
import { type Ids, OUT, shoot } from './stage.ts';
import { printStale, readShots, recordShot, staleScenes } from './stale.ts';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const only = (() => { const i = args.indexOf('--only'); return i >= 0 ? new Set(args[i + 1]!.split(',')) : null; })();

type SessionRow = { id: string; providerSessionId: string };

async function loadScenes(): Promise<Scene[]> {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'scenes');
  // --solo は --only の場面だけを読み、ほかの場面の setup も走らせない（作りかけの場面に引きずられずに試すため）。
  const files = fs.readdirSync(dir).filter((f) => /^[^_.][^.]*\.ts$/.test(f))
    .filter((f) => !(flag('--solo') && only) || only.has(f.replace(/\.ts$/, ''))).sort();
  const scenes: Scene[] = [];
  for (const f of files) {
    const mod = (await import(pathToFileURL(path.join(dir, f)).href)) as { default?: Scene };
    const s = mod.default;
    if (!s) throw new Error(`scenes/${f} が default で場面を export していません`);
    if (s.name !== f.replace(/\.ts$/, '')) throw new Error(`scenes/${f} の name が "${s.name}" です。ファイル名と同じにしてください`);
    scenes.push(s);
  }
  if (only) for (const n of only) if (!scenes.some((s) => s.name === n)) throw new Error(`場面 "${n}" がありません（あるもの: ${scenes.map((s) => s.name).join(', ')}）`);
  return scenes;
}

/** 全場面の setup を呼んで、サンプルのデータを集める。 */
function collect(scenes: Scene[]): { projects: Project[]; past: PastSession[]; live: Record<string, LiveScript>; mocks: ApiMock[] } {
  const projects: Project[] = [...PROJECTS];
  const past: PastSession[] = [...(PAST as PastSession[])];
  const live: Record<string, LiveScript> = {};
  const mocks: ApiMock[] = [];
  for (const s of scenes) {
    const seed: Seed = {
      project: (p) => { if (projects.some((q) => q.dir === p.dir)) throw new Error(`${s.name}: プロジェクト ${p.dir} が重なります`); projects.push(p); },
      past: (x) => { if (past.some((q) => q.title === x.title)) throw new Error(`${s.name}: 過去の会話 "${x.title}" が重なります`); past.push(x); },
      live: (key, sc) => {
        if (live[key]) throw new Error(`${s.name}: live の key ${key} が重なります`);
        if (Object.values(live).some((q) => q.name === sc.name)) throw new Error(`${s.name}: live の name "${sc.name}" が重なります`);
        live[key] = sc;
      },
      mock: (m) => { mocks.push(m); },
    };
    s.setup?.(seed);
  }
  return { projects, past, live, mocks };
}

function pausedReturn(): { returnOn: string; returnTime: string } {
  const d = new Date(Date.now() + 3 * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { returnOn: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, returnTime: '10:00' };
}

async function populate(e: Env, data: ReturnType<typeof collect>): Promise<Ids> {
  const projectIds: Record<string, string> = {};
  for (const p of data.projects) {
    const dto = await api<{ id: string }>(e, 'POST', '/projects', { kind: 'dir', path: e.cwdOf[p.dir], name: p.name });
    projectIds[p.dir] = dto.id;
  }
  // 過去の会話が索引に入るのを待つ。
  const t0 = Date.now();
  let ids = new Map<string, string>();
  for (;;) {
    const rows = await api<SessionRow[]>(e, 'GET', '/sessions');
    const have = new Map(rows.map((r) => [r.providerSessionId, r.id]));
    if (e.pastIds.every((id) => have.has(id))) { ids = have; break; }
    if (Date.now() - t0 > 60_000) throw new Error('過去の会話が索引に入りません');
    await new Promise((r) => setTimeout(r, 500));
  }
  const pastIds: Record<string, string> = {};
  for (const [i, s] of data.past.entries()) {
    const id = ids.get(e.pastIds[i]!)!;
    pastIds[s.title] = id;
    const ctx = CONTEXT_TOKENS[s.title as keyof typeof CONTEXT_TOKENS];
    if (ctx !== undefined) {
      // 文脈の量の輪を出すため、statusline が到着したことにする（量はサンプルの値、コンテキストウィンドウは 100 万）。
      await api(e, 'POST', '/ingest/statusline', { session_id: e.pastIds[i], model: { id: 'claude-sonnet-5-5[1m]' }, context_window: { context_window_size: CONTEXT_SIZE, current_usage: { input_tokens: ctx } } });
    }
    if (!s.state) continue;
    // Paused は日付と時刻の両方が要る（2026-12-01）。撮る日から 3 日後の朝 10 時にする。
    await api(e, 'PUT', `/sessions/${id}/state`, { status: s.state, ...(s.note ? { note: s.note } : {}), ...(s.state === 'paused' ? pausedReturn() : {}) });
  }
  const live: Record<string, string> = {};
  for (const [key, sc] of Object.entries(data.live)) {
    const run = await api<{ id?: string; sessionId?: string }>(e, 'POST', '/runs', { projectId: projectIds[sc.project], name: sc.name });
    live[key] = run.sessionId ?? run.id ?? '';
  }
  return { projectIds, live, pastIds };
}

async function main(): Promise<void> {
  let pick: Set<string> | null = only;
  const scenes = await loadScenes();
  if (flag('--record-only')) {
    for (const s of scenes.filter((x) => !pick || pick.has(x.name))) { recordShot(s, { assumeClean: true }); console.log(`記録: ${s.name}`); }
    return process.exit(0);
  }
  if (flag('--stale')) {
    const stale = staleScenes(scenes.filter((x) => !pick || pick.has(x.name)), readShots());
    printStale(stale, scenes.length);
    if (!flag('--shoot') || !stale.length) return process.exit(0);
    pick = new Set(stale.map((s) => s.name));
    console.log(`古い場面を撮ります: ${[...pick].join(', ')}`);
  }
  requireBuilt();
  const tools = requireTools();
  // 場面ごとに環境を作り直す。共通のサンプルに、その場面の setup の分だけを足す。
  // 全場面の setup を 1 つの環境に入れると、ほかの場面の生きた会話まで「実行中」に並んでしまうため。
  let e: Awaited<ReturnType<typeof prepare>> | null = null;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => { void (e ? teardown(e, tools, flag('--keep')) : Promise.resolve()).finally(() => process.exit(130)); });
  }
  fs.mkdirSync(OUT, { recursive: true });
  let code = 0;
  for (const scene of scenes.filter((s) => !pick || pick.has(s.name))) {
    const data = collect([scene]);
    e = await prepare(tools, data);
    console.log(`撮影用の環境: ${e.root}（ポート ${e.port}、場面 ${scene.name}）`);
    try {
      startServer(e);
      await waitHealthy(e);
      const ids = await populate(e, data);
      if (flag('--hold')) {
        console.log(`開く: ${e.base}/?t=${e.token}\nCtrl+C で止めます。`);
        await new Promise(() => {});
      }
      await shoot(e, ids, tools, [scene], data.mocks);
      recordShot(scene);
    } catch (err) {
      console.error(err);
      code = 1;
    } finally {
      await teardown(e, tools, flag('--keep'));
      e = null;
    }
  }
  process.exit(code);
}

void main();
