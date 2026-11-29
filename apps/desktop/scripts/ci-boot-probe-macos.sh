#!/bin/bash
# まっさらな Mac（Node も tmux も無い）で、入れたアプリ本体が失敗のカードを出すことを確かめる。CI の desktop ジョブが呼ぶ。
# 使い方: bash apps/desktop/scripts/ci-boot-probe-macos.sh [--hide-system-node] [--port <n>] <Hangar.app> <成果物の保存先>
#
# build した .app を一時の場所へコピーし、Node が見つからない状態で起動する。
#   一時のホーム（HOME と HANGAR_HOME）、settings.json の nodePath は無いパス、PATH は最小にし、ほかの環境は渡さない（env -i）。
#   --hide-system-node を付けると、Rust 側が探す場所のうちホームの外のもの（node.rs の UNIX_NODE_PLACES）にある node を、終わるまで脇へ退ける（sudo）。
#   ランナーには Homebrew の Node が入っていて、そのままでは Rust 側が見つけてしまう。この Mac では付けない。
# Rust 側には HANGAR_BOOT_PROBE で書き出しの先を渡す。起動画面が描いた様子を Rust 側がそこへ書き（bootprobe.rs）、
# boot-probe-check.ts が、カードが出て種類が node-missing（Node が無いときの専用のカード）、詳細が「Node <版>」を含む文になるまで待つ（上限 60 秒）。
# 画面を撮れれば boot-screen.png を、Rust 側の記録（desktop.log）と一緒に成果物の保存先に残す。撮れなくても落とさない。
set -u

hide=0
port=4177
while [ $# -gt 0 ]; do
  case "$1" in
    --hide-system-node) hide=1; shift ;;
    --port) port="$2"; shift 2 ;;
    *) break ;;
  esac
done
if [ $# -ne 2 ]; then
  echo "使い方: ci-boot-probe-macos.sh [--hide-system-node] [--port <n>] <Hangar.app> <成果物の保存先>" >&2
  exit 2
fi
app="$1"
out="$2"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
# Rust 側（Tauri）は、実行ファイルのパスにシンボリックリンクが混じると、リソースの場所を決められずに落ちる。
# mktemp のディレクトリ（/var/folders/...）の /var はリンクなので、実の名前に直してから使う。
work="$(cd "$(mktemp -d)" && pwd -P)"

# Rust 側が探す場所のうち、ホームの外にあるもの（node.rs の UNIX_NODE_PLACES の / で始まるもの）。ホームの中のものは一時のホームで外れる。
# 版ごとのディレクトリ（Homebrew の node@N の入れ先）は glob で広げる。当たらない glob はそのまま残り、下の -e で落ちる。
places=( /opt/homebrew/bin/node /usr/local/bin/node /opt/homebrew/opt/*/bin/node /usr/local/opt/*/bin/node )
hidden=()
pid=""
cleanup() {
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    kill -9 "$pid" 2>/dev/null
  fi
  # 退けた逆の順に戻す。
  for ((i = ${#hidden[@]} - 1; i >= 0; i--)); do
    p="${hidden[$i]}"
    sudo mv "$p.hidden-by-ci" "$p" && echo "戻した: $p"
  done
  # コピーした .app と一時のホームを消す。成果物の保存先（out）には触らない。
  [ -n "$work" ] && [ -d "$work" ] && rm -rf "$work"
}
trap cleanup EXIT

# 誰かが既にポートで応えていると、Rust 側はそれを採って Node を探さない。
if curl -s -m 2 "http://127.0.0.1:$port/health" >/dev/null; then
  echo "アプリ本体を起動する前から $port が応えている" >&2
  exit 1
fi

if [ "$hide" = 1 ]; then
  for p in "${places[@]}"; do
    if [ -e "$p" ] || [ -L "$p" ]; then
      sudo mv "$p" "$p.hidden-by-ci" || exit 1
      hidden+=("$p")
      echo "脇へ退けた: $p"
    fi
  done
fi

ditto "$app" "$work/Hangar.app" || exit 1
mkdir -p "$work/home" "$work/hangar-home"
printf '{ "nodePath": "%s" }\n' "$work/no-such-node" >"$work/hangar-home/settings.json"

# カードが出るまでの時間を記録に残す（起動してから、ページがカードを描いて書き出すまで。書き出しは 250ms ごとに読む）。
started=$(node -e 'console.log(Date.now())')
/usr/bin/env -i HOME="$work/home" USER="${USER:-runner}" TMPDIR="${TMPDIR:-/tmp}" \
  HANGAR_HOME="$work/hangar-home" HANGAR_BOOT_PROBE="$out/probe.json" \
  PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  "$work/Hangar.app/Contents/MacOS/hangar-desktop" >"$out/stdout.log" 2>&1 &
pid=$!
echo "アプリ本体を起動した（pid ${pid}）"

rc=0
node --experimental-strip-types --no-warnings "$here/boot-probe-check.ts" wait "$out/probe.json" \
  --kind node-missing --detail 'Node [0-9]+' --timeout 60 --pid "$pid" || rc=$?
echo "カードが出るまで: $(( $(node -e 'console.log(Date.now())') - started ))ms（アプリ本体を起動してから）"

# カードが描き終わるのを少し待ってから撮る。ランナーで画面の収録が許されていなければ撮れない。
sleep 1
if screencapture -x "$out/boot-screen.png" 2>"$out/screencapture.err" && [ -s "$out/boot-screen.png" ]; then
  echo "画面を撮った: boot-screen.png"
else
  echo "::warning::画面を撮れなかった（$(cat "$out/screencapture.err" 2>/dev/null)）"
fi

log="$work/hangar-home/desktop.log"
if [ -f "$log" ]; then
  cp "$log" "$out/desktop.log"
  echo "--- desktop.log ---"
  tail -40 "$log"
  # Rust 側が Node を見つけてサーバを起動したなら、探す場所が増えたか、ランナーの Node を退けきれていない。
  if grep -q '\[desktop\] node ' "$log"; then
    echo "Rust 側が Node を見つけた: $(grep '\[desktop\] node ' "$log" | head -1)" >&2
    echo "node.rs の探す場所が増えたなら、このスクリプトの places も合わせる" >&2
    rc=1
  fi
fi
exit "$rc"
