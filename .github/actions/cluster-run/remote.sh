#!/bin/bash
# 自前の実行機（受け）で走る。取り出した作業ツリーを clu で計算機のクラスタへ送り、終わるまでログを流して、終了コードを返す。
# 受けの実行機には clu と、クラスタの頂点（CLU_HOST、既定 headnode01）へ入る ssh の設定が要る。
# GitHub の token はクラスタへ渡さない。送るのは作業ツリーのファイルと、下で書く .cluster-run/ だけである。
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
host="${CLU_HOST:-headnode01}"
cd "${GITHUB_WORKSPACE}"

# clu は作業ツリーの追跡中と未追跡のファイル（.gitignore の物を除く）を送るので、コマンドと条件をここに書いて一緒に送る。
mkdir -p .cluster-run
printf '%s\n' "${RUN}" > .cluster-run/command.sh
printf 'NODE_MAJOR=%q\nTMUX_REQ=%q\n' "${NODE_MAJOR}" "${TMUX_REQ}" > .cluster-run/env.sh
cp "${here}/job.sh" .cluster-run/job.sh

submitted="$(clu run -c "${CPUS}" --mem="${MEM}" .cluster-run/job.sh 2>&1)"
echo "${submitted}"
id="$(printf '%s\n' "${submitted}" | sed -n 's/^job \([0-9][0-9]*\)$/\1/p' | tail -1)"
out="$(printf '%s\n' "${submitted}" | grep -o '/[^ ]*/jobs/[0-9][0-9]*' | tail -1)"
if [ -z "${id}" ] || [ -z "${out}" ]; then
  echo "::error::clu run の出力からジョブの番号と出力先を読めない" >&2
  exit 1
fi

# GitHub で取り消されたら、クラスタのジョブも取り消す。
trap 'echo "取り消しを受けたので clu のジョブ ${id} を止める"; clu cancel "${id}" || true; exit 1' INT TERM

rsh() { ssh -o BatchMode=yes "${host}" "$@"; }
off=0
gone=0
while :; do
  sleep 15
  # 増えた分のログを流す（slurm.out は計算機の標準出力と標準エラー）
  n="$( { rsh "tail -c +$((off + 1)) '${out}/slurm.out' 2>/dev/null" || true; } | tee /dev/stderr | wc -c)"
  off=$((off + n))
  if rc="$(rsh "cat '${out}/rc' 2>/dev/null")" && [ -n "${rc}" ]; then
    exit "${rc}"
  fi
  # rc が無いまま列からも消えたら、メモリ超過などで止められた。2 回続けて確かめてから落とす。
  # 一覧は変数に受けてから探す。pipefail の下で clu st を grep -q へ流すと、grep が先に抜けて clu st が SIGPIPE で終わり、
  # 走っているジョブを「列に無い」と読んでしまう。一覧を取れなかった回（ssh の失敗など）は数えない。
  st="$(clu st 2>/dev/null)" || continue
  re="(^|[^0-9])${id}([^0-9]|\$)"
  if [[ "${st}" =~ ${re} ]]; then
    gone=0
  else
    gone=$((gone + 1))
    if [ "${gone}" -ge 2 ]; then
      echo "::error::clu のジョブ ${id} が終了コードを残さずに終わった" >&2
      clu log "${id}" || true
      exit 1
    fi
  fi
done
