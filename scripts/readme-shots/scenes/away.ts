// away：離れているときは任せる。質問で止まった会話が、任せるを入にすると推奨の選択肢で仮に進み、ホームに紫の行が出る。見直しを開いて「このまま」を押す。
import type { Scene } from '../kit.ts';

const Q = '設定ファイルの形式を決める';
const R = '画像の圧縮率を調べる';

const scene: Scene = {
  name: 'away',
  kind: 'motion',
  watch: [
    'packages/ui/src/views/{AwayButton,HeldReview,HomeBand}.tsx',
    'packages/ui/src/presenters/{away,held,home}.ts',
    'packages/shared/src/deferAsk.ts',
    'packages/server/src/asks/{away,held}.ts',
    'packages/server/src/sessions/hookDecisions.ts',
    'packages/server/src/live/awayShare.ts',
    'packages/server/src/provider/claude-code/hooks/deferAsk.ts',
  ],
  setup(seed) {
    seed.live('awayQ', {
      project: 'weather-cli',
      name: Q,
      steps: [
        { gate: 'awayQ' },
        { user: '設定を読み込む処理を足したいので、ファイルの形式を決めてください。', intent: '設定ファイルの形式を決める。形式の選択を利用者に尋ねている。' },
        { ms: 800, say: '設定ファイルの形式について、確認したいことがあります。' },
        {
          ms: 700,
          question: {
            questions: [{
              header: '形式',
              question: '設定ファイルの形式はどれにしますか。',
              options: [
                { label: 'TOML（推奨）', description: 'コメントが書け、手で編集しやすい' },
                { label: 'JSON', description: '標準ライブラリだけで読める' },
                { label: 'YAML', description: '階層が深い設定に向く' },
              ],
            }],
          },
        },
        { ms: 700, tool: 'Write', arg: 'src/config.ts', input: { file_path: 'src/config.ts', content: '' }, out: ['Wrote 24 lines to src/config.ts'] },
        { ms: 800, tool: 'Bash', arg: 'npm test', input: { command: 'npm test' }, out: ['', '  ✓ reads config.toml (8 ms)', '  ✓ falls back to defaults (3 ms)', '', 'Tests: 2 passed, 2 total'], lineMs: 300 },
        { ms: 700, say: '推奨の TOML で読み込みを足しました。形式を変える場合は、読み込みの部分だけを差し替えます。', final: true },
      ],
    });
    seed.live('awayR', {
      project: 'photo-tagger',
      name: R,
      steps: [
        { gate: 'awayR' },
        { user: 'サムネイルの圧縮率ごとの画質を調べてください。', intent: '圧縮率ごとの画質を調べている。' },
        { ms: 800, say: '圧縮率を 3 段階に変えて比べます。' },
        { ms: 900, tool: 'Bash', arg: 'node bench.mjs', input: { command: 'node bench.mjs' }, out: ['q=60  41 KB', 'q=75  58 KB', 'q=90  112 KB'], lineMs: 600 },
        { ms: 3000, say: '75 が画質と大きさのつり合いがよいです。', final: true },
      ],
    });
  },
  async shoot(c) {
    const { page, close } = await c.openPage();
    const rec = await c.record(page);
    await c.sleep(900);
    c.gate('awayR');
    await c.sleep(400);
    c.gate('awayQ');
    // 質問で止まり、ホームの要対応に出るまで見せる。
    await c.until('質問', c.transcriptHas('確認したいことがあります'), 30_000);
    await c.sleep(3200);
    // 任せるを入にする。
    await page.locator('[data-away-toggle]').click();
    await c.until('仮に進む', c.transcriptHas('推奨の TOML で'), 30_000);
    await c.sleep(2400);
    await page.getByRole('button', { name: /要対応/ }).first().click();
    await c.sleep(1200);
    // 紫の行の「見直す」で質問と選択肢を開く。
    await page.getByRole('button', { name: '見直す' }).first().click();
    await c.sleep(3200);
    await page.locator('.held-review').getByRole('button', { name: 'このまま' }).click();
    await c.sleep(1800);
    await rec.save('away');
    await close();
  },
};
export default scene;
