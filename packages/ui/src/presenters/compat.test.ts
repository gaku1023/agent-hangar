import { describe, expect, it } from 'vitest';
import { translator, type CompatContract, type CompatDriftDto, type CompatDto, type CompatSummaryDto, type ReadinessDto } from '@agent-hangar/shared';
import { compatReport, contractLabel, presentCompat, readinessCompat, seenLabel, stopOf } from './compat.ts';

const ja = translator('ja');
const en = translator('en');

// 時刻は端末の時刻帯で組む。表は端末の時刻で書くので、どの時刻帯でも同じ文字になる。
const at = (d: number, h: number, m: number) => new Date(2026, 9, d, h, m).getTime();
const drift = (contract: CompatDriftDto['contract'], value: string, over: Partial<CompatDriftDto> = {}): CompatDriftDto => ({ contract, value, version: '2.1.300', count: 1, firstSeenAt: at(7, 14, 2), lastSeenAt: at(7, 14, 9), ...over });
const SUM: CompatSummaryDto = { verifiedVersion: '2.1.292', localVersion: '2.1.300', driftCount: 3 };
// 試作の 3 件。2 件が機能を止め、1 件は記録だけである。
const DETAIL: CompatDto = {
  verifiedVersion: '2.1.292', localVersion: '2.1.300', drifts: [
    drift('screen', 'prompt-marker=(missing)', { count: 2 }),
    drift('registry', 'status=compacting', { count: 5, firstSeenAt: at(7, 13, 40), lastSeenAt: at(7, 14, 5) }),
    drift('transcript', 'system.subtype=turn_summary', { version: '2.1.298', count: 9, firstSeenAt: at(6, 22, 15), lastSeenAt: at(7, 14, 1) }),
  ],
};

describe('止めた機能の表（stopOf）', () => {
  it('試作の 3 行：画面の文字は目次から跳ぶ、レジストリの状態は休みで止める、トランスクリプトは記録だけ', () => {
    expect(stopOf(ja, drift('screen', 'prompt-marker=(missing)'))).toEqual({ short: '目次からジャンプ', line: 'ターンの目次からターミナルの指示へのジャンプを無効にしています' });
    expect(stopOf(ja, drift('screen', 'transcript-footer=(missing)'))?.short).toBe('目次からジャンプ');
    expect(stopOf(ja, drift('registry', 'status=compacting'))).toEqual({ short: 'アイドル時の自動停止', line: 'アイドルのセッションの自動停止を無効にしています' });
    expect(stopOf(ja, drift('transcript', 'system.subtype=turn_summary'))).toBeNull();
    expect(stopOf(ja, drift('transcript', 'attachment.type=queued_prompt'))).toBeNull();
  });
  it('レジストリは、pid が無ければ引き取りを、読めない登録は実行中の印を止める', () => {
    expect(stopOf(ja, drift('registry', 'pid=(missing)'))).toEqual({ short: 'hangar に移動', line: '外部ターミナルで実行中の会話を hangar に移動する機能を無効にしています' });
    expect(stopOf(ja, drift('registry', 'sessionId=(missing)'))).toEqual({ short: '実行中の表示', line: '状態ファイルを読み取れない会話を、実行中として表示する機能を無効にしています' });
    expect(stopOf(ja, drift('registry', 'entry=(not-object)'))?.short).toBe('実行中の表示');
  });
  it('statusline は、ミリ秒の resets_at は記録だけで、欠けた項目は使用率の一部を止める', () => {
    expect(stopOf(ja, drift('statusline', 'rate_limits.seven_day.resets_at=ms'))).toBeNull();
    expect(stopOf(ja, drift('statusline', 'rate_limits.five_hour.resets_at=(missing)'))).toEqual({ short: '使用率の一部', line: '使用率のゲージのうち、値が欠けた項目の更新を無効にしています' });
    expect(stopOf(ja, drift('statusline', 'session_id=(missing)'))?.short).toBe('使用率の一部');
  });
  it('~/.claude の項目は、アカウントの間で共有するのを控える', () => {
    expect(stopOf(ja, drift('claude-dir', 'entry=brand-new'))).toEqual({ short: 'アカウントの共有', line: 'アカウント間で新しい ~/.claude の内容を共有する機能を無効にしています' });
  });
  it('CLI は出力の種類ごとに止めるものが違い、サブコマンドの増減は記録だけ', () => {
    expect(stopOf(ja, drift('cli', 'help.commands=(missing)'))).toEqual({ short: 'シェル連携', line: 'シェル連携で claude --help からサブコマンドの一覧を作成する機能を無効にしています' });
    expect(stopOf(ja, drift('cli', 'auth-status=(not-json)'))).toEqual({ short: 'ログイン状態', line: 'アカウントのログイン状態の読み取りを無効にしています' });
    expect(stopOf(ja, drift('cli', 'auth-status.loggedIn=(missing)'))?.short).toBe('ログイン状態');
    expect(stopOf(ja, drift('cli', 'agents-json.kind=remote'))).toEqual({ short: 'attach で再開', line: 'バックグラウンドセッションを attach で再開する機能を無効にしています' });
    expect(stopOf(ja, drift('cli', 'print-json.structured_output=(missing)'))).toEqual({ short: 'Claude で要約', line: 'Claude での要約を無効にしています' });
    expect(stopOf(ja, drift('cli', 'subcommand.added=newcmd'))).toBeNull();
    expect(stopOf(ja, drift('cli', 'subcommand.removed=purge'))).toBeNull();
  });
  it('止めた機能の 1 行は、どれも「〜を無効にしています」で結ぶ（B1）', () => {
    const cases: [CompatDriftDto['contract'], string][] = [
      ['screen', 'prompt-marker=(missing)'], ['registry', 'status=x'], ['registry', 'pid=(missing)'], ['registry', 'entry=(not-object)'],
      ['statusline', 'model=(missing)'], ['claude-dir', 'entry=x'], ['cli', 'help.commands=(missing)'], ['cli', 'auth-status=(not-json)'],
      ['cli', 'agents-json=(not-json)'], ['cli', 'print-json=(not-json)'],
    ];
    for (const [c, v] of cases) expect(stopOf(ja, drift(c, v))!.line, `${c} ${v}`).toMatch(/無効にしています$/);
  });
  it('opencode の CLI のずれは、Claude の契約と別の呼び名で、止めた機能は無い', () => {
    expect(contractLabel(ja, 'opencode-cli')).toBe('opencode の CLI');
    expect(contractLabel(en, 'opencode-cli')).toBe('opencode CLI');
    for (const v of ['subcommand.added=newcmd', 'flag.added=--newflag', 'help.subcommands=(missing)']) expect(stopOf(ja, drift('opencode-cli', v)), v).toBeNull();
  });
  it('契約の呼び名は spec の 6 つ', () => {
    const labels = (t: typeof ja) => Object.fromEntries((['transcript', 'registry', 'statusline', 'claude-dir', 'cli', 'screen'] as CompatContract[]).map((c) => [c, contractLabel(t, c)]));
    expect(labels(ja)).toEqual({ transcript: 'トランスクリプト', registry: 'レジストリ', statusline: 'ステータスライン', 'claude-dir': '~/.claude の内容', cli: 'CLI', screen: '画面出力' });
    expect(labels(en)).toEqual({ transcript: 'Transcript', registry: 'Registry', statusline: 'Status line', 'claude-dir': '~/.claude contents', cli: 'CLI', screen: 'Screen output' });
  });
});

describe('seenLabel', () => {
  it('表の時刻は、月と日と時刻だけにする', () => {
    expect(seenLabel(ja, at(7, 9, 5))).toBe('10/07 09:05');
  });
});

describe('presentCompat', () => {
  it('問題なしは、確かめた版だけを添えて、監視していると言う', () => {
    expect(presentCompat(ja, { verifiedVersion: '2.1.292', localVersion: '2.1.292', driftCount: 0 }, null, '0.3.0')).toEqual({
      state: 'ok', note: null, lead: null, badge: '問題なし',
      localVersion: '2.1.292', verifiedVersion: '2.1.292', count: 0, stops: null, rows: null, report: null,
    });
  });
  it('未確認の版は、ローカルの版と確かめた版を出し、止めていないと言う', () => {
    expect(presentCompat(ja, { verifiedVersion: '2.1.292', localVersion: '2.1.300', driftCount: 0 }, null, '')).toEqual({
      state: 'unverified', note: '2.1.300（検証済みのバージョンは 2.1.292）', lead: '未検証のバージョンです。無効にした機能はありません', badge: '未検証のバージョン',
      localVersion: '2.1.300', verifiedVersion: '2.1.292', count: 0, stops: null, rows: null, report: null,
    });
  });
  it('ずれの中身が到着する前は、件数だけを出して読み込み中と言う', () => {
    expect(presentCompat(ja, SUM, null, '')).toEqual({
      state: 'drift', note: '変更点 3 件（2.1.300）', lead: '変更点の詳細を読み込み中…', badge: '変更点 3 件',
      localVersion: '2.1.300', verifiedVersion: '2.1.292', count: 3, stops: null, rows: null, report: null,
    });
  });
  it('止めた機能は機能ごとに 1 行にまとめて常に出し、表は 1 件ずつ到着した順に並べる', () => {
    const more: CompatDto = { ...DETAIL, drifts: [...DETAIL.drifts, drift('registry', 'status=thinking'), drift('screen', 'transcript-footer=(missing)')] };
    const p = presentCompat(ja, { ...SUM, driftCount: 5 }, more, '0.3.0');
    expect(p.stops).toEqual(['ターンの目次からターミナルの指示へのジャンプを無効にしています', 'アイドルのセッションの自動停止を無効にしています']);
    expect(p.lead).toBe('未知の形式に依存する機能だけを無効にしています。その他の機能は使えます');
    expect(p.rows).toHaveLength(5);
    expect(p.rows!.slice(0, 3)).toEqual([
      { key: 'screen:prompt-marker=(missing)', contract: '画面出力', value: 'prompt-marker=(missing)', version: '2.1.300', firstSeen: '10/07 14:02', stop: '目次からジャンプ' },
      { key: 'registry:status=compacting', contract: 'レジストリ', value: 'status=compacting', version: '2.1.300', firstSeen: '10/07 13:40', stop: 'アイドル時の自動停止' },
      { key: 'transcript:system.subtype=turn_summary', contract: 'トランスクリプト', value: 'system.subtype=turn_summary', version: '2.1.298', firstSeen: '10/06 22:15', stop: null },
    ]);
  });
  it('中身が到着していれば、件数は中身の数にそろえる', () => {
    expect(presentCompat(ja, { ...SUM, driftCount: 1 }, DETAIL, '')).toMatchObject({ count: 3, note: '変更点 3 件（2.1.300）', badge: '変更点 3 件' });
  });
  it('ずれはあっても止めた機能が無ければ、一覧を空にして、記録だけだと言う', () => {
    const only: CompatDto = { ...DETAIL, drifts: [drift('cli', 'subcommand.added=newcmd', { version: null }), drift('statusline', 'rate_limits.five_hour.resets_at=ms')] };
    const p = presentCompat(ja, { ...SUM, driftCount: 2 }, only, '');
    expect(p).toMatchObject({ state: 'drift', badge: '変更点 2 件', stops: [], lead: '未知の形式を記録しました。無効にした機能はありません' });
    expect(p.rows!.map((r) => [r.version, r.stop])).toEqual([['不明', null], ['2.1.300', null]]);
  });
  it('ローカルの版が分からなければ「不明」と書き、6 行目の件数には版を添えない', () => {
    expect(presentCompat(ja, { ...SUM, localVersion: null }, DETAIL, '')).toMatchObject({ state: 'drift', note: '変更点 3 件', localVersion: '不明' });
    expect(presentCompat(ja, { verifiedVersion: '2.1.292', localVersion: null, driftCount: 0 }, null, '')).toMatchObject({ state: 'ok', localVersion: '不明' });
  });
});

describe('compatReport', () => {
  it('ずれの一覧を、回数と最後に見た時刻も持つ Markdown の表にする', () => {
    expect(compatReport(ja, SUM, DETAIL.drifts, '0.3.0')).toBe([
      'Claude Code との互換性の変更点（hangar 0.3.0）',
      'インストール済みのバージョン 2.1.300、検証済みのバージョン 2.1.292',
      '',
      '| 確認項目 | 値 | バージョン | 回数 | 初回検出 | 最終検出 | 無効にした機能 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '| 画面出力 | `prompt-marker=(missing)` | 2.1.300 | 2 | 2026-10-07 14:02 | 2026-10-07 14:09 | 目次からジャンプ |',
      '| レジストリ | `status=compacting` | 2.1.300 | 5 | 2026-10-07 13:40 | 2026-10-07 14:05 | アイドル時の自動停止 |',
      '| トランスクリプト | `system.subtype=turn_summary` | 2.1.298 | 9 | 2026-10-06 22:15 | 2026-10-07 14:01 | なし |',
    ].join('\n'));
    expect(presentCompat(ja, SUM, DETAIL, '0.3.0').report).toBe(compatReport(ja, SUM, DETAIL.drifts, '0.3.0'));
  });
  it('値の縦棒と改行で表が崩れず、バッククォートのある値は 2 つで囲む。hangar の版が無ければ頭に書かない', () => {
    const text = compatReport(ja, { ...SUM, localVersion: null }, [drift('transcript', 'type=a|b\nc'), drift('cli', 'subcommand.added=x`y', { version: null })], '');
    const lines = text.split('\n');
    expect(lines.slice(0, 2)).toEqual(['Claude Code との互換性の変更点', 'インストール済みのバージョン 不明、検証済みのバージョン 2.1.292']);
    expect(lines[5]).toBe('| トランスクリプト | `type=a\\|b c` | 2.1.300 | 1 | 2026-10-07 14:02 | 2026-10-07 14:09 | なし |');
    expect(lines[6]).toBe('| CLI | `` subcommand.added=x`y `` | 不明 | 1 | 2026-10-07 14:02 | 2026-10-07 14:09 | なし |');
  });
});

describe('準備の確かめの compat（readinessCompat）', () => {
  it('compat があればそれを返し、compat の無い古いサーバーの答えでは undefined を返す', () => {
    const r = { compat: SUM } as ReadinessDto;
    expect(readinessCompat(r)).toBe(SUM);
    const { compat: _drop, ...older } = r;
    expect(readinessCompat(older as ReadinessDto)).toBeUndefined();
  });
});

describe('英語', () => {
  it('日本語を出さず、件数は単数と複数を使い分ける', () => {
    const p = presentCompat(en, SUM, DETAIL, '0.3.0');
    expect(p).toMatchObject({ note: '3 changes (2.1.300)', badge: '3 changes', lead: 'Only features that rely on unknown formats are disabled; everything else keeps running' });
    expect(p.stops).toEqual(['Jumping from the turn outline to the instruction in the terminal is disabled', 'Automatically stopping idle sessions is disabled']);
    expect(p.rows!.map((r) => [r.contract, r.stop])).toEqual([['Screen output', 'Jump from outline'], ['Registry', 'Auto-stop when idle'], ['Transcript', null]]);
    expect(presentCompat(en, { ...SUM, driftCount: 1 }, null, '').badge).toBe('1 change');
    expect(presentCompat(en, { ...SUM, driftCount: 0, localVersion: null }, null, '')).toMatchObject({ localVersion: 'Unknown', note: null, badge: 'No issues' });
  });
  it('報告用の文も英語で出る', () => {
    const lines = compatReport(en, { ...SUM, localVersion: null }, DETAIL.drifts, '0.3.0').split('\n');
    expect(lines.slice(0, 4)).toEqual(['Claude Code compatibility changes (hangar 0.3.0)', 'Installed version Unknown, verified version 2.1.292', '', '| Check | Value | Version | Count | First seen | Last seen | Disabled features |']);
    expect(lines[7]).toBe('| Transcript | `system.subtype=turn_summary` | 2.1.298 | 9 | 2026-10-06 22:15 | 2026-10-07 14:01 | None |');
    expect(lines.join('\n')).not.toMatch(/[ぁ-んァ-ヶ一-龠]/);
  });
});
