import { BUILTIN_SUBCOMMANDS, SUBCOMMAND_NAME } from '../provider/claude-code/compat/cli.ts';
import { BUILTIN_CODEX_SUBCOMMANDS, CODEX_INTERCEPT_FLAGS } from '../provider/codex/compat/cli.ts';
import { BUILTIN_OPENCODE_SUBCOMMANDS, BUILTIN_OPENCODE_VALUE_FLAGS, OPENCODE_INTERCEPT_FLAGS } from '../provider/opencode/compat/cli.ts';
import { HANGAR_SOCKET } from '../tmux/servers.ts';
import { CLAUDE_PASSTHROUGH_FLAGS, UUID_PATTERN } from './shellPassthrough.ts';
import type { ShellCodexOptions, ShellOpencodeOptions, ShellScriptOptions } from './shellHook.ts';

/** PowerShell の単一引用符で囲む。中の ' は 2 つ重ねる。 */
export const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/** 引用符で囲んだ値を , で並べた配列の中身。 */
const list = (xs: readonly string[]): string => xs.map(psQuote).join(', ');

const subs = (xs: readonly string[] | undefined, builtin: readonly string[]): string[] => {
  const ok = (xs ?? builtin).filter((s) => SUBCOMMAND_NAME.test(s));
  return ok.length > 0 ? ok : [...builtin];
};

/** 値が glob（`=*` で終わるもの）かどうか。 */
const isGlob = (f: string): boolean => f.endsWith('*');

const PLAIN = "Invoke-AgentHangarPlain";

function claudeFunction(o: ShellScriptOptions): string {
  const exact = CLAUDE_PASSTHROUGH_FLAGS.filter((f) => !isGlob(f));
  const globs = CLAUDE_PASSTHROUGH_FLAGS.filter(isGlob);
  const test = [`$s -cin @(${list(exact)})`, ...globs.map((g) => `$s -clike ${psQuote(g)}`)].join(' -or ');
  return `
function claude {
  # 端末でないとき、HANGAR_NO_WRAP を立てたとき、psmux が無いときは包まない。
  if (-not (Test-AgentHangarWrap)) { ${PLAIN} 'claude' $args; return }
  # サブコマンドはそのまま渡す。一覧は hangar が起動のたびに claude --help から作る。
  if ($args.Count -gt 0 -and ([string]$args[0]) -cin @(${list(subs(o.subcommands, BUILTIN_SUBCOMMANDS))})) { ${PLAIN} 'claude' $args; return }
  $resume = ''
  $want = $false
  foreach ($a in $args) {
    $s = [string]$a
    if ($want) { $resume = $s; $want = $false; continue }
    # ここから後ろは本文なので見ない。
    if ($s -ceq '--') { break }
    # 対話でない起動、自分でバックグラウンドを選んだ起動、包むと意味が変わる起動、hangar が組み立てる引数と重なる起動はそのまま渡す。
    if (${test}) { ${PLAIN} 'claude' $args; return }
    if ($s -ceq '-r' -or $s -ceq '--resume') { $want = $true; $resume = '-' }
    elseif ($s -clike '--resume=*') { $resume = $s.Substring(9) }
  }
  # id を付けない -r と、検索の語を付けた -r は選ぶ画面を出すので、そのまま渡す。
  if ($resume -and $resume -cnotmatch ${psQuote(UUID_PATTERN)}) { ${PLAIN} 'claude' $args; return }
  Invoke-AgentHangarRun 'claude' $args
}
`;
}

function codexFunction(o: ShellCodexOptions): string {
  const longFlags = CODEX_INTERCEPT_FLAGS.filter((f) => f.startsWith('--'));
  return `
# codex のディレクトリを環境変数で変えているか。CODEX_ で始まる変数が 1 つでもあれば変えているとみる。
function Test-AgentHangarCodexEnv {
  return [bool](Get-ChildItem Env: | Where-Object { $_.Name -like 'CODEX_*' })
}

# ターミナルで対話として起動した codex を、hangar の tmux の中で起動し、すぐこのターミナルからつなぐ（ベータ）。
# hangar が写せる引数（プロンプト 1 つ、-m、-c、-s、-a、resume <ID>）だけなら包み、ほかのフラグやサブコマンドが 1 つでもあれば素の codex を起動する。
function codex {
  if (-not (Test-AgentHangarWrap)) { ${PLAIN} 'codex' $args; return }
  if (Test-AgentHangarCodexEnv) { ${PLAIN} 'codex' $args; return }
  $want = $false
  $pos = @()
  foreach ($a in $args) {
    $s = [string]$a
    # 値を取るフラグの次の語は値なので、サブコマンドやプロンプトと取り違えない。
    if ($want) { $want = $false; continue }
    if ($s -cin @(${list(subs(o.subcommands, BUILTIN_CODEX_SUBCOMMANDS))})) { ${PLAIN} 'codex' $args; return }
    if ($s -cin @(${list(CODEX_INTERCEPT_FLAGS)})) { $want = $true; continue }
    if (${longFlags.map((f) => `$s -clike ${psQuote(`${f}=*`)}`).join(' -or ')}) { continue }
    if ($s.StartsWith('-')) { ${PLAIN} 'codex' $args; return }
    $pos += $s
  }
  # 値の無い値を取るフラグと、2 つ目の位置引数は、そのまま渡す。resume は会話の ID が 1 つのときだけ送る。
  if ($want) { ${PLAIN} 'codex' $args; return }
  if ($pos.Count -gt 0 -and $pos[0] -ceq 'resume') {
    if ($pos.Count -ne 2 -or $pos[1] -cnotmatch ${psQuote(UUID_PATTERN)}) { ${PLAIN} 'codex' $args; return }
  } elseif ($pos.Count -gt 1) { ${PLAIN} 'codex' $args; return }
  Invoke-AgentHangarRun 'codex' $args
}
`;
}

function opencodeFunction(o: ShellOpencodeOptions): string {
  const values = new Set(o.valueFlags ?? BUILTIN_OPENCODE_VALUE_FLAGS);
  const withValue = OPENCODE_INTERCEPT_FLAGS.filter((f) => values.has(f));
  const longWithValue = withValue.filter((f) => f.startsWith('--'));
  const bare = OPENCODE_INTERCEPT_FLAGS.filter((f) => !values.has(f));
  const branches = [
    `if ($s -cin @(${list(subs(o.subcommands, BUILTIN_OPENCODE_SUBCOMMANDS))})) { ${PLAIN} 'opencode' $args; return }`,
    ...(withValue.length > 0 ? [`elseif ($s -cin @(${list(withValue)})) { $want = $s }`] : []),
    ...(longWithValue.length > 0 ? [`elseif (${longWithValue.map((f) => `$s -clike ${psQuote(`${f}=*`)}`).join(' -or ')}) { if ($s -clike '--session=*') { $sess = $s.Substring(10) } }`] : []),
    ...(bare.length > 0 ? [`elseif ($s -cin @(${list(bare)})) { }`] : []),
    `elseif ($s.StartsWith('-')) { ${PLAIN} 'opencode' $args; return }`,
    // ディレクトリでない位置引数（知らないサブコマンドなど）と、2 つ目の位置引数は、そのまま渡す。
    `else {
      if ($dir -or -not $s -or -not (Test-Path -LiteralPath $s -PathType Container)) { ${PLAIN} 'opencode' $args; return }
      $dir = $s
    }`,
  ];
  return `
# opencode のディレクトリや設定を環境変数で変えているか。変えていれば hangar の管理に入れない。
# OPENCODE_ で始まる変数は 1 つでもあれば変えているとみる。XDG のディレクトリは、既定と違う場所のときだけ変えているとみる。
function Test-AgentHangarOpencodeEnv {
  if (Get-ChildItem Env: | Where-Object { $_.Name -like 'OPENCODE_*' }) { return $true }
  $def = @{ XDG_DATA_HOME = '.local\\share'; XDG_CONFIG_HOME = '.config'; XDG_CACHE_HOME = '.cache'; XDG_STATE_HOME = '.local\\state' }
  foreach ($k in $def.Keys) {
    $v = [Environment]::GetEnvironmentVariable($k)
    if (-not $v) { continue }
    try {
      if ([IO.Path]::GetFullPath($v).TrimEnd('\\') -ne [IO.Path]::GetFullPath((Join-Path $HOME $def[$k])).TrimEnd('\\')) { return $true }
    } catch { return $true }
  }
  return $false
}

# ターミナルで対話として起動した opencode を、hangar の tmux の中で起動し、すぐこのターミナルからつなぐ（ベータ）。
# hangar が写せる引数（--auto、--prompt、-s、ディレクトリ 1 つ）だけなら包み、ほかのフラグやサブコマンドが 1 つでもあれば素の opencode を起動する。
function opencode {
  if (-not (Test-AgentHangarWrap)) { ${PLAIN} 'opencode' $args; return }
  if (Test-AgentHangarOpencodeEnv) { ${PLAIN} 'opencode' $args; return }
  $want = ''
  $sess = ''
  $dir = ''
  foreach ($a in $args) {
    $s = [string]$a
    # 値を取るフラグの次の語は値なので、ディレクトリやサブコマンドと取り違えない。
    if ($want) {
      if ($want -ceq '-s' -or $want -ceq '--session') { $sess = $s }
      $want = ''
      continue
    }
    ${branches.join('\n    ')}
  }
  # 値の無い値を取るフラグと、会話の ID の形でない -s は、そのまま渡す。
  if ($want) { ${PLAIN} 'opencode' $args; return }
  if ($sess -and $sess -cnotmatch '^ses_[0-9A-Za-z]+$') { ${PLAIN} 'opencode' $args; return }
  Invoke-AgentHangarRun 'opencode' $args
}
`;
}

/**
 * PowerShell 用の包み方の本体（<home>\\shell\\hangar.ps1）。zsh 版（shellHook.ts の shellScript）と同じ振る舞いにする。
 * 素の起動は、関数ではなく実体のコマンドを Get-Command -CommandType で引いて呼ぶ（zsh の command claude の代わり）。
 * 本体は BOM 付きの UTF-8 で書く（Windows PowerShell 5.1 は BOM の無い UTF-8 を ANSI として読むため。ensureShellScript が付ける）。
 * 引数と環境変数は base64 にして送る（5.1 は外部コマンドへの引数の内側の " を落とすため）。
 */
export function powershellScript(o: ShellScriptOptions): string {
  return `# agent-hangar が置くファイルです。hangar が起動のたびに書き直すので、手で直しても戻ります。
# ターミナルで起動した claude を、hangar の tmux（psmux）の中で起動し、すぐこのターミナルからつなぎます。
# そうしておくと、hangar からも同じセッションを開けます。
# 抜けるときは claude を終えるか、Ctrl+B の後に D で切り離します。切り離したものは hangar から開けます。
# 1 回だけ包まずに起動するときは $env:HANGAR_NO_WRAP=1 を設定するか、実体のコマンドを直接呼びます。ずっとやめるときは hangar shell uninstall です。

$global:AgentHangarUrl = ${psQuote(o.url)}
$global:AgentHangarTokenFile = ${psQuote(o.tokenFile)}
$global:AgentHangarMux = ${psQuote(o.tmuxPath ?? '')}
$global:AgentHangarSocket = ${psQuote(HANGAR_SOCKET)}

# 文字列を UTF-8 の base64 にする。
function Get-AgentHangarBase64([string]$Text) {
  return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Text))
}

# 包まずに、実体のコマンドをそのまま起動する。
function Invoke-AgentHangarPlain {
  param([string]$Name, [object[]]$Rest)
  $cmd = Get-Command $Name -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $cmd) { Write-Error "$Name が見つかりません。"; return }
  & $cmd.Source @Rest
}

# 包んでよい起動か。端末でないとき（パイプやスクリプトの中）、HANGAR_NO_WRAP を立てたとき、psmux が無いときは包まない。
function Test-AgentHangarWrap {
  if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { return $false }
  if ($env:HANGAR_NO_WRAP) { return $false }
  if (-not $global:AgentHangarMux) { return $false }
  return [bool](Test-Path -LiteralPath $global:AgentHangarMux -PathType Leaf)
}

# hangar に起動を頼み、つなぐ tmux のセッション名を返す。頼めなければ $null。
# 作業ディレクトリ、引数、環境変数は base64 にして送る。引数と環境変数は NUL で区切る。
# opencode と codex は本文に agent を足し、環境変数は送らない（hangar が自分の空の環境で起動する）。待つ上限も長くする。
# 断られたときは理由を 1 行見せる。つながらないときは黙る。
function Invoke-AgentHangarLaunch {
  param([string]$Agent, [object[]]$Rest)
  $ProgressPreference = 'SilentlyContinue'
  if (-not (Test-Path -LiteralPath $global:AgentHangarTokenFile -PathType Leaf)) { return $null }
  try { $tok = (Get-Content -LiteralPath $global:AgentHangarTokenFile -Raw).Trim() } catch { return $null }
  $nul = [string][char]0
  $cwd = Get-AgentHangarBase64 (Get-Location -PSProvider FileSystem).ProviderPath
  $argText = ''
  if ($Rest -and $Rest.Count -gt 0) { $argText = (@($Rest | ForEach-Object { [string]$_ }) -join $nul) }
  $envText = ''
  $max = 10
  if ($Agent -eq 'claude') {
    $pairs = foreach ($e in [Environment]::GetEnvironmentVariables().GetEnumerator()) { if (-not ([string]$e.Key).StartsWith('=')) { "$($e.Key)=$($e.Value)" + $nul } }
    $envText = ($pairs -join '')
  } else { $max = 90 }
  $body = [ordered]@{ cwd = $cwd; args = (Get-AgentHangarBase64 $argText); env = (Get-AgentHangarBase64 $envText) }
  if ($Agent -ne 'claude') { $body['agent'] = $Agent }
  $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress))
  try {
    $r = Invoke-RestMethod -Uri "$($global:AgentHangarUrl)/api/runs/terminal" -Method Post -Headers @{ Authorization = "Bearer $tok" } -ContentType 'application/json' -Body $bytes -TimeoutSec $max
  } catch {
    $why = $null
    try { if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $why = ($_.ErrorDetails.Message | ConvertFrom-Json).error } } catch { }
    if (-not $why) {
      try {
        $resp = $_.Exception.Response
        if ($resp) { $why = ((New-Object IO.StreamReader($resp.GetResponseStream())).ReadToEnd() | ConvertFrom-Json).error }
      } catch { }
    }
    if ($why) { [Console]::Error.WriteLine("hangar では開けないため、通常の \${Agent} を起動します（\${why}）") }
    return $null
  }
  $name = [string]$r.tmuxName
  if ($name -cmatch '^hangar-[0-9a-f]+$') { return $name }
  return $null
}

# 包む起動を hangar に頼み、返った tmux につなぐ。頼めなければ素のコマンドを起動する。
# すでに tmux の中なら入れ子にしない。hangar の専用のサーバ（-L hangar）の中なら switch-client で移り、ほかの tmux の中なら素のコマンドにする。
function Invoke-AgentHangarRun {
  param([string]$Name, [object[]]$Rest)
  $inside = $false
  if ($env:TMUX) {
    $sock = ($env:TMUX -split ',')[0]
    if ((Split-Path -Leaf $sock) -ceq $global:AgentHangarSocket) { $inside = $true } else { ${PLAIN} $Name $Rest; return }
  }
  $session = Invoke-AgentHangarLaunch $Name $Rest
  if (-not $session) { ${PLAIN} $Name $Rest; return }
  if ($inside) { & $global:AgentHangarMux -L $global:AgentHangarSocket switch-client -t "=$session"; return }
  & $global:AgentHangarMux -L $global:AgentHangarSocket attach -t "=$session"
}
${claudeFunction(o)}${o.opencode ? opencodeFunction(o.opencode) : ''}${o.codex ? codexFunction(o.codex) : ''}`;
}
