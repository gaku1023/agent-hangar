#!/bin/bash
# 自作の証明書で codesign が署名できるように、署名する機械を整える。
# macOS 26 の CI のランナーでは、これをしないと codesign が「no identity found」で落ちた（実測）。
#   1. 証明書をコード署名用に信頼する（信頼されていない証明書は「有効な識別」に数えられない）。
#   2. 秘密鍵の入ったキーチェーンを、ユーザーの検索リストの先頭に足す。
# 1 は機械全体（System のキーチェーン、管理者の信頼設定）を書き換える。使い捨ての CI のランナーで使う想定で、
# この Mac で走らせるなら、信頼を外す手順（docs/signing.md）も一緒に読む。
# macOS 27 以降は、1 をしなくても署名できる（実測）。しかも 27 では信頼の変更が sudo でも認可のダイアログを求め、
# 画面のある CI の VM ではダイアログを待って止まる。そのため 27 以降は 1 を飛ばす。
#
# 使い方: bash prepare-signing-keychain.sh --cer <公開の証明書> --keychain <キーチェーンのパス>
# sudo を使う。パスワードの尋ね方は sudo に任せる（CI では不要）。
set -euo pipefail

CER=""; KC=""
while [ $# -gt 0 ]; do
  case "$1" in
    --cer) CER="${2:?--cer に公開の証明書を渡す}"; shift 2 ;;
    --keychain) KC="${2:?--keychain にパスを渡す}"; shift 2 ;;
    *) echo "知らない引数: $1" >&2; exit 2 ;;
  esac
done
[ -f "$CER" ] || { echo "証明書が無い: $CER" >&2; exit 1; }
[ -e "$KC" ] || { echo "キーチェーンが無い: $KC" >&2; exit 1; }

MAJOR="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)"
case "$MAJOR" in ''|*[!0-9]*) MAJOR=0 ;; esac
if [ "$MAJOR" -lt 27 ]; then
  sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$CER"
fi

# 検索リストの先頭に足す。もとの並びは保つ。
EXISTING=()
while IFS= read -r line; do
  line="${line#"${line%%[![:space:]]*}"}"; line="${line%\"}"; line="${line#\"}"
  [ -n "$line" ] && EXISTING+=("$line")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$KC" ${EXISTING[@]+"${EXISTING[@]}"}
if [ "$MAJOR" -lt 27 ]; then
  echo "整えた: 信頼（codeSign）と、検索リストへのキーチェーン $KC"
else
  echo "整えた: 検索リストへのキーチェーン ${KC}（macOS ${MAJOR} は信頼を足さない）"
fi
