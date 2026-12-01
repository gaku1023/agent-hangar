/**
 * claude の包みが、包まずにそのまま渡すフラグ。zsh の本体と PowerShell の本体の両方がこの 1 か所から作る。
 * 対話でない起動、自分でバックグラウンドを選んだ起動、包むと意味が変わる起動、hangar が組み立てる引数と重なる起動である。
 * `=*` で終わるものは、`=` の後ろに値の付いた形（ワイルドカード）である。
 */
export const CLAUDE_PASSTHROUGH_FLAGS: readonly string[] = [
  '-p', '--print', '-h', '--help', '-v', '--version', '--bg', '--background', '-c', '--continue',
  '--cloud', '--cloud=*', '--fork-session', '--teleport', '--teleport=*', '--from-pr', '--from-pr=*',
  '--remote-control', '--rc', '--session-id', '--session-id=*',
  '--append-system-prompt', '--append-system-prompt=*', '--append-system-prompt-file', '--append-system-prompt-file=*',
];

/** 会話の ID（UUID）の形。resume に渡してよいのはこの形だけである。 */
export const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
