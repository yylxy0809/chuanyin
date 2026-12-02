# cy 的 PowerShell 版薄启动器（Windows 自带 PowerShell 5.1 即可，不需要 Node，也不需要编译）。
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File cy.ps1 <参数...>
#
# 给没有 cy.exe（原生启动器）也没有 node 的场合兜底，例如手工写客户端 MCP 配置时。逻辑与 cy-launch.mjs、
# packages/cli/launcher/ 下的 cy.exe（C#）、cy（sh）相同，<CY_HOME>\bin 的布局一致：
#   versions\cy-<版本>-<sha256 前 12 位>.exe、current.json（指针）、install.lock（安装锁）。
# 指针可用就直接运行；否则取锁 -> 读 <Hub>/dl/single-manifest.json -> 下载（gzip 优先）-> 校验 sha256 -> 原子替换指针。
# hook 角色不等下载。常驻进程 cyd 由程序自己（mcp 角色启动时）拉起，cyd 自带单实例保护。
# 本文件由构建脚本加上 UTF-8 BOM 输出（PowerShell 5.1 读无 BOM 的文件按系统代码页解释，中文会乱）。
$ErrorActionPreference = 'Stop'
$ManifestName = 'single-manifest.json'
$LockStaleMinutes = 15

function Say([string]$msg) { [Console]::Error.WriteLine("cy: $msg") }

function EnvValue([string]$name) {
  $v = [Environment]::GetEnvironmentVariable($name)
  if ($null -eq $v -or $v.Trim() -eq '') { return $null }
  return $v.Trim()
}

$CyHome = EnvValue 'CY_HOME'
if (-not $CyHome) { $CyHome = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cy' }
$CyHome = [IO.Path]::GetFullPath($CyHome)
$BinDir = Join-Path $CyHome 'bin'
$VersionsDir = Join-Path $BinDir 'versions'
$Pointer = Join-Path $BinDir 'current.json'
$LockPath = Join-Path $BinDir 'install.lock'
$SelfDir = $PSScriptRoot

function ReadPointer {
  try { return (Get-Content -LiteralPath $Pointer -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

# 指针指向的可用程序：文件名里的版本、校验和前缀与指针一致，大小对得上
function CurrentTarget {
  $p = ReadPointer
  if ($null -eq $p -or -not $p.file -or -not $p.version -or -not $p.sha256) { return $null }
  if ($p.file -notmatch '^cy-([0-9A-Za-z.+_-]+)-([0-9a-f]{12})(\.exe)?$') { return $null }
  if ($Matches[1] -ne $p.version -or $Matches[2] -ne $p.sha256.Substring(0, 12)) { return $null }
  $full = Join-Path $VersionsDir $p.file
  $fi = New-Object IO.FileInfo $full
  if (-not $fi.Exists -or $fi.Length -ne [long]$p.size) { return $null }
  if ((EnvValue 'CY_LAUNCHER_VERIFY') -eq '1') {
    if ((Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToLowerInvariant() -ne $p.sha256) { return $null }
  }
  return $full
}

function IsHttp([string]$s) { return $s -match '^https?://' }

function ResolveSource {
  $s = EnvValue 'CY_DIST_URL'
  if (-not $s) {
    foreach ($k in @('CY_HUB_URL', 'CLAUDE_PLUGIN_OPTION_HUB_URL')) {
      $h = EnvValue $k
      if ($h -and -not $h.StartsWith('${')) { return $h.TrimEnd('/') + '/dl/single-manifest.json' }
    }
  }
  if (-not $s) {
    $f = Join-Path $SelfDir 'cy.source'
    if (Test-Path -LiteralPath $f) {
      foreach ($line in (Get-Content -LiteralPath $f -Encoding UTF8)) {
        $t = $line.Trim()
        if ($t -ne '' -and -not $t.StartsWith('#')) { $s = $t; break }
      }
    }
  }
  if (-not $s) { $p = ReadPointer; if ($p -and $p.source) { $s = [string]$p.source } }
  if (-not $s) { return $null }
  if (IsHttp $s) { if ($s.EndsWith('/')) { return $s + $ManifestName } else { return $s } }
  if ($s -match '^file://') { $s = ([Uri]$s).LocalPath }
  $s = [IO.Path]::GetFullPath($s)
  if (Test-Path -LiteralPath $s -PathType Container) { return Join-Path $s $ManifestName }
  return $s
}

function Sibling([string]$source, [string]$name) {
  if (IsHttp $source) { return (New-Object Uri ((New-Object Uri $source), $name)).ToString() }
  return Join-Path (Split-Path -Parent $source) $name
}

function PlatformTag {
  $o = EnvValue 'CY_PLATFORM'
  if ($o) { return $o }
  $arch = $env:PROCESSOR_ARCHITEW6432
  if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
  if ($arch -eq 'ARM64') { return 'win-arm64' }
  return 'win-x64'
}

function Sha256Of([string]$file) { return (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() }

function Fetch([string]$url, [string]$dest) {
  if (IsHttp $url) {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch { }
    $wc = New-Object Net.WebClient
    $wc.Headers['User-Agent'] = 'cy-launcher'
    $wc.Encoding = [Text.Encoding]::UTF8
    try { $wc.DownloadFile($url, $dest) } finally { $wc.Dispose() }
  } else {
    Copy-Item -LiteralPath $url -Destination $dest -Force
  }
}

function TryLock {
  try {
    $fs = New-Object IO.FileStream($LockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]'ReadWrite, Delete')
    $b = [Text.Encoding]::ASCII.GetBytes("$PID $([DateTime]::UtcNow.ToString('o'))`n")
    $fs.Write($b, 0, $b.Length)
    $fs.Dispose()
    return $true
  } catch [IO.IOException] {
    try {
      if (([DateTime]::UtcNow - [IO.File]::GetLastWriteTimeUtc($LockPath)).TotalMinutes -gt $LockStaleMinutes) { Remove-Item -LiteralPath $LockPath -Force }
    } catch { }
    return $false
  }
}

function Install([string]$source) {
  $tmpManifest = Join-Path $BinDir ".manifest-$PID"
  try {
    Fetch $source $tmpManifest
    $m = Get-Content -LiteralPath $tmpManifest -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    throw "读不到 ${source}：$($_.Exception.Message)"
  } finally {
    Remove-Item -LiteralPath $tmpManifest -Force -ErrorAction SilentlyContinue
  }
  if ($m.kind -ne 'cy-single' -or $m.schema -ne 1 -or -not $m.version) { throw "$source 不是合法的下载清单" }
  $tag = PlatformTag
  $art = $m.artifacts | Where-Object { $_.platform -eq $tag } | Select-Object -First 1
  if (-not $art) { throw "Hub 上还没有适合本机（$tag）的程序（清单版本 $($m.version)）" }
  $sha = ([string]$art.sha256).ToLowerInvariant()
  if ($sha -notmatch '^[0-9a-f]{64}$' -or [string]$art.name -notmatch '^[0-9A-Za-z][0-9A-Za-z.+_-]*$') { throw '清单里的条目不完整' }
  $size = [long]$art.size
  $gz = ($art.gzName -and $art.gzSha256 -and $art.gzSize)
  New-Item -ItemType Directory -Force -Path $VersionsDir | Out-Null
  $fileName = "cy-$($m.version)-$($sha.Substring(0, 12)).exe"
  $file = Join-Path $VersionsDir $fileName
  $have = (Test-Path -LiteralPath $file) -and ((Get-Item -LiteralPath $file).Length -eq $size) -and ((Sha256Of $file) -eq $sha)
  if (-not $have) {
    if ($gz) { $name = [string]$art.gzName; $wantSha = ([string]$art.gzSha256).ToLowerInvariant(); $wantSize = [long]$art.gzSize; $part = "$file.gz.part" }
    else { $name = [string]$art.name; $wantSha = $sha; $wantSize = $size; $part = "$file.part" }
    $url = Sibling $source $name
    Say ("正在下载传音程序 {0}（{1:0.0} MB）..." -f $m.version, ($wantSize / 1MB))
    $err = $null
    for ($i = 0; $i -lt 3; $i++) {
      try {
        Fetch $url $part
        $got = (Get-Item -LiteralPath $part).Length
        if ($got -ne $wantSize) { throw "下载不完整：$got/$wantSize 字节" }
        $gotSha = Sha256Of $part
        if ($gotSha -ne $wantSha) { throw "校验和不匹配（应为 $wantSha，实际 $gotSha），已丢弃下载的文件" }
        $err = $null
        break
      } catch {
        $err = $_.Exception.Message
        Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds (300 * ($i + 1))
      }
    }
    if ($err) { throw "从 $url 下载失败：$err" }
    $tmp = "$file.new-$PID"
    try {
      if ($gz) {
        $src = [IO.File]::OpenRead($part)
        try {
          $z = New-Object IO.Compression.GZipStream($src, [IO.Compression.CompressionMode]::Decompress)
          $dst = [IO.File]::Create($tmp)
          try { $z.CopyTo($dst) } finally { $dst.Dispose(); $z.Dispose() }
        } finally { $src.Dispose() }
        if ((Get-Item -LiteralPath $tmp).Length -ne $size -or (Sha256Of $tmp) -ne $sha) { throw '解压后的校验和不匹配，已丢弃下载的文件' }
        Remove-Item -LiteralPath $part -Force
      } else {
        Move-Item -LiteralPath $part -Destination $tmp -Force
      }
      if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $tmp -Force } else { Move-Item -LiteralPath $tmp -Destination $file }
    } catch {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
      throw
    }
  }
  # 指针：先写临时文件再改名（原子替换）
  $ptr = [ordered]@{ schema = 1; version = [string]$m.version; file = $fileName; sha256 = $sha; size = $size; source = $source; installedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
  $tmpPtr = "$Pointer.tmp-$PID"
  [IO.File]::WriteAllText($tmpPtr, ($ptr | ConvertTo-Json) + "`n", (New-Object Text.UTF8Encoding $false))
  for ($i = 0; ; $i++) {
    try {
      if (Test-Path -LiteralPath $Pointer) { [IO.File]::Replace($tmpPtr, $Pointer, $null) } else { [IO.File]::Move($tmpPtr, $Pointer) }
      break
    } catch [IO.IOException] {
      if ($i -ge 40) { Remove-Item -LiteralPath $tmpPtr -Force -ErrorAction SilentlyContinue; throw }
      Start-Sleep -Milliseconds 50
    }
  }
  Get-ChildItem -LiteralPath $VersionsDir -File | Where-Object { $_.Name -ne $fileName } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
  return $file
}

function EnsureInstalled {
  $source = ResolveSource
  if (-not $source) { Say '还没有安装传音程序，也不知道去哪里下载：请在插件设置里填写 Hub 地址，或设置环境变量 CY_HUB_URL，然后重启客户端。'; return $null }
  if ((IsHttp $source) -and ([Uri]$source).Host.ToLowerInvariant().EndsWith('.invalid')) {
    Say "插件里的 Hub 地址还是占位值（$source）：请在插件设置里填写你们的 Hub 地址，或设置环境变量 CY_HUB_URL，然后重启客户端。"
    return $null
  }
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $waitSec = 600
  $w = EnvValue 'CY_LAUNCHER_WAIT_SEC'
  if ($w) { [int]::TryParse($w, [ref]$waitSec) | Out-Null }
  $deadline = [DateTime]::UtcNow.AddSeconds($waitSec)
  $told = $false
  while ($true) {
    $t = CurrentTarget
    if ($t) { return $t }
    if (TryLock) {
      try {
        $t = CurrentTarget
        if ($t) { return $t }
        return (Install $source)
      } catch {
        Say "安装传音程序失败：$($_.Exception.Message)。请检查网络和 Hub 地址后重启客户端。"
        return $null
      } finally {
        Remove-Item -LiteralPath $LockPath -Force -ErrorAction SilentlyContinue
      }
    }
    if ([DateTime]::UtcNow -gt $deadline) { Say "等另一个进程安装传音程序超时（$LockPath）"; return $null }
    if (-not $told) { $told = $true; Say '另一个进程正在安装传音程序，等它完成...' }
    Start-Sleep -Milliseconds 200
  }
}

# 按 Windows 的命令行规则给一个参数加引号
function QuoteArg([string]$a) {
  if ($a -ne '' -and $a -notmatch '[\s"]') { return $a }
  $sb = New-Object Text.StringBuilder
  [void]$sb.Append('"')
  $bs = 0
  foreach ($c in $a.ToCharArray()) {
    if ($c -eq '\') { $bs++; continue }
    if ($c -eq '"') { [void]$sb.Append('\' * ($bs * 2 + 1)); [void]$sb.Append('"'); $bs = 0; continue }
    if ($bs -gt 0) { [void]$sb.Append('\' * $bs); $bs = 0 }
    [void]$sb.Append($c)
  }
  if ($bs -gt 0) { [void]$sb.Append('\' * ($bs * 2)) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

$target = CurrentTarget
if (-not $target) {
  if ($args.Count -gt 0 -and $args[0] -eq 'hook') { exit 0 }
  $target = EnsureInstalled
  if (-not $target) { exit 127 }
}
# 不经 PowerShell 的管道转手：子进程直接继承标准输入输出（否则 MCP 的 UTF-8 输出会按控制台代码页重新编码）
$psi = New-Object Diagnostics.ProcessStartInfo
$psi.FileName = $target
$psi.Arguments = (($args | ForEach-Object { QuoteArg ([string]$_) }) -join ' ')
$psi.UseShellExecute = $false
$psi.EnvironmentVariables['CY_LAUNCHER'] = $PSCommandPath
$proc = [Diagnostics.Process]::Start($psi)
$proc.WaitForExit()
exit $proc.ExitCode
