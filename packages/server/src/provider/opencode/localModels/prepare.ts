import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LaunchPrepChoice, RamItem, RamLimitRefusal } from '@agent-hangar/shared';
import type { LaunchPrep } from '../../../runs/launchPrep.ts';
import { pickEvictions } from '../../../ram/evictions.ts';
import type { RamPort } from '../../../ram/link.ts';
import { RamLimitError } from '../../../ram/refusal.ts';
import { deviceOrigin } from './available.ts';
import { LmStudio, type LmModel } from './lmstudio.ts';
import { planLocalModels, type OwnedInstance, type Plan, type PlanAction, type WantedModel } from './plan.ts';

/**
 * 起動前に、会話が使うローカルのモデルを LM Studio に足りる長さで載せる（docs/design.md「起動前の準備」）。
 * 触るのはこの PC（127.0.0.1、localhost）の宛先だけである。LAN の LM Studio はほかの人の PC かもしれないので触らない。
 * LM Studio ではない宛先（`/api/v1/models` が 404、つながらない）は黙って飛ばす。起動後に落ちたときは live.ts の検出が検出する。
 * hangar が載せた instance は、ホームの opencode/local-models.json に、宛先と、使った hangar の会話と一緒に記録する。
 */

export type LocalModelsDeps = {
  /** hangar のホーム。記録のディレクトリ。 */
  home: string;
  /** 設定の長さ（opencodeLocalContext）。呼ばれた時点の値を読む。 */
  context: () => number;
  /** その hangar の会話がいま動いているか。動いている会話のモデルは外さない。 */
  isRunning: (hangarSessionId: string) => boolean;
  totalmem?: () => number;
  fetch?: typeof fetch;
  /** RAM の使用量と上限を見る口（ram/link.ts）。上限が入っているとき（snapshot の limitBytes）は、物理メモリの 8 割の代わりに上限で決める。渡さないか上限なしなら、今までどおり。 */
  ram?: () => RamPort | null;
  /** 記録のモデルを最後に使った時刻（IdleUnloadWatch.lastUsedAt）。外す順（古い順）に使う。 */
  lastUsedAt?: (e: Pick<LedgerEntry, 'origin' | 'instanceId'>) => number | null;
};

/**
 * 会話が使うモデル 1 つ。ref は `provider/model`、uses はそれを使う agent（'$session'、'$small' を含む）。
 * later は、会話の始まりには要らない（呼ばれたときに使う agent だけが使う）こと。計画（問いとメモリ）には入れるが、載せるのは起動の後にする。
 */
export type LocalModelUse = { ref: string; uses: string[]; later?: boolean };

/** 起動の後に回した載せ込み。runLater で走らせる。 */
export type LaterLoads = { origin: string; actions: PlanAction[] }[];

export type PrepareInput = {
  hangarSessionId: string;
  uses: LocalModelUse[];
  /** opencode のプロバイダーの baseURL。 */
  providers: { id: string; baseURL: string | null }[];
  /** opencode の limit.context を ref で引く。 */
  limits: ReadonlyMap<string, number>;
  choice: LaunchPrepChoice;
  prep: Pick<LaunchPrep, 'step' | 'ask' | 'signal' | 'throwIfCancelled'>;
  /** 使うモデルが短く載っていれば、手で載せたものでも載せ直す（plan.ts の reloadShort）。 */
  reloadShort?: boolean;
};

/** 載せてよいメモリの割合。モデルの重みのほかに KV キャッシュと OS の分が要る。 */
const MEMORY_SHARE = 0.8;

export type LedgerEntry = { origin: string; instanceId: string; model: string; sessions: string[] };

export const ledgerPath = (home: string): string => path.join(home, 'opencode', 'local-models.json');

export function readLedger(home: string): LedgerEntry[] {
  try {
    const j = JSON.parse(fs.readFileSync(ledgerPath(home), 'utf8')) as { entries?: unknown };
    return Array.isArray(j.entries) ? j.entries.filter((e): e is LedgerEntry => !!e && typeof e === 'object' && typeof (e as LedgerEntry).origin === 'string' && typeof (e as LedgerEntry).instanceId === 'string' && Array.isArray((e as LedgerEntry).sessions)) : [];
  } catch {
    return [];
  }
}

export function writeLedger(home: string, entries: LedgerEntry[]): void {
  const file = ledgerPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ entries }, null, 2)}\n`);
}

/** ref の最初の / で割る。 */
const split = (ref: string): { provider: string; model: string } | null => {
  const i = ref.indexOf('/');
  return i > 0 && i < ref.length - 1 ? { provider: ref.slice(0, i), model: ref.slice(i + 1) } : null;
};

/**
 * 計画を立て、会話の始まりに要るモデルをいま載せる。later の使い手だけのモデルの載せ込みは返し、呼び手が起動の後に runLater で走らせる。
 * 計画は全部のモデルで立てるので、合わせてメモリに収まらないときの問い（memory）は、これまでどおり起動前に出る。
 */
export async function prepareLocalModels(deps: LocalModelsDeps, input: PrepareInput): Promise<LaterLoads> {
  if (input.choice.skip) return [];
  const byOrigin = new Map<string, WantedModel[]>();
  const refs = new Map<string, string>();
  const now = new Set<string>();
  for (const u of input.uses) {
    const r = split(u.ref);
    const origin = r ? deviceOrigin(input.providers.find((p) => p.id === r.provider)?.baseURL ?? null) : null;
    if (!r || !origin) continue;
    const list = byOrigin.get(origin) ?? [];
    list.push({ model: r.model, uses: u.uses, limit: input.limits.get(u.ref) ?? null, ...(u.later ? { later: true } : {}) });
    refs.set(r.model, u.ref);
    if (!u.later) now.add(`${origin} ${r.model}`);
    byOrigin.set(origin, list);
  }
  const later: LaterLoads = [];
  for (const [origin, wanted] of byOrigin) {
    const actions = await prepareAt(deps, input, origin, wanted, refs, (m) => now.has(`${origin} ${m}`));
    if (actions.length) later.push({ origin, actions });
  }
  return later;
}

/** 起動の後に回した載せ込みを走らせる。画面には出さず、失敗しても投げない（呼ばれた agent は LM Studio の読み込みで動く）。 */
export async function runLater(deps: LocalModelsDeps, hangarSessionId: string, later: LaterLoads): Promise<void> {
  const quiet: PrepareInput['prep'] = {
    step: () => ({ update: () => undefined, done: () => undefined, skip: () => undefined, fail: () => undefined }),
    ask: () => { throw new Error('no questions after launch'); },
    signal: new AbortController().signal,
    throwIfCancelled: () => undefined,
  };
  for (const { origin, actions } of later) {
    const lm = new LmStudio(origin, { fetch: deps.fetch });
    for (const a of actions) {
      try {
        const entries = await run(lm, { prep: quiet, hangarSessionId }, origin, a, readLedger(deps.home));
        writeLedger(deps.home, entries);
      } catch {
        // 載せられなくても会話は動く。次のモデルは試す。
      }
    }
  }
}

async function prepareAt(deps: LocalModelsDeps, input: PrepareInput, origin: string, wanted: WantedModel[], refs: ReadonlyMap<string, string>, isNow: (model: string) => boolean): Promise<PlanAction[]> {
  const lm = new LmStudio(origin, { fetch: deps.fetch });
  const models = await lm.list(input.prep.signal);
  input.prep.throwIfCancelled();
  if (!models) return [];
  const ledger = pruneLedger(readLedger(deps.home), origin, models);
  const owned = new Map<string, OwnedInstance>(ledger.filter((e) => e.origin === origin).map((e) => [e.instanceId, { protected: e.sessions.some((s) => s !== input.hangarSessionId && deps.isRunning(s)), lastUsedAt: deps.lastUsedAt?.(e) ?? null }]));
  // RAM の上限があれば、LM Studio 以外（翻訳、音声、エンジン）の分を引いた残りを LM Studio の枠にする。無ければ今までどおり物理メモリの 8 割。
  const port = deps.ram?.() ?? null;
  const snap = port ? await port.snapshot().catch(() => null) : null;
  const limit = snap?.limitBytes ?? null;
  const othersBytes = limit !== null && snap ? snap.items.filter((i) => i.kind !== 'lmstudio').reduce((n, i) => n + i.bytes, 0) : 0;
  const plan = planLocalModels({
    wanted, models, owned, choice: input.choice, reloadShort: input.reloadShort,
    context: deps.context(),
    memLimitBytes: limit !== null ? Math.max(0, limit - othersBytes) : (deps.totalmem ?? os.totalmem)() * MEMORY_SHARE,
  });
  // 計画は LM Studio の名前で考える。勧めるモデルは、答えにそのまま入れられるよう opencode の指定に直す。
  if (plan.ask) input.prep.ask(plan.ask.kind === 'memory' ? { ...plan.ask, suggestRef: refs.get(plan.ask.suggest) ?? plan.ask.suggest } : plan.ask);
  // 上限があるときは、LM Studio だけで決めた外し方を捨て、全項目を古い順に 1 回で選び直す。
  const actions = port && snap && limit !== null && !plan.ask ? await fitWithinLimit(port, snap.items, limit, plan.actions, models, input.choice) : plan.actions;
  let entries = ledger;
  const save = () => { writeLedger(deps.home, entries); };
  // 足りていたもののうち hangar が載せたものは、この会話も使うと記録する（ほかの会話の起動で外されないため）。
  for (const w of wanted) {
    for (const x of models.find((m) => m.key === w.model)?.instances ?? []) {
      entries = entries.map((e) => (e.origin === origin && e.instanceId === x.id && !e.sessions.includes(input.hangarSessionId) ? { ...e, sessions: [...e.sessions, input.hangarSessionId] } : e));
    }
  }
  // 外すのは今やる（場所を空ける）。載せるのは、会話の始まりに要るものだけ今やり、残りは返す。
  const deferred = actions.filter((a) => a.kind !== 'unload' && !isNow(a.model));
  try {
    for (const a of actions) if (!deferred.includes(a)) entries = await run(lm, input, origin, a, entries);
  } finally {
    save();
  }
  return deferred;
}

/**
 * 上限があるとき、載せる分（needBytes）を足して上限に収まるよう、snapshot の全項目（LM Studio、翻訳、音声）から、
 * hangar のもので使用中でないものを、最後に使ったのが古い順に 1 回で選ぶ（ram/evictions.ts の pickEvictions）。
 * 選ばれた LM Studio のインスタンスは unload の計画として返し、それ以外は RamPort.stop で止める。
 * 計画が LM Studio だけで決めた unload は、利用者が外してよいと答えたもの以外は捨てる（二重に外さないため）。
 * 足りなければ何も外さず何も止めず、RamLimitError（断り）を投げる。
 */
async function fitWithinLimit(port: RamPort, items: RamItem[], limit: number, planned: PlanAction[], models: LmModel[], choice: LaunchPrepChoice): Promise<PlanAction[]> {
  const loads = planned.filter((a): a is Extract<PlanAction, { kind: 'load' | 'reload' }> => a.kind !== 'unload');
  if (!loads.length) return planned;
  const answered = new Set(choice.unload ?? []);
  const kept = planned.filter((a) => a.kind !== 'unload' || answered.has(a.instanceId));
  // 外す（載せ直す）instance は、すでに空く分として項目から引き、載せ直す分は必要量に入れる。
  const leaving = new Set(kept.flatMap((a) => (a.kind === 'load' ? [] : [`lmstudio:${a.instanceId}`])));
  const rest = items.filter((i) => !leaving.has(i.id));
  const needBytes = loads.reduce((n, a) => n + (models.find((m) => m.key === a.model)?.sizeBytes ?? 0), 0);
  const refusal = (): RamLimitRefusal => ({
    code: 'ram-limit', limitBytes: limit, totalBytes: items.reduce((n, i) => n + i.bytes, 0), needBytes,
    ...(loads[0] ? { model: loads[0].model } : {}),
  });
  const pick = pickEvictions(rest, { limitBytes: limit, needBytes });
  if ('refuse' in pick) throw new RamLimitError(refusal());
  const here = new Set(models.flatMap((m) => m.instances.map((x) => x.id)));
  const unloads: PlanAction[] = [];
  for (const it of pick.evict) {
    const id = it.kind === 'lmstudio' ? it.id.slice('lmstudio:'.length) : null;
    if (id !== null && here.has(id)) { unloads.push({ kind: 'unload', model: it.name, instanceId: id }); continue; }
    if (!(await port.stop(it.id)).ok) throw new RamLimitError(refusal());
  }
  return [...unloads, ...kept];
}

/** 記録のうち、その宛先で今は載っていないもの（利用者が外した、LM Studio を再起動た）を捨てる。 */
function pruneLedger(entries: LedgerEntry[], origin: string, models: LmModel[]): LedgerEntry[] {
  const live = new Set(models.flatMap((m) => m.instances.map((x) => x.id)));
  return entries.filter((e) => e.origin !== origin || live.has(e.instanceId));
}

async function run(lm: LmStudio, input: Pick<PrepareInput, 'prep' | 'hangarSessionId'>, origin: string, a: PlanAction, entries: LedgerEntry[]): Promise<LedgerEntry[]> {
  input.prep.throwIfCancelled();
  const step = input.prep.step('local-model', a.model, a.kind);
  if (a.kind !== 'unload') step.update({ toContext: a.to, fromContext: a.kind === 'reload' ? a.from : null });
  try {
    let next = entries;
    if (a.kind !== 'load') {
      await lm.unload(a.instanceId, input.prep.signal);
      next = next.filter((e) => !(e.origin === origin && e.instanceId === a.instanceId));
    }
    if (a.kind !== 'unload') {
      const id = await lm.load(a.model, a.to, input.prep.signal);
      next = [...next.filter((e) => !(e.origin === origin && e.instanceId === id)), { origin, instanceId: id, model: a.model, sessions: [input.hangarSessionId] }];
    }
    step.done();
    return next;
  } catch (e) {
    step.fail(e instanceof Error ? e.message : String(e));
    input.prep.throwIfCancelled();
    throw e;
  }
}
