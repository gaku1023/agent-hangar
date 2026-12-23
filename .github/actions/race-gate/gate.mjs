// 並走の判定（2026-12-24）。ci.yml の check などは、GitHub の実行機（hosted）と手元（self）の 2 本で同時に走る。
// このスクリプトは、必須のチェックの名前（TARGET）を名乗る判定のジョブの中で動き、
// 同じ実行の「TARGET (hosted)」「TARGET (self)」を見て、先に結果を出した方の合否をそのまま返す（RACE_MODE=any なら、どれかが通れば合格）。
// 取り消し（cancelled）と飛ばし（skipped）は結果に数えない。hosted の実行機が割り当てられずに取り消されても、もう 1 本を待つ。
// 依存なしの Node で動く（判定のジョブは checkout と Node だけで走らせる）。

const FAILED = new Set(['failure', 'timed_out']);

/** leg が落ちたか。leg には continue-on-error を付けるので、job の結論だけでなく step の結論も見る。 */
const failed = (j) => FAILED.has(j.conclusion) || (j.steps ?? []).some((s) => FAILED.has(s.conclusion));

/**
 * jobs は GitHub の「実行のジョブの一覧」（filter=latest）の jobs。
 * mode は first（先に結果を出した方で決める）か any（どれかが通れば合格、全部が通らずに終わったら不合格）。
 * 返り値の state は wait（まだ決まらない）、pass、fail のどれか。by は決め手の leg の名前。
 */
export function decide(jobs, target, mode = 'first') {
  const legs = jobs.filter((j) => j.name === `${target} (hosted)` || j.name === `${target} (self)`);
  if (legs.length === 0) return { state: 'wait' };
  const done = legs.filter((j) => j.status === 'completed');
  if (mode === 'any') {
    const ok = done.find((j) => j.conclusion === 'success' && !failed(j));
    if (ok) return { state: 'pass', by: ok.name, url: ok.html_url };
    if (done.length === legs.length) return { state: 'fail', by: legs.map((j) => `${j.name}=${j.conclusion}`).join(', ') };
    return { state: 'wait' };
  }
  const decisive = done
    .filter((j) => j.conclusion === 'success' || failed(j))
    .sort((a, b) => Date.parse(a.completed_at ?? '') - Date.parse(b.completed_at ?? ''));
  const first = decisive[0];
  if (first) return { state: failed(first) ? 'fail' : 'pass', by: first.name, url: first.html_url };
  if (done.length === legs.length) return { state: 'fail', by: legs.map((j) => `${j.name}=${j.conclusion}`).join(', ') };
  return { state: 'wait' };
}

async function main() {
  const { GITHUB_TOKEN, GITHUB_API_URL = 'https://api.github.com', GITHUB_REPOSITORY, GITHUB_RUN_ID, TARGET, RACE_MODE = 'first' } = process.env;
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !GITHUB_RUN_ID || !TARGET) {
    console.error('GITHUB_TOKEN、GITHUB_REPOSITORY、GITHUB_RUN_ID、TARGET が要る');
    process.exit(2);
  }
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/jobs?filter=latest&per_page=100`;
  let last = '';
  for (;;) {
    let r = { state: 'wait' };
    try {
      const res = await fetch(url, { headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: 'application/vnd.github+json' } });
      if (res.ok) r = decide((await res.json()).jobs ?? [], TARGET, RACE_MODE);
      else console.log(`ジョブの一覧を読めない（${res.status}）。続けて待つ`);
    } catch (e) {
      console.log(`ジョブの一覧を読めない（${e instanceof Error ? e.message : String(e)}）。続けて待つ`);
    }
    if (r.state === 'pass') {
      console.log(`合格：${r.by} が先に通った ${r.url ?? ''}`);
      return;
    }
    if (r.state === 'fail') {
      console.log(r.url ? `::error::不合格：${r.by} が先に落ちた ${r.url}` : `::error::不合格：通った leg が無いまま終わった（${r.by}）`);
      process.exit(1);
    }
    if (last !== 'wait') console.log(`${TARGET} (hosted) と ${TARGET} (self) の結果を待つ`);
    last = r.state;
    await new Promise((ok) => setTimeout(ok, 10_000));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
