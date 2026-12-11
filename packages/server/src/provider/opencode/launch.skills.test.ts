import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { LaunchSpec } from '../../agent/types.ts';
import { materializeOpencode, type MaterializeDeps } from './launch.ts';
import type { ServeEnsureOptions, ServeInfo } from './serve/manager.ts';

/** 設定の「Claude Code のスキルを共有」を、serve を起動する頼み（ensure の claudeSkills）に載せる（#1010）。 */
let server: http.Server | null = null;
afterEach(async () => {
  await new Promise<void>((r) => { server ? server.close(() => r()) : r(); });
  server = null;
});

async function fakeServe(): Promise<ServeInfo> {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const p = new URL(req.url ?? '/', 'http://x').pathname;
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && p === '/api/session') res.end(JSON.stringify({ data: { id: 'ses_new' } }));
      else if (p === '/api/mcp') res.end(JSON.stringify({ data: [{ name: 'hangar', status: { status: 'connected' } }] }));
      else res.end('{}');
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, password: 'pw', port, pid: 1 } as unknown as ServeInfo;
}

const spec: LaunchSpec = { cwd: '/w', hangarSessionId: 'h1', mcp: { url: 'http://127.0.0.1:4177/mcp/s/h1', secret: 's' }, instructions: [], env: {} };

function depsOf(serve: ServeInfo, seen: ServeEnsureOptions[], claudeSkills?: () => boolean): MaterializeDeps {
  return {
    serves: { ensure: async (_id, o) => { seen.push(o ?? {}); return serve; }, get: () => serve, stop: async () => undefined },
    report: () => undefined,
    sleep: async () => undefined,
    ...(claudeSkills ? { claudeSkills } : {}),
  };
}

describe('materializeOpencode のスキルの共有', () => {
  it('切なら、新しい会話も再開も claudeSkills: false で serve を頼む', async () => {
    const serve = await fakeServe();
    const seen: ServeEnsureOptions[] = [];
    await materializeOpencode(depsOf(serve, seen, () => false), { kind: 'start' }, spec);
    await materializeOpencode(depsOf(serve, seen, () => false), { kind: 'resume', id: 'ses_1' }, spec);
    expect(seen.map((o) => o.claudeSkills)).toEqual([false, false]);
  });

  it('入か、口が無ければ claudeSkills: true で頼む', async () => {
    const serve = await fakeServe();
    const seen: ServeEnsureOptions[] = [];
    await materializeOpencode(depsOf(serve, seen, () => true), { kind: 'start' }, spec);
    await materializeOpencode(depsOf(serve, seen), { kind: 'start' }, spec);
    expect(seen.map((o) => o.claudeSkills)).toEqual([true, true]);
  });
});
