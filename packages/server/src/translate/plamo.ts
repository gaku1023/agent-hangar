import { execFile, execFileSync, spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { RamLimitRefusal } from '@agent-hangar/shared';
import { findInDirs, knownDirs, splitPathEnv } from '../platform/exec.ts';
import { RamLimitError } from '../ram/refusal.ts';

/** サーバを起動した直後の大きさの見積もり（2B の 4bit で 2.6GB 前後）。上限があるとき、起動の前に空ける量に使う。 */
export const TRANSLATE_START_ESTIMATE_BYTES = Math.round(2.6 * 1024 ** 3);

/**
 * AI の英語の返答と思考を、表示する側で日本語にする翻訳の口。PFN の `plamo-translate`（PLaMo 翻訳の CLI）を使う。
 *
 * - `plamo-translate server` は MCP のサーバ（streamable-http）で、`plamo-translate` というツールを 1 つ持つ。
 *   待ち受けのポートはモデルを載せ終えてから決まり、一時フォルダの `plamo-translate-config.json` に書かれる。
 *   hangar はそのファイルからポートを読み、MCP のツールを呼ぶ。
 * - 利用者が自分で起動したサーバがすでに居れば、それを使い、止めない。
 *   居なければ hangar が起動し、しばらく使わなければ（IDLE_STOP_MS）止める。止めないとモデルがメモリに残る（2B の 4bit で 2.1GB 前後から、訳した文の長さに応じて増える）。
 * - hangar が起動したサーバの PID は、設定ファイルと同じ一時フォルダの記録（OWNER_FILE）に書き、hangar 同士で共有する。
 *   前の hangar が止め損ねたサーバ（終了処理の途中で起動した、SIGTERM で終わらなかった）は、記録の PID と一致すれば引き継いで止める（#928）。
 * - サーバの MLX は訳し終えた後も GPU のバッファを大きさごとに持ち続け、長さの違う文を訳すたびに使用メモリが積み上がる（#928 の実測）。
 *   hangar が起動したサーバは、使用メモリが MEMORY_CAP_BYTES を超えたら訳していない間に止め、次の翻訳で起動し直す。
 *   長い文は区切って送り（CHUNK_MAX_CHARS）、1 回の翻訳で一気に増える分を抑える。
 * - 翻訳は 1 本ずつ順に回す。サーバは 1 本のモデルで順に訳すので、並べて投げても速くならない。
 * - Windows は plamo-translate が動かない（WSL だけ）ので、使えないものとして扱う。
 */

/** 使わない時間がこれを超えたら、hangar が起動したサーバを止める。 */
export const IDLE_STOP_MS = 10 * 60_000;
/** 起動してから応答するまで待つ上限。初回はモデル（5.8GB）を落とすので長く取る。 */
export const START_TIMEOUT_MS = 20 * 60_000;
/** 起動を待つ間の見回りの間隔。 */
const START_POLL_MS = 1000;
/** 1 回の翻訳の上限。長い返答でも数十秒で終わる。 */
export const CALL_TIMEOUT_MS = 120_000;
/** 居るかの確かめの上限。 */
const PROBE_TIMEOUT_MS = 3000;
/** SIGTERM を送ってから SIGKILL に切り替えるまで。応答の途中のサーバは SIGTERM で終わらないことがある。 */
export const KILL_GRACE_MS = 5000;
/**
 * 1 回に送る文の長さの上限（文字数）。1 回の翻訳で増える使用メモリは、入力が長いほど大きい。
 * 実測（PLaMo 3 Translate 2B、4bit、Apple Silicon）：起動直後のサーバに 1 回だけ訳させて、2,700 字で 2.4GB から 6.8GB、8,190 字で 9.7GB、16,000 字で 16GB。
 */
export const CHUNK_MAX_CHARS = 1500;
/** hangar が起動したサーバの記録。plamo-translate の設定ファイルと同じフォルダに置き、同じ利用者の hangar 同士で共有する。 */
export const OWNER_FILE = 'agent-hangar-plamo-server.json';
/**
 * hangar が起動したサーバの使用メモリの上限。超えたら、訳していない間に止める（次の翻訳で起動し直す。モデルの読み込みは約 3 秒）。
 * サーバの MLX は使い終えたバッファを大きさごとに持ち続けるので、長さの違う文を訳すたびに積み上がる（約 600 字の文 4 つで 2.1GB から 6.2GB。#928 の実測）。
 */
export const MEMORY_CAP_BYTES = 6 * 1024 ** 3;

export type PlamoProc = { pid: number; exited: Promise<void>; kill(): void };

export type PlamoDeps = {
  platform: NodeJS.Platform;
  /** plamo-translate の場所。無ければ null。 */
  find(): string | null;
  /** 起動の直前の用意（Windows の空いているポート）。 */
  prepare?(): Promise<void>;
  /** 起動中に終わったとき、条件を変えて（Windows の CPU だけ）もう一度起動するなら true。 */
  fallback?(): boolean;
  /** `plamo-translate server` を起動する。 */
  spawn(bin: string): PlamoProc;
  /** 一時フォルダの設定ファイルに書かれたポート。無ければ null。 */
  readPort(): number | null;
  /** hangar が起動したサーバの記録（PID）。無ければ null。 */
  readOwner(): number | null;
  /** 記録を書く。null は消す。 */
  writeOwner(pid: number | null): void;
  /** その PID が plamo-translate のサーバとして動いているか（PID の使い回しを除く）。 */
  isServer(pid: number): boolean;
  /** 前の hangar が起動したサーバを、止められる形で引き継ぐ。 */
  adopt(pid: number): PlamoProc;
  /** そのポートに plamo-translate のツールを持つサーバが居るか。 */
  probe(port: number): Promise<boolean>;
  /** 英語を日本語に訳す。 */
  call(port: number, text: string): Promise<string>;
  now(): number;
  sleep(ms: number): Promise<void>;
  log?(msg: string): void;
  /** その PID の使用メモリ（バイト、macOS の footprint）。測れなければ null。無ければ測らない。 */
  footprint?(pid: number): Promise<number | null>;
};

export class PlamoUnavailableError extends Error {
  constructor() {
    super('plamo-translate is not installed');
    this.name = 'PlamoUnavailableError';
  }
}

/** hangar の終わり（stop）のあとに頼まれた。サーバは起動しない。 */
export class PlamoClosedError extends Error {
  constructor() {
    super('translation is closed');
    this.name = 'PlamoClosedError';
  }
}

/** 区切った文の 1 つ。sep は、訳をつなぐときに次の訳との間に入れる文字列。 */
export type TranslateChunk = { text: string; sep: string };

/**
 * 長い文を、1 回に送る長さ（max）以下に区切る。空の行で段落に分け（コードの囲みの中では分けない）、段落を max までまとめる。
 * max を超える段落は文の終わりで分け、それでも長い文は max で切る。段落の間は空の行で、段落の中の区切りは何も挟まずにつなぐ（訳は日本語なので）。
 */
export function splitForTranslate(text: string, max: number = CHUNK_MAX_CHARS): TranslateChunk[] {
  if (text.length <= max) return [{ text, sep: '' }];
  const paras: string[] = [];
  let cur: string[] = [];
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (!fence && line.trim() === '') { if (cur.length) paras.push(cur.join('\n')); cur = []; continue; }
    cur.push(line);
  }
  if (cur.length) paras.push(cur.join('\n'));
  const out: TranslateChunk[] = [];
  let group = '';
  const flush = (): void => { if (group) { out.push({ text: group, sep: '\n\n' }); group = ''; } };
  for (const para of paras) {
    if (para.length > max) {
      flush();
      const pieces = splitLong(para, max);
      pieces.forEach((piece, i) => out.push({ text: piece, sep: i === pieces.length - 1 ? '\n\n' : '' }));
      continue;
    }
    if (group && group.length + 2 + para.length > max) flush();
    group = group ? `${group}\n\n${para}` : para;
  }
  flush();
  const last = out[out.length - 1];
  if (last) last.sep = '';
  return out;
}

/** 1 つの段落を文の終わりで max 以下に分ける。文の終わりの後の空白は捨てる。1 文が max を超えれば max で切る。 */
function splitLong(para: string, max: number): string[] {
  const sentences = para.match(/[^]*?[.!?。！？](?=\s|$)\s*|[^]+$/g) ?? [para];
  const out: string[] = [];
  let cur = '';
  const push = (s: string): void => { const t = s.trim(); if (t) out.push(t); };
  for (const sentence of sentences) {
    if (cur && (cur + sentence).trimEnd().length > max) { push(cur); cur = ''; }
    cur += sentence;
    while (cur.trimEnd().length > max) { out.push(cur.slice(0, max)); cur = cur.slice(max); }
  }
  push(cur);
  return out;
}

export class PlamoTranslator {
  private port: number | null = null;
  /** hangar が起動したサーバ。利用者が起動したものは持たない（止めない）。 */
  private owned: PlamoProc | null = null;
  private starting: Promise<number> | null = null;
  /** 待っている翻訳。新しく頼まれたものから訳す（後入れ先出し）。 */
  private readonly waiting: { text: string; resolve(out: string): void; reject(e: unknown): void }[] = [];
  private working = false;
  private lastUsed = 0;
  private timer: NodeJS.Timeout | null = null;
  /** hangar の終わり（stop）を過ぎた。以後はサーバを起動しない。 */
  private closed = false;

  /**
   * guard は、サーバを起動する前に RAM の上限を確かめる関門（boot/ram.ts の ramGuard）。
   * 収まるよう使用中でない hangar のものを止めて null を返すか、収まらなければ断りの型を返す（断られたら起動せず RamLimitError を投げる）。
   */
  constructor(private readonly deps: PlamoDeps, private readonly enabled: () => boolean = () => true, private readonly guard?: () => Promise<RamLimitRefusal | null>) {}

  available(): boolean {
    return this.deps.find() !== null;
  }

  /**
   * 英語を日本語に訳す。1 本ずつ回し、待っているものは新しく頼まれたものから訳す。
   * 画面は会話を上から順に描いて頼むので、いちばん下（最新）の返答が最後に頼まれる。古い順に訳すと、見ている最新の返答が最後まで英語のまま残る。
   * サーバが落ちていたら 1 度だけ再起動してやり直す。
   */
  translate(text: string): Promise<string> {
    if (this.closed) return Promise.reject(new PlamoClosedError());
    return new Promise<string>((resolve, reject) => {
      this.waiting.push({ text, resolve, reject });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (let job = this.waiting.pop(); job; job = this.waiting.pop()) {
        try {
          job.resolve(await this.run(job.text));
        } catch (e) {
          job.reject(e);
        }
      }
    } finally {
      this.working = false;
    }
  }

  /** 長い文は区切って順に訳し、つなぐ。 */
  private async run(text: string): Promise<string> {
    let out = '';
    for (const chunk of splitForTranslate(text)) out += (await this.runOne(chunk.text)) + chunk.sep;
    return out;
  }

  private async runOne(text: string): Promise<string> {
    this.lastUsed = this.deps.now();
    for (let attempt = 0; ; attempt++) {
      const port = await this.ensure();
      try {
        const out = await this.deps.call(port, text);
        this.lastUsed = this.deps.now();
        await this.trimMemory().catch((e: unknown) => { this.deps.log?.(`translate: memory check failed (${(e as Error).message})`); });
        return out;
      } catch (e) {
        this.port = null;
        if (attempt >= 1) throw e;
        this.deps.log?.(`translate: call failed, retrying (${(e as Error).message})`);
      }
    }
  }

  private async ensure(): Promise<number> {
    if (this.closed) throw new PlamoClosedError();
    if (this.port !== null && await this.deps.probe(this.port)) return this.port;
    this.port = null;
    const known = this.deps.readPort();
    if (known !== null && await this.deps.probe(known)) {
      this.adoptLeftover();
      return (this.port = known);
    }
    if (!this.starting) this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async start(): Promise<number> {
    const bin = this.deps.find();
    if (!bin) throw new PlamoUnavailableError();
    // 前に起動したものが残っていれば止めてから起動する（応答しなくなったサーバ）。
    this.stopOwned();
    const refusal = this.guard ? await this.guard() : null;
    if (refusal) throw new RamLimitError(refusal);
    if (this.deps.prepare) {
      await this.deps.prepare();
      if (this.closed) throw new PlamoClosedError();
    }
    const proc = this.deps.spawn(bin);
    this.owned = proc;
    this.deps.writeOwner(proc.pid);
    let gone = false;
    void proc.exited.then(() => {
      gone = true;
      if (this.owned === proc) { this.owned = null; this.port = null; }
    });
    const until = this.deps.now() + START_TIMEOUT_MS;
    while (this.deps.now() < until) {
      if (gone) {
        if (!this.closed && this.deps.fallback?.()) return this.start();
        throw new Error('plamo-translate server exited while starting');
      }
      // 起動を待つ間に hangar が終わった。サーバは stop() が止めている。
      if (this.closed) throw new PlamoClosedError();
      const port = this.deps.readPort();
      if (port !== null && await this.deps.probe(port)) {
        this.deps.log?.(`translate: plamo-translate server is ready on ${port}`);
        return (this.port = port);
      }
      await this.deps.sleep(START_POLL_MS);
    }
    this.stopOwned();
    throw new Error('plamo-translate server did not become ready');
  }

  /**
   * 前の hangar が起動して残ったサーバを引き継ぐ。記録の PID が plamo-translate のサーバとして動いていれば、自分が起動したものとして扱い、
   * 使わない時間を引き継いだ時刻から数える。動いていなければ（終わった、PID が使い回された）記録を消す。
   */
  private adoptLeftover(): void {
    if (this.owned || this.starting) return;
    const pid = this.deps.readOwner();
    if (pid === null) return;
    if (!this.deps.isServer(pid)) { this.deps.writeOwner(null); return; }
    this.deps.log?.(`translate: taking over plamo-translate server ${pid} left by an earlier hangar`);
    this.owned = this.deps.adopt(pid);
    this.lastUsed = this.deps.now();
  }

  /** 見回り。前の hangar が残したサーバを引き継ぎ、使わない時間が長いか、設定が切なら、hangar が起動したサーバを止める。 */
  tick(): void {
    if (this.closed) return;
    this.adoptLeftover();
    if (!this.owned || this.starting || this.working) return;
    if (!this.enabled() || this.deps.now() - this.lastUsed > IDLE_STOP_MS) {
      this.deps.log?.('translate: stopping idle plamo-translate server');
      this.stopOwned();
      return;
    }
    void this.trimWhileIdle();
  }

  /** 訳していない間に使用メモリを測る。測る間は翻訳を待たせ、終わったら待っているものを訳す。 */
  private async trimWhileIdle(): Promise<void> {
    if (this.working || !this.deps.footprint) return;
    this.working = true;
    try {
      await this.trimMemory();
    } catch (e) {
      this.deps.log?.(`translate: memory check failed (${(e as Error).message})`);
    } finally {
      this.working = false;
      if (this.waiting.length) void this.drain();
    }
  }

  /** hangar が起動したサーバの使用メモリが上限を超えていたら止め、終わるのを待つ（待たないと、終わりかけのサーバに次の翻訳を送る）。 */
  private async trimMemory(): Promise<void> {
    const p = this.owned;
    if (!p || !this.deps.footprint) return;
    const bytes = await this.deps.footprint(p.pid);
    if (bytes === null || bytes <= MEMORY_CAP_BYTES || this.owned !== p) return;
    this.deps.log?.(`translate: restarting plamo-translate server, it uses ${(bytes / 1024 ** 3).toFixed(1)} GB`);
    this.stopOwned();
    const until = this.deps.now() + KILL_GRACE_MS + 2000;
    while (this.deps.isServer(p.pid) && this.deps.now() < until) await this.deps.sleep(200);
  }

  startWatch(everyMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), everyMs);
    this.timer.unref?.();
  }

  /** RAM の項目の元。hangar が起動したサーバが居れば、その pid と最後に使った時刻、使用中（起動中、訳している、待ちがある）かを返す。 */
  ramInfo(): { pid: number; lastUsedAt: number | null; busy: boolean } | null {
    if (!this.owned) return null;
    return { pid: this.owned.pid, lastUsedAt: this.lastUsed > 0 ? this.lastUsed : null, busy: this.starting !== null || this.working || this.waiting.length > 0 };
  }

  /** RAM の手動の停止。使用中なら止めず false。 */
  stopForRam(): boolean {
    if (!this.owned || this.starting || this.working || this.waiting.length > 0) return false;
    this.deps.log?.('translate: stopping plamo-translate server for RAM');
    this.stopOwned();
    return true;
  }

  /** hangar の終わり。見回りを止め、hangar が起動したサーバを止める。 */
  stop(): void {
    this.closed = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.stopOwned();
  }

  private stopOwned(): void {
    const p = this.owned;
    if (!p) return;
    this.owned = null;
    this.port = null;
    p.kill();
    if (this.deps.readOwner() === p.pid) this.deps.writeOwner(null);
  }
}

/**
 * 起動したサーバをまとまり（Python とその下の子）ごと止める。detached で起動したので、まとまりの番号は PID と同じである。
 * 応答の途中のサーバは SIGTERM で終わらないことがあるので、KILL_GRACE_MS 後にまだ居れば SIGKILL を送る。
 * hangar がその前に終われば SIGKILL は送られないが、記録が残るので次の hangar が引き継いで止める。
 */
function killGroup(pid: number): void {
  if (pid <= 0) return;
  const send = (sig: NodeJS.Signals): boolean => {
    try { process.kill(-pid, sig); return true; } catch { try { process.kill(pid, sig); return true; } catch { return false; } }
  };
  if (!send('SIGTERM')) return;
  const t = setTimeout(() => {
    try { process.kill(pid, 0); } catch { return; }
    send('SIGKILL');
  }, KILL_GRACE_MS);
  t.unref();
}

/** footprint の要約の行（`Footprint: 8690 MB (…)`）から使用メモリをバイトで読む。読めなければ null。 */
export function parseFootprint(out: string): number | null {
  const m = /Footprint:\s*([\d.]+)\s*(B|KB|MB|GB|TB)\b/.exec(out);
  if (!m) return null;
  const unit = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[m[2] as 'B' | 'KB' | 'MB' | 'GB' | 'TB'];
  return Number(m[1]) * unit;
}

/** plamo-translate の設定ファイルのある一時フォルダ。plamo-translate の config_directory と同じ決め方にする（TMPDIR、無ければ一時フォルダの下の利用者ごとのフォルダ）。 */
export function plamoConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TMPDIR) return env.TMPDIR;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(os.tmpdir(), `plamo-translate-${uid}`);
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error(`${what} timed out`)), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

async function withClient<T>(port: number, ms: number, f: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'agent-hangar', version: '1' });
  try {
    return await withTimeout((async () => {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      return f(client);
    })(), ms, 'plamo-translate');
  } finally {
    void client.close().catch(() => undefined);
  }
}

/** plamo-translate を探す。`~/.local/bin`（uv tool のディレクトリ）、PATH、既知のディレクトリの順に見る。無ければ null。 */
export function findPlamoTranslate(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir(), known: string[] = knownDirs()): string | null {
  return findInDirs('plamo-translate', [path.join(homeDir, '.local', 'bin'), ...splitPathEnv(env.PATH), ...known]);
}

/** 実物の口。 */
export function realPlamoDeps(log?: (msg: string) => void): PlamoDeps {
  const env = process.env;
  const ownerPath = (): string => path.join(plamoConfigDir(env), OWNER_FILE);
  return {
    platform: process.platform,
    find: () => findPlamoTranslate(env),
    spawn: (bin) => {
      // hangar の秘密（HANGAR_ で始まるもの）は渡さない。TMPDIR は継ぐ（設定ファイルの場所を hangar と合わせるため）。
      const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('HANGAR_')));
      const child = spawn(bin, ['server'], { env: childEnv, cwd: os.homedir(), stdio: 'ignore', detached: true });
      child.unref();
      const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
      return { pid: child.pid ?? -1, exited, kill: () => { killGroup(child.pid ?? -1); } };
    },
    readOwner: () => {
      try {
        const c = JSON.parse(readFileSync(ownerPath(), 'utf8')) as { pid?: unknown };
        return typeof c.pid === 'number' && Number.isInteger(c.pid) && c.pid > 0 ? c.pid : null;
      } catch {
        return null;
      }
    },
    writeOwner: (pid) => {
      try {
        if (pid === null) rmSync(ownerPath(), { force: true });
        else writeFileSync(ownerPath(), JSON.stringify({ pid }), { mode: 0o600 });
      } catch (e) {
        log?.(`translate: could not write ${OWNER_FILE} (${(e as Error).message})`);
      }
    },
    isServer: (pid) => {
      try { process.kill(pid, 0); } catch { return false; }
      try {
        const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
        return /plamo-translate\b.*\bserver\b/.test(cmd);
      } catch {
        return false;
      }
    },
    adopt: (pid) => ({ pid, exited: new Promise<void>(() => undefined), kill: () => { killGroup(pid); } }),
    // MLX の GPU のバッファは RSS に出ないので、macOS の footprint で測る。ほかの OS は llama.cpp で動くので測らない。
    footprint: process.platform === 'darwin'
      ? (pid) => new Promise((resolve) => {
        execFile('footprint', ['-p', String(pid)], { encoding: 'utf8', timeout: 10_000 }, (err, stdout) => { resolve(err ? null : parseFootprint(stdout)); });
      })
      : undefined,
    readPort: () => {
      try {
        const c = JSON.parse(readFileSync(path.join(plamoConfigDir(env), 'plamo-translate-config.json'), 'utf8')) as { port?: unknown };
        return typeof c.port === 'number' && Number.isInteger(c.port) && c.port > 0 ? c.port : null;
      } catch {
        return null;
      }
    },
    probe: async (port) => {
      try {
        return await withClient(port, PROBE_TIMEOUT_MS, async (c) => (await c.listTools()).tools.some((t) => t.name === 'plamo-translate'));
      } catch {
        return false;
      }
    },
    call: (port, text) => withClient(port, CALL_TIMEOUT_MS, async (c) => {
      // plamo-translate の CLI と同じ形で渡す（入力の言語と出力の言語を、それぞれ 1 通の頭に書く）。
      const res = await c.callTool({
        name: 'plamo-translate',
        arguments: {
          request: { messages: [{ role: 'user', content: `input lang=English\n${text}` }, { role: 'user', content: 'output lang=Japanese\n' }], source_language: '', target_language: '' },
          stream: false,
        },
      });
      const parts = (res.content as { type: string; text?: string }[] | undefined) ?? [];
      const out = parts.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('');
      if (res.isError) throw new Error(out || 'plamo-translate returned an error');
      return out.replace(/\n$/, '');
    }),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
  };
}
