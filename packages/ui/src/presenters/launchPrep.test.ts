import { describe, expect, it } from 'vitest';
import { translator, type LaunchPrepDto, type LaunchPrepStepDto } from '@agent-hangar/shared';
import { contextLabel, elapsedLabel, presentLaunchPrep } from './launchPrep.ts';

const t = translator('ja');
const en = translator('en');
const step = (over: Partial<LaunchPrepStepDto> = {}): LaunchPrepStepDto => ({ id: '1', kind: 'local-model', target: 'qwen3.8-27b', action: 'load', state: 'running', fromContext: null, toContext: 65_536, startedAt: 1_000, endedAt: null, reason: null, ...over });
const prep = (over: Partial<LaunchPrepDto> = {}): LaunchPrepDto => ({ key: 'k-12345678', phase: 'running', startedAt: 1_000, endedAt: null, steps: [], ask: null, reason: null, ...over });

describe('起動前の準備の見せ方', () => {
  it('コンテキスト長は 1024 を 1K として丸め、無ければ ? にする', () => {
    expect(contextLabel(65_536)).toBe('64K');
    expect(contextLabel(8_192)).toBe('8K');
    expect(contextLabel(131_072)).toBe('128K');
    expect(contextLabel(null)).toBe('?');
  });
  it('経過時間は m:ss', () => {
    expect(elapsedLabel(0)).toBe('0:00');
    expect(elapsedLabel(9_400)).toBe('0:09');
    expect(elapsedLabel(161_000)).toBe('2:41');
    expect(elapsedLabel(-5)).toBe('0:00');
  });

  describe('RAM の上限による断り', () => {
    const GB = 1024 ** 3;
    const refusal = { code: 'ram-limit' as const, limitBytes: 32 * GB, totalBytes: 21.5 * GB, needBytes: 16 * GB, model: 'qwen3.8-27b' };
    const failed = (r: Omit<typeof refusal, 'model'> & { model?: string }) => prep({ phase: 'failed', reason: 'RAM limit exceeded', refusal: r, steps: [step({ state: 'failed', endedAt: 2_000 })] });
    it('断りがあれば、本文を上限とモデルの文にし、数字の行と設定を開く操作を添える', () => {
      const v = presentLaunchPrep(failed(refusal), t, null);
      expect(v.failure).toBe('RAM の上限（32.0 GB）を超えるため、qwen3.8-27b をロードしませんでした。');
      expect(v.failureDetail).toBe('21.5 GB + 16.0 GB > 32.0 GB');
      expect(v.failureAction).toEqual({ label: '設定を開く', send: { type: 'nav.go', to: { name: 'settings', at: 'ram' } } });
    });
    it('モデルが無ければ「モデルを」の文にする', () => {
      const { model: _m, ...bare } = refusal;
      expect(presentLaunchPrep(failed(bare), t, null).failure).toBe('RAM の上限（32.0 GB）を超えるため、モデルをロードしませんでした。');
    });
    it('英語でも同じ形で出し、reason の英文は使わない', () => {
      const v = presentLaunchPrep(failed(refusal), en, null);
      expect(v.failure).toBe('Not loading qwen3.8-27b: it would exceed the RAM limit (32.0 GB).');
      expect(v.failureAction?.label).toBe('Open Settings');
    });
    it('断りが無い失敗は今のまま（理由の文、数字と操作は無し）', () => {
      const v = presentLaunchPrep(prep({ phase: 'failed', reason: 'no route', steps: [step({ state: 'failed' })] }), t, null);
      expect([v.failure, v.failureDetail, v.failureAction]).toEqual(['no route', null, null]);
    });
  });

  it('接続先の準備のコマンド（run）は接続先の名前で進み、済み、失敗の見出しを出す', () => {
    const run = (over: Partial<LaunchPrepStepDto> = {}) => step({ kind: 'command', action: 'run', target: 'my-gpu', toContext: null, ...over });
    expect(presentLaunchPrep(prep({ steps: [run()] }), t, null).line).toEqual({ text: 'my-gpu を準備中…', bar: false });
    expect(presentLaunchPrep(prep({ steps: [run({ state: 'done', endedAt: 162_000 })] }), t, null).done).toEqual([{ id: '1', text: 'my-gpu の準備ができました（2:41）' }]);
    const failed = presentLaunchPrep(prep({ phase: 'failed', reason: 'no route', steps: [run({ state: 'failed', endedAt: 2_000, reason: 'no route' })] }), t, null);
    expect([failed.failure, failed.failureTitle]).toEqual(['no route', 'my-gpu の準備に失敗しました']);
    expect(presentLaunchPrep(prep({ phase: 'failed', steps: [run()] }), en, null).failureTitle).toBe('Failed to load the model');
  });

  it('いまの段の文を 1 行にし、load と reload の間だけバーを出す', () => {
    const v = presentLaunchPrep(prep({ steps: [step()] }), t, null);
    expect(v.line).toEqual({ text: 'qwen3.8-27b をロード中…（64K）', bar: true });
    expect(presentLaunchPrep(prep({ steps: [step({ action: 'reload', fromContext: 8_192 })] }), t, null).line).toEqual({ text: 'qwen3.8-27b を再ロード中…（64K）', bar: true });
    expect(presentLaunchPrep(prep({ steps: [step({ action: 'check', toContext: null })] }), t, null).line).toEqual({ text: 'LM Studio を確認中…', bar: false });
    expect(presentLaunchPrep(prep({ steps: [step({ action: 'unload', toContext: null })] }), t, null).line).toEqual({ text: 'qwen3.8-27b をアンロード中…', bar: false });
  });
  it('動いている段が無くなったら「opencode を起動中…」にする。段が 1 つも無いうちも同じ', () => {
    const done = step({ state: 'done', endedAt: 15_000 });
    expect(presentLaunchPrep(prep({ steps: [done] }), t, null).line).toEqual({ text: 'opencode を起動中…', bar: false });
    expect(presentLaunchPrep(prep(), t, null).line).toEqual({ text: 'opencode を起動中…', bar: false });
  });
  it('済んだ段を一覧にする。確かめと飛ばした段と失敗した段は載せない', () => {
    const v = presentLaunchPrep(prep({ steps: [
      step({ id: '1', action: 'check', toContext: null, state: 'done', endedAt: 1_500 }),
      step({ id: '2', action: 'unload', target: 'old', toContext: null, state: 'done', endedAt: 2_000 }),
      step({ id: '3', action: 'reload', fromContext: 8_192, state: 'done', startedAt: 2_000, endedAt: 16_000 }),
      step({ id: '4', action: 'load', target: 'small', state: 'done', startedAt: 16_000, endedAt: 17_000 }),
      step({ id: '5', target: 'skipped-one', state: 'skipped', endedAt: 17_000 }),
      step({ id: '6', target: 'broken', state: 'failed', endedAt: 18_000, reason: 'x' }),
    ] }), t, null);
    expect(v.done).toEqual([
      { id: '2', text: 'old をアンロードしました' },
      { id: '3', text: 'qwen3.8-27b をコンテキスト長 64K で再ロードしました（元: 8K / 0:14）' },
      { id: '4', text: 'small をロードしました（64K / 0:01）' },
    ]);
  });
  it('言語は辞書に従う', () => {
    expect(presentLaunchPrep(prep({ steps: [step()] }), en, null).line.text).toContain('qwen3.8-27b');
    expect(presentLaunchPrep(prep({ steps: [step()] }), en, null).line.text).not.toContain('ロード');
  });

  it('失敗の理由は phase が failed のときだけ持つ', () => {
    expect(presentLaunchPrep(prep(), t, null).failure).toBeNull();
    expect(presentLaunchPrep(prep({ phase: 'failed', reason: 'メモリが足りません' }), t, null).failure).toBe('メモリが足りません');
    expect(presentLaunchPrep(prep({ phase: 'failed', reason: null }), t, null).failure).toBe('');
  });
});

describe('準備の問い', () => {
  it('サーバー起動の一行、完了履歴、失敗見出しをモデルのロードと区別する', () => {
    const s = step({ kind: 'local-server', action: 'server-start', target: 'LM Studio', toContext: null });
    expect(presentLaunchPrep(prep({ steps: [s] }), t, null).line).toEqual({ text: 'LM Studio のサーバーを起動中…', bar: false });
    expect(presentLaunchPrep(prep({ steps: [{ ...s, state: 'done', endedAt: 2_000 }] }), t, null).done[0]?.text).toBe('LM Studio のサーバーを起動しました');
    expect(presentLaunchPrep(prep({ phase: 'failed', steps: [{ ...s, state: 'failed' }] }), t, null).failureTitle).toBe('サーバーの起動に失敗しました');
    expect(presentLaunchPrep(prep({ steps: [s] }), en, null).line.text).toBe('Starting the LM Studio server…');
  });
  const inst = (id: string, model: string, context: number | null = 8_192) => ({ instanceId: id, model, sizeBytes: 15 * 1024 ** 3, context });
  const ask = (a: LaunchPrepDto['ask']) => presentLaunchPrep(prep({ phase: 'asking', ask: a }), t, 'lmstudio/qwen3.8-27b').ask;

  it('求めたモデルと別のモデルが手で載っていれば、アンロードしてロードを聞く。外す instance は全部送る', () => {
    const a = ask({ kind: 'unload-manual', model: 'qwen3.8-27b', want: 65_536, blocking: [inst('i1', 'gemma-4-26b'), inst('i2', 'other')] })!;
    expect(a.title).toBe('gemma-4-26b、other をアンロードしてロードしますか？');
    expect(a.body).toBe('手動で LM Studio にロードされた gemma-4-26b、other が残っているため、qwen3.8-27b をロードするメモリが足りません。');
    expect(a.hint).toBeNull();
    expect(a.choices.map((c) => [c.label, c.choice, c.primary])).toEqual([
      ['アンロードしてロード', { unload: ['i1', 'i2'] }, true],
      ['そのまま開始', { skip: true }, false],
    ]);
  });
  it('同じモデルしか載っていなければ、再ロードを聞く', () => {
    const a = ask({ kind: 'unload-manual', model: 'qwen3.8-27b', want: 65_536, blocking: [inst('i1', 'qwen3.8-27b', 8_192)] })!;
    expect(a.title).toBe('qwen3.8-27b を 64K で再ロードしますか？');
    expect(a.body).toBe('現在のコンテキスト長は 8K です。opencode の初期指示が収まらないため、64K で再ロードします。');
    expect(a.choices.map((c) => [c.label, c.choice])).toEqual([['再ロード', { unload: ['i1'] }], ['そのまま開始', { skip: true }]]);
  });
  it('メモリが足りないときは、モデルの組を GB で並べ、1 つに寄せる案内を添える', () => {
    const a = ask({ kind: 'memory', models: [
      { model: 'qwen3.8-27b', uses: ['$session', 'build'], sizeBytes: 16.1 * 1024 ** 3 },
      { model: 'gemma-4-26b', uses: ['$small', 'scout'], sizeBytes: 15.6 * 1024 ** 3 },
    ], totalBytes: 31.7 * 1024 ** 3, limitBytes: 25.6 * 1024 ** 3, suggest: 'qwen3.8-27b', suggestRef: 'lmstudio/qwen3.8-27b' })!;
    expect(a.title).toBe('これらのモデルは同時にロードできません');
    expect(a.body).toBe('メイン会話、build: qwen3.8-27b（16.1 GB）、small_model、scout: gemma-4-26b（15.6 GB）。合計で 31.7 GB 必要となり、メモリ上限の目安（25.6 GB / 80%）を超えます。');
    expect(a.hint).toBe('サブエージェントにも同じモデルを指定すると、LM Studio は 1 つのモデルで並列処理するため、メモリに収まります。');
    expect(a.choices.map((c) => [c.label, c.choice])).toEqual([['qwen3.8-27b のみで開始', { singleModel: 'lmstudio/qwen3.8-27b' }], ['そのまま開始', { skip: true }]]);
  });
  it('勧めるモデルの指定（provider/model）が無ければ、1 つに寄せるボタンを出さない', () => {
    const a = presentLaunchPrep(prep({ phase: 'asking', ask: { kind: 'memory', models: [], totalBytes: 1, limitBytes: 1, suggest: 'x', suggestRef: 'x' } }), t, null).ask!;
    expect(a.choices.map((c) => c.label)).toEqual(['そのまま開始']);
  });
  it('asking でなければ問いは出さない', () => {
    expect(presentLaunchPrep(prep({ phase: 'failed', ask: { kind: 'memory', models: [], totalBytes: 1, limitBytes: 1, suggest: 'x', suggestRef: 'a/x' } }), t, 'a/b').ask).toBeNull();
  });
});
