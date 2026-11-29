import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { COMPAT_HEADER, compatHeaders } from '@agent-hangar/shared';
import { bindingNames, bundleWorker, durableObjectsOf, workerBuildOptions, workerMetadata } from '../scripts/build-worker.ts';
import type { Env } from '../src/env.ts';
import { sha256Hex } from '../src/util.ts';

/**
 * Worker をローカルの workerd（miniflare）で起動するツールである。
 * 実物の Cloudflare には触らず、D1 と R2 もローカルの実装を使う。
 *
 * 計画は @cloudflare/vitest-pool-workers の `cloudflare:test` を想定していたが、
 * その版はどれも vitest 4 までしか対応しておらず、このリポジトリの vitest 5 では起動しない。
 * 計画が用意していた miniflare への切り替えを採った（`SELF.fetch` は `dispatchFetch`、
 * `env.DB` は `getD1Database` に対応する）。
 */
export type CloudHarness = {
  /** Node 側から D1 と R2 を直に触るための束縛である。Worker の中の束縛と同じ実体を指す。 */
  env: Env;
  /**
   * Worker への要求である。vitest-pool-workers の `SELF` と同じ使い方をする。
   * 本物の端末と同じく、互換の版の見出し（いまの版）を足して送る。呼び手が見出しを載せていれば、そのまま送る。
   */
  SELF: { fetch: (input: string, init?: RequestInit) => Promise<Response> };
  /** 版の見出しを足さない要求である。版番号を入れる前の古い端末（版 0）の真似に使う。 */
  RAW: { fetch: (input: string, init?: RequestInit) => Promise<Response> };
  /** 逃げ道である。上の 2 つで足りないときだけ使う。 */
  mf: Miniflare;
  dispose: () => Promise<void>;
};

// URL の pathname は Windows で /D:/... になり、esbuild が解決できない。
const CLOUD_DIR = fileURLToPath(new URL('..', import.meta.url));
const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));
const BUNDLE_PATH = fileURLToPath(new URL('../src/index.bundle.js', import.meta.url));

const bundles = new Map<string, Promise<string>>();

/**
 * Worker を 1 つの ESM に束ねる。テストのファイルごとに、下限の値ごとに 1 回で足りる。
 * 下限を渡さなければ、配布版に同梱する cloud/worker.mjs と同じ束である。
 * minDeviceCompat を渡すと、端末に求める下限だけを差し替えた Worker を、同じ設定（workerBuildOptions）で束ねる。
 * 差し替えは試験の中だけにあり、配備される入口（src/index.ts の既定の輸出）は MIN_DEVICE_COMPAT のままである。
 */
function workerScript(minDeviceCompat?: number): Promise<string> {
  const k = minDeviceCompat === undefined ? 'default' : String(minDeviceCompat);
  let p = bundles.get(k);
  if (!p) {
    p = minDeviceCompat === undefined
      ? bundleWorker(CLOUD_DIR)
      : build({
          ...workerBuildOptions(CLOUD_DIR),
          stdin: {
            contents: `import { createApp } from './app.ts';\nexport { HangarBell } from './bell.ts';\nexport default createApp({ minDeviceCompat: ${minDeviceCompat} });\n`,
            resolveDir: SRC_DIR,
            sourcefile: 'floor-entry.ts',
            loader: 'ts',
          },
        }).then((r) => {
          const out = r.outputFiles?.[0];
          if (!out) throw new Error('Worker を束ねられませんでした');
          return out.text;
        });
    bundles.set(k, p);
  }
  return p;
}

/** 本物の端末と同じく、版の見出しを足す。呼び手が載せていれば（古い版や壊れた値を試すとき）そのまま使う。 */
function withCompat(init: RequestInit = {}): RequestInit {
  const given = (init.headers ?? {}) as Record<string, string>;
  if (Object.keys(given).some((k) => k.toLowerCase() === COMPAT_HEADER)) return init;
  return { ...init, headers: { ...given, ...compatHeaders() } };
}

/**
 * Worker を 1 つ起動する。記憶は instance ごとに新しいので、テストごとに呼んでよい（おおよそ 100 ミリ秒）。
 * bell: false で、常時接続（Durable Object の束縛）の無い Worker を起動する。rc.1 の設定のまま再配備していない Worker の真似である。
 * 常時接続の答えの待ちを短くするときは、bindings に BELL_ASK_TIMEOUT_MS を渡す。
 */
/**
 * miniflare の束縛の stub は、プロパティを引くたびに Worker のスレッドへ同期の fetch を投げ、返事の id を突き合わせる。
 * 2026-11 に CI で 1 度だけ、その突き合わせ（message?.id === id）が落ちた。再現できず、原因は確かめられていない。
 * 次に落ちたとき、どの束縛のどこで、どのくらい混んでいる最中だったかが分かるように、手掛かりを足して投げ直す。
 */
export function withFetchSyncDiagnostics<T extends object>(target: T, name: string): T {
  return new Proxy(target, {
    get(t, prop) {
      let value: unknown;
      try {
        value = Reflect.get(t, prop, t);
      } catch (e) {
        if (e instanceof Error && e.message.includes('message?.id === id')) {
          const load = os.loadavg().map((n) => n.toFixed(2)).join('/');
          throw new Error(
            `miniflare の同期 fetch の突き合わせ（message?.id === id）が落ちた（${name}.${String(prop)}）: loadavg=${load} cpus=${os.cpus().length} freemem=${Math.round(os.freemem() / 1048576)}MB node=${process.version} platform=${process.platform}`,
            { cause: e },
          );
        }
        throw e;
      }
      return typeof value === 'function' ? value.bind(t) : value;
    },
  });
}

export async function startCloud(options: { BOOTSTRAP_TOKEN_HASH?: string; bindings?: Record<string, string>; outbound?: (req: Request) => Response | Promise<Response>; minDeviceCompat?: number; bell?: boolean } = {}): Promise<CloudHarness> {
  const script = await workerScript(options.minDeviceCompat);
  const bootstrapTokenHash = options.BOOTSTRAP_TOKEN_HASH ?? '';
  const meta = workerMetadata(CLOUD_DIR);
  const mf = new Miniflare({
    modules: true,
    script,
    scriptPath: BUNDLE_PATH,
    // 互換の日付と旗と束縛の名前は、配布版に同梱する metadata.json と同じ定義から取る。
    compatibilityDate: meta.compatibility_date,
    compatibilityFlags: meta.compatibility_flags,
    d1Databases: bindingNames(meta, 'd1'),
    r2Buckets: bindingNames(meta, 'r2_bucket'),
    durableObjects: options.bell === false ? {} : durableObjectsOf(meta),
    bindings: { BOOTSTRAP_TOKEN_HASH: bootstrapTokenHash, ...options.bindings },
    // Worker から外への fetch を受ける。渡さなければ外へは出ない（試験は実物の Cloudflare に触らない）。
    outboundService: options.outbound ?? (() => new Response('outbound fetch is not allowed in tests', { status: 599 })),
  });
  const env = {
    DB: withFetchSyncDiagnostics(await mf.getD1Database('DB'), 'DB'),
    BUCKET: withFetchSyncDiagnostics(await mf.getR2Bucket('BUCKET'), 'BUCKET'),
    BOOTSTRAP_TOKEN_HASH: bootstrapTokenHash,
  } as unknown as Env;
  return {
    env,
    SELF: { fetch: (input, init) => mf.dispatchFetch(input, withCompat(init) as never) as unknown as Promise<Response> },
    RAW: { fetch: (input, init) => mf.dispatchFetch(input, init as never) as unknown as Promise<Response> },
    mf,
    dispose: () => mf.dispose(),
  };
}

/**
 * 参加の口を通さずに、PC の行を D1 へ直に置き、その端末トークンを返す。
 * PC の参加は参加コードと承認の往復（join.test.ts）なので、ほかの口の試験はこの近道で PC を用意する。
 */
export async function addPcDevice(env: Env, id: string, o: { joinedAt?: number; expiresAt?: number | null } = {}): Promise<string> {
  const token = `token-${id}-0123456789abcdef`;
  await env.DB.prepare("insert into devices (id, kind, token_hash, joined_at, expires_at) values (?, 'pc', ?, ?, ?)")
    .bind(id, await sha256Hex(token), o.joinedAt ?? Date.now(), o.expiresAt ?? null)
    .run();
  return token;
}

/** スマホの参加リクエストの作り物。本物はペアリングの券から導いた鍵で `{ pub, name }` を封じた base64url である。 */
export const PHONE_REQUEST_SEALED = 'c2VhbGVkLXBob25lLXJlcXVlc3Q';

let phoneSeq = 0;

/**
 * スマホを参加させる（互換の版 9）。PC の端末トークンで券を取り、スマホとして `POST /m/join` を通す。
 * スマホの ID は渡さなければ試験ごとに重ならない作り物を振る。
 * 201 でなければ投げる。
 */
export async function joinPhoneDevice(h: CloudHarness, pcToken: string, o: { deviceId?: string; sealed?: string } = {}): Promise<{ token: string; deviceId: string; code: string }> {
  const p = await h.SELF.fetch('https://x/m/pairings', { method: 'POST', headers: { authorization: `Bearer ${pcToken}` } });
  if (p.status !== 201) throw new Error(`POST /m/pairings: ${p.status}`);
  const { code } = (await p.json()) as { code: string };
  const deviceId = o.deviceId ?? `phone-${++phoneSeq}`;
  const r = await h.SELF.fetch('https://x/m/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, deviceId, sealed: o.sealed ?? PHONE_REQUEST_SEALED }) });
  if (r.status !== 201) throw new Error(`POST /m/join: ${r.status}`);
  const body = (await r.json()) as { token: string; deviceId: string };
  return { ...body, code };
}
