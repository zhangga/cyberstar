param(
  [switch]$Rebuild,
  [switch]$NoOpen
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

function Assert-NodeVersion {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Write-Host "[CyberStar] 未检测到 Node.js，请先安装 Node.js >= 22.5.0（推荐 LTS 22+）：https://nodejs.org/" -ForegroundColor Red
    exit 1
  }
  $raw = (& node -p "process.versions.node").Trim()
  if ($LASTEXITCODE -ne 0 -or -not $raw) {
    Write-Host "[CyberStar] 无法获取 Node.js 版本，请检查 Node 安装环境。" -ForegroundColor Red
    exit 1
  }
  $parts = $raw.Split(".")
  $major = [int]$parts[0]
  $minor = if ($parts.Length -gt 1) { [int]$parts[1] } else { 0 }
  if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 5)) {
    Write-Host "[CyberStar] 当前 Node.js 版本为 v$raw，CyberStar 需要 Node.js >= 22.5.0（内置 node:sqlite）。请升级后重试：https://nodejs.org/" -ForegroundColor Red
    exit 1
  }
}

function Test-BuildStale {
  if ($Rebuild) { return $true }
  $cliJs = Join-Path $RepoRoot "dist\server\cli.js"
  $webHtml = Join-Path $RepoRoot "dist\web\index.html"
  if (-not (Test-Path $cliJs) -or -not (Test-Path $webHtml)) {
    return $true
  }
  $distTime = [Math]::Min(
    (Get-Item $cliJs).LastWriteTimeUtc.Ticks,
    (Get-Item $webHtml).LastWriteTimeUtc.Ticks
  )
  $watchFiles = @("package.json", "index.html", "vite.config.ts") |
    ForEach-Object { Join-Path $RepoRoot $_ } |
    Where-Object { Test-Path $_ } |
    ForEach-Object { Get-Item $_ }
  $srcFiles = Get-ChildItem -Path (Join-Path $RepoRoot "src") -Recurse -File -ErrorAction SilentlyContinue
  foreach ($f in ($watchFiles + $srcFiles)) {
    if ($f.LastWriteTimeUtc.Ticks -gt $distTime) {
      return $true
    }
  }
  return $false
}

Assert-NodeVersion

if (-not (Test-Path "node_modules")) {
  Write-Host "[CyberStar] 首次运行，正在安装依赖 (npm install)..." -ForegroundColor Cyan
  npm install
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[CyberStar] 依赖安装失败（退出码 $LASTEXITCODE），请检查网络或 npm 镜像配置。" -ForegroundColor Red
    exit $LASTEXITCODE
  }
}

if (Test-BuildStale) {
  Write-Host "[CyberStar] 正在构建服务端与 React 管理后台 (npm run build)..." -ForegroundColor Cyan
  npm run build
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[CyberStar] 项目构建失败（退出码 $LASTEXITCODE）。" -ForegroundColor Red
    exit $LASTEXITCODE
  }
}

$port = if ($env:CYBERSTAR_PORT) { $env:CYBERSTAR_PORT } else { "8787" }
Write-Host "[CyberStar] 启动管理后台服务（http://127.0.0.1:$port）..." -ForegroundColor Green
$serveArgs = @("--no-warnings=ExperimentalWarning", "dist/server/cli.js", "serve")
if (-not $NoOpen) {
  $serveArgs += "--open"
}
& node @serveArgs
exit $LASTEXITCODE
