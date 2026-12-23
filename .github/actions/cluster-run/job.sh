#!/bin/bash
# クラスタの計算機で走る（remote.sh が .cluster-run/job.sh として送る）。
# Node を置き場から用意し、git の作業ツリーを作り直してから、送られたコマンドを実行し、終了コードを CLU_OUT/rc に残す。
set -uo pipefail
. .cluster-run/env.sh
# 下で作業ツリーを手元のディスクへ写して移るので、置き場のパスは絶対パスにしておく。
CLU_OUT="$(cd "${CLU_OUT}" && pwd)"
root="$(dirname "$(dirname "${CLU_OUT}")")"   # CLU_OUT は <置き場>/jobs/<ID>
ci="${root}/ci"
mkdir -p "${ci}"

finish() { echo "$1" > "${CLU_OUT}/rc"; exit "$1"; }

# Node は置き場の ci/ に版ごとに置き、次から使い回す。同時に走るジョブが同じ版を落とさないよう、ロックを取る。
node_dir() { ls -d "${ci}"/node-v"${NODE_MAJOR}".*-linux-x64 2>/dev/null | sort -V | tail -1; }
if [ -z "$(node_dir)" ]; then
  (
    flock 9
    if [ -z "$(node_dir)" ]; then
      base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
      tarball="$(curl -fsS "${base}/" | grep -o "node-v${NODE_MAJOR}[0-9.]*-linux-x64.tar.gz" | head -1)"
      curl -fsSL "${base}/${tarball}" | tar xz -C "${ci}"
    fi
  ) 9>"${ci}/.node-${NODE_MAJOR}.lock" || finish 1
fi
export PATH="$(node_dir)/bin:${PATH}"
export npm_config_cache="${ci}/npm-cache"
echo "node $(node --version)、計算機 $(hostname)、CPU $(nproc)"

if [ "${TMUX_REQ}" = true ]; then
  tmux -V || { echo "tmux が無い。tmux に依存する試験が黙って飛ぶので落とす" >&2; finish 1; }
fi

# 送られた作業ツリーは置き場（/data、ネットワークのディスク）にある。ほかの転送で置き場が混むと、リポジトリを読む試験が
# 時間の上限に当たった（2026-12-24）。計算機の手元のディスクへ写し、npm ci と試験はそこで走らせる。終われば消す。
work="$(mktemp -d "${TMPDIR:-/tmp}/hangar-ci.XXXXXX")" || finish 1
trap 'rm -rf "${work}"' EXIT
tar cf - . | tar xf - -C "${work}" || finish 1
cd "${work}"

# clu は .git を送らない。git の作業ツリーを前提にする試験があるので、送られた中身で作り直す。
git init -q
git add -A -- . ':!.cluster-run'
git -c user.name=ci -c user.email=ci@localhost commit -q --no-verify -m ci

bash -eo pipefail .cluster-run/command.sh
finish $?
