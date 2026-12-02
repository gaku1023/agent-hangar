// orchestrator：統括は文を送ったときだけ起動する。パネルは休止中で、文を送ると起動して答え、返答の会話の ID が題名つきのチップになる。押すとその会話へ移る。
import fs from 'node:fs';
import type { Scene } from '../kit.ts';

const TARGET = 'サムネイルの画質を比べる';
const ASK = '画質を調べている会話の様子を教えて';

const scene: Scene = {
  name: 'orchestrator',
  kind: 'motion',
  watch: [
    'packages/ui/src/views/{OrchestratorPillar,OrchestratorGrip}.tsx',
    'packages/ui/src/views/orchestrator{Open,Speak}.ts',
    'packages/ui/src/presenters/orchestrator.ts',
    'packages/ui/src/mediator/orchestrator.ts',
    'packages/ui/src/runtime/orchestrator.ts',
    'packages/ui/src/store/orchestrator.ts',
    'packages/server/src/orchestrator/**',
    'packages/server/src/boot/orchestratorInput.ts',
  ],
  setup(seed) {
    seed.live('target', {
      project: 'photo-tagger',
      name: TARGET,
      steps: [
        { user: 'サムネイルの圧縮率ごとの画質を比べてください。', intent: '圧縮率ごとの画質を比べている。' },
        { ms: 600, say: '圧縮率を 3 段階に変えて比べます。' },
        { ms: 900, tool: 'Bash', arg: 'node bench.mjs', input: { command: 'node bench.mjs' }, out: ['q=60  41 KB', 'q=75  58 KB', 'q=90  112 KB'], lineMs: 800 },
        { ms: 120_000, say: '75 が画質と大きさのつり合いがよいです。', final: true },
      ],
    });
  },
  async shoot(c) {
    // 統括の台本は seed.live に置かない（置くと撮影の開始時に、ふつうの会話として起動してしまう）。
    // 偽の claude は起動のたびに live.json を読むので、統括が起動する前に、ここで足す。
    const live = JSON.parse(fs.readFileSync(c.e.liveFile, 'utf8')) as Record<string, unknown>;
    live.orch = {
      project: 'photo-tagger',
      name: 'Orchestrator',
      steps: [
        { typed: true },
        { ms: 1200, say: `実行中の会話は 1 件です。@session:${TARGET} が、圧縮率ごとの画質を比べています。`, final: true },
      ],
    };
    fs.writeFileSync(c.e.liveFile, JSON.stringify(live));
    // 統括を有効にする（既定は切）。文を送るまでは起動しない。
    const res = await fetch(`${c.e.base}/api/settings`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${c.e.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ orchestrator: { enabled: true } }),
    });
    if (!res.ok) throw new Error(`settings PATCH ${res.status}`);
    const { page, close } = await c.openPage();
    const rec = await c.record(page);
    await c.sleep(900);
    await page.getByRole('button', { name: '統括を開く' }).click();
    await c.sleep(1800);
    const box = page.getByLabel('統括へのメッセージ');
    await box.click();
    await box.pressSequentially(ASK, { delay: 45 });
    await c.sleep(500);
    await page.getByRole('button', { name: '送る', exact: true }).click();
    await c.until('返答', c.transcriptHas('実行中の会話は 1 件です'), 60_000);
    await c.sleep(2200);
    await page.getByRole('region', { name: '統括' }).getByRole('link', { name: new RegExp(TARGET) }).first().click();
    await c.sleep(2600);
    await rec.save('orchestrator');
    await close();
  },
};
export default scene;
