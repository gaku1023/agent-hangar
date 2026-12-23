import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { TranslateSetupDto, TranslateSetupError } from '@agent-hangar/shared';
import type { PlamoDeps, PlamoProc } from './plamo.ts';

/**
 * Windows の翻訳（docs/design.md「英語の返答の翻訳」）。plamo-translate は Windows で動かないので、
 * hangar が llama.cpp（MIT）と PLaMo 3 Translate の GGUF（PLaMo Community License）を配布元からダウンロードし、llama-server を直接起動する。
 * どちらも版とハッシュを固定する。上げるときは、URL、大きさ、sha256 をそろえて替える。
 */
export type SetupFile = { url: string; name: string; size: number; sha256: string };
export const LLAMA_BUILD = 'b13665';
export const LLAMA_FILE: SetupFile = {
  url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}/llama-${LLAMA_BUILD}-bin-win-vulkan-x64.zip`,
  name: `llama-${LLAMA_BUILD}.zip`, size: 31_157_494, sha256: 'c34fe372c6ff1917e379fdc6a6a1577e1fd833064efb4731f43ce807aa79ebd0',
};
export const MODEL_FILE: SetupFile = {
  url: 'https://huggingface.co/pfnet/plamo-3-translate-2b-GGUF/resolve/784723518cc5a92bdca184a79b4b9934c9543b2d/plamo-3-translate-2b-Q4_K_M.gguf',
  name: 'plamo-3-translate-2b-Q4_K_M.gguf', size: 1_807_203_040, sha256: '1ffd9073afcc70e35ccc942428aa2b73d7aa2b9ea779bf504b775369e0276c13',
};
/** これだけ 1 バイトも受信しなければ、中断とみなす。 */
const STALL_MS = 60_000;
const PUBLISH_MS = 500;

const serverExe = (dir: string): string => path.join(dir, `llama-${LLAMA_BUILD}`, 'llama-server.exe');

/** ダウンロードが済んでいれば llama-server の場所を返す。モデルは名前を替えて置くのがハッシュの確認の後なので、有無だけを見る。 */
export function findWinLlama(dir: string): string | null {
  const exe = serverExe(dir);
  return fs.existsSync(exe) && fs.existsSync(path.join(dir, MODEL_FILE.name)) ? exe : null;
}

class SetupFailure extends Error {
  constructor(readonly kind: TranslateSetupError, message: string) { super(message); }
}

export type InstallerDeps = {
  dir: string;
  supported: boolean;
  files?: { llama: SetupFile; model: SetupFile };
  fetch?: typeof fetch;
  /** zip を展開する。 */
  extract?(zip: string, dest: string): Promise<void>;
  /** 展開した llama-server が起動できるか（足りない DLL が無いか）。 */
  verify?(exe: string): Promise<void>;
  publish(state: TranslateSetupDto): void;
  /** 済んだとき。設定の翻訳を入にする。 */
  onReady(): void;
  log?(msg: string): void;
};

const run = (file: string, args: string[], timeout: number): Promise<void> => new Promise((resolve, reject) => {
  execFile(file, args, { timeout, windowsHide: true }, (e) => { if (e) reject(e); else resolve(); });
});

/** ダウンロードと展開。同時に 1 つだけ動き、途中のファイル（.part）が残っていれば続きから受信する。 */
export class WinLlamaInstaller {
  private phase: 'idle' | 'downloading' | 'failed' = 'idle';
  private error: TranslateSetupError | undefined;
  private received = 0;
  private abort: AbortController | null = null;
  private job: Promise<void> | null = null;
  private lastPublish = 0;
  private readonly files: { llama: SetupFile; model: SetupFile };

  constructor(private readonly d: InstallerDeps) {
    this.files = d.files ?? { llama: LLAMA_FILE, model: MODEL_FILE };
  }

  private exe(): string { return serverExe(this.d.dir); }
  private modelPath(): string { return path.join(this.d.dir, this.files.model.name); }
  private ready(): boolean { return fs.existsSync(this.exe()) && fs.existsSync(this.modelPath()); }

  state(): TranslateSetupDto {
    const total = this.files.llama.size + this.files.model.size;
    if (!this.d.supported) return { state: 'unsupported', received: 0, total };
    if (this.phase === 'downloading') return { state: 'downloading', received: this.received, total };
    if (this.ready()) return { state: 'ready', received: total, total };
    if (this.phase === 'failed') return { state: 'failed', received: this.received, total, error: this.error };
    return { state: 'none', received: 0, total };
  }

  /** 始めるか、中断したところから再開する。動いていれば何もしない。 */
  start(): TranslateSetupDto {
    if (!this.d.supported || this.job) return this.state();
    if (this.ready()) { this.d.onReady(); return this.state(); }
    this.phase = 'downloading';
    this.error = undefined;
    const abort = new AbortController();
    this.abort = abort;
    this.job = this.install(abort.signal).then(
      () => { this.phase = 'idle'; this.d.onReady(); },
      (e: unknown) => {
        if (abort.signal.aborted && !(abort.signal.reason instanceof SetupFailure)) { this.phase = 'idle'; return; }
        const f = abort.signal.aborted ? (abort.signal.reason as SetupFailure) : e;
        this.phase = 'failed';
        this.error = f instanceof SetupFailure ? f.kind : (e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'disk' : 'network';
        this.d.log?.(`translate: setup failed (${this.error}: ${(f as Error).message})`);
      },
    ).finally(() => { this.job = null; this.abort = null; this.publish(true); });
    this.publish(true);
    return this.state();
  }

  /** 中止する。途中のファイルも消す。 */
  async cancel(): Promise<TranslateSetupDto> {
    this.abort?.abort();
    await this.job;
    if (!this.ready()) {
      for (const f of [this.files.llama, this.files.model]) fs.rmSync(path.join(this.d.dir, `${f.name}.part`), { force: true });
    }
    this.phase = 'idle';
    this.received = 0;
    this.publish(true);
    return this.state();
  }

  /** hangar の終わり。途中のファイルは残し、次に続きから受信する。 */
  stop(): void { this.abort?.abort(); }

  /** 動いているダウンロードが終わるのを待つ（試験用）。 */
  async settled(): Promise<void> { await this.job; }

  private publish(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastPublish < PUBLISH_MS) return;
    this.lastPublish = now;
    this.d.publish(this.state());
  }

  private async install(signal: AbortSignal): Promise<void> {
    fs.mkdirSync(this.d.dir, { recursive: true });
    const { llama, model } = this.files;
    this.received = 0;
    if (fs.existsSync(this.exe())) this.received = llama.size;
    else {
      const zip = await this.download(llama, 0, signal);
      const out = path.dirname(this.exe());
      const tmp = `${out}.tmp`;
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      await (this.d.extract ?? ((z, dest) => run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', z, '-C', dest], 120_000)))(zip, tmp);
      // 起動できない PC（Visual C++ のランタイムが無いなど）は、大きいモデルを受信する前に知らせる。
      try {
        await (this.d.verify ?? ((exe) => run(exe, ['--version'], 60_000)))(path.join(tmp, 'llama-server.exe'));
      } catch (e) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new SetupFailure('runtime', (e as Error).message);
      }
      signal.throwIfAborted();
      fs.rmSync(out, { recursive: true, force: true });
      fs.renameSync(tmp, out);
      fs.rmSync(zip, { force: true });
    }
    if (!fs.existsSync(this.modelPath())) await this.download(model, llama.size, signal);
  }

  /** 1 つのファイルを .part に受信し、ハッシュを確かめてから本来の名前にする。 */
  private async download(f: SetupFile, base: number, signal: AbortSignal): Promise<string> {
    const dest = path.join(this.d.dir, f.name);
    if (fs.existsSync(dest)) return dest;
    const part = `${dest}.part`;
    let have = fs.statSync(part, { throwIfNoEntry: false })?.size ?? 0;
    if (have > f.size) { fs.rmSync(part); have = 0; }
    this.received = base + have;
    this.publish(true);
    if (have < f.size) {
      const stalled = (): void => { this.abort?.abort(new SetupFailure('network', 'stalled')); };
      let timer = setTimeout(stalled, STALL_MS);
      let fd: fs.promises.FileHandle | null = null;
      try {
        const res = await (this.d.fetch ?? fetch)(f.url, { signal, headers: have > 0 ? { range: `bytes=${have}-` } : {} });
        if (!res.ok || !res.body) throw new SetupFailure('network', `HTTP ${res.status}`);
        // 続きからを受け付けない配布元は全体を返すので、最初から書き直す。
        // 追記で開いてから空にする操作は Windows で断られる（EPERM）ので、開き方を選ぶ。
        if (res.status !== 206) have = 0;
        fd = await fs.promises.open(part, have > 0 ? 'a' : 'w');
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          clearTimeout(timer);
          timer = setTimeout(stalled, STALL_MS);
          await fd.writeFile(chunk);
          have += chunk.byteLength;
          this.received = base + have;
          this.publish();
        }
      } finally {
        clearTimeout(timer);
        await fd?.close();
      }
      if (have < f.size) throw new SetupFailure('network', 'connection closed early');
    }
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(part, { signal })) hash.update(chunk as Buffer);
    if (hash.digest('hex') !== f.sha256) { fs.rmSync(part, { force: true }); throw new SetupFailure('corrupt', `sha256 mismatch: ${f.name}`); }
    fs.renameSync(part, dest);
    return dest;
  }
}

/** PLaMo 3 Translate の入力の形（plamo-translate の pfml3_prompt と同じ）。BOS は llama-server が足す。文の中の制御の印は、印として読まれないよう間を空ける。 */
export function plamoPrompt(text: string): string {
  const body = text.replaceAll('<|plamo:', '<| plamo:');
  return `<|plamo:tag|>dataset<|plamo:msg|>translation<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>${body}<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>ja<|plamo:msg|>`;
}

export function llamaArgs(model: string, port: number, cpuOnly: boolean): string[] {
  return ['--model', model, '--host', '127.0.0.1', '--port', String(port), '--ctx-size', '8192', '--parallel', '1',
    ...(cpuOnly ? ['--n-gpu-layers', '0', '--device', 'none'] : ['--n-gpu-layers', '99']),
    '--no-context-shift', '--no-webui', '--chat-template', 'chatml', '--fit', 'off', '--cache-ram', '0'];
}

/** llama-server の答えから訳を取る。途中で切れた訳は、欠けたまま見せないよう失敗にする。 */
export function parseCompletion(v: unknown): string {
  const r = v as { content?: unknown; stop_type?: unknown; truncated?: unknown };
  if (typeof r?.content !== 'string') throw new Error('llama-server returned no content');
  if (r.stop_type === 'limit' || r.truncated === true) throw new Error('translation was truncated');
  return r.content.replace(/\n$/, '');
}

type ServerRecord = { pid: number; port: number; key: string };

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => { resolve(port); }); });
});

/**
 * Windows の実物の口。サーバの記録（PID、ポート、合言葉）は dir の server.json に書き、次の hangar が引き継ぐ。
 * 合言葉は、この PC のほかのプロセスや、ブラウザで開いたページから llama-server を使われないようにする。
 */
export function winLlamaDeps(dir: string, log?: (msg: string) => void): PlamoDeps {
  const recordPath = path.join(dir, 'server.json');
  let next: { port: number; key: string } | null = null;
  let cpuOnly = false;
  const record = (): ServerRecord | null => {
    try {
      const r = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as Partial<ServerRecord>;
      return Number.isInteger(r.pid) && r.pid! > 0 && Number.isInteger(r.port) && typeof r.key === 'string' ? (r as ServerRecord) : null;
    } catch { return null; }
  };
  const kill = (pid: number): void => {
    if (pid <= 0) return;
    try { execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 }); } catch { /* もう終わっている */ }
  };
  const headers = (): Record<string, string> => ({ authorization: `Bearer ${record()?.key ?? ''}`, 'content-type': 'application/json' });
  return {
    platform: 'win32',
    find: () => findWinLlama(dir),
    prepare: async () => { next = { port: await freePort(), key: crypto.randomBytes(24).toString('hex') }; },
    spawn: (bin): PlamoProc => {
      const n = next!;
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HANGAR_')));
      const child = spawn(bin, llamaArgs(path.join(dir, MODEL_FILE.name), n.port, cpuOnly), { env: { ...env, LLAMA_API_KEY: n.key }, cwd: dir, stdio: 'ignore', detached: true, windowsHide: true });
      child.unref();
      const exited = new Promise<void>((resolve) => { child.once('exit', () => { resolve(); }); child.once('error', () => { resolve(); }); });
      const pid = child.pid ?? -1;
      return { pid, exited, kill: () => { kill(pid); } };
    },
    // GPU で起動できなければ、CPU だけで 1 度やり直す。
    fallback: () => {
      if (cpuOnly) return false;
      log?.('translate: llama-server exited on the GPU, retrying on the CPU');
      return (cpuOnly = true);
    },
    readPort: () => record()?.port ?? null,
    readOwner: () => record()?.pid ?? null,
    writeOwner: (pid) => {
      try {
        if (pid === null) fs.rmSync(recordPath, { force: true });
        else if (next) fs.writeFileSync(recordPath, JSON.stringify({ pid, ...next }), { mode: 0o600 });
      } catch (e) { log?.(`translate: could not write server.json (${(e as Error).message})`); }
    },
    // PID が使い回されて別の llama-server（利用者が自分で起動したもの）を指すことがあるので、名前だけでなく場所も比べる。
    isServer: (pid) => {
      try { process.kill(pid, 0); } catch { return false; }
      try {
        const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Process -Id ${Math.trunc(pid)}).Path`], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        return path.win32.normalize(out.trim()).toLowerCase() === path.win32.normalize(serverExe(dir)).toLowerCase();
      } catch { return false; }
    },
    adopt: (pid) => ({ pid, exited: new Promise<void>(() => undefined), kill: () => { kill(pid); } }),
    // /props は合言葉が要るので、別のサーバが同じポートに居ても取り違えない。読み込み中は 503 を返す。
    probe: async (port) => {
      try { return (await fetch(`http://127.0.0.1:${port}/props`, { headers: headers(), signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
    },
    call: async (port, text) => {
      const res = await fetch(`http://127.0.0.1:${port}/completion`, {
        method: 'POST', headers: headers(), signal: AbortSignal.timeout(180_000),
        body: JSON.stringify({ prompt: plamoPrompt(text), n_predict: 4096, temperature: 0, top_p: 1, min_p: 0, seed: 0, cache_prompt: false }),
      });
      if (!res.ok) throw new Error(`llama-server HTTP ${res.status}`);
      return parseCompletion(await res.json());
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }),
    log,
  };
}
