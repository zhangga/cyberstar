param(
  [ValidateSet("start", "stop", "restart", "status", "install", "uninstall")]
  [string]$Action = "status",
  [switch]$Rebuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$DataDir = if ($env:CYBERSTAR_DATA_DIR) { [System.IO.Path]::GetFullPath($env:CYBERSTAR_DATA_DIR) } else { Join-Path $RepoRoot "data" }
$CliJs = Join-Path $RepoRoot "dist\server\cli.js"
$WebHtml = Join-Path $RepoRoot "dist\web\index.html"
$LogFile = Join-Path $DataDir "cyberstar.log"
$CmdFile = Join-Path $DataDir "run-daemon.cmd"
$VbsFile = Join-Path $DataDir "run-hidden.vbs"
$TaskName = "CyberStarDaemon"
$RunRegPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$WscriptExe = Join-Path ([Environment]::GetFolderPath("System")) "wscript.exe"
$Port = if ($env:CYBERSTAR_PORT) { $env:CYBERSTAR_PORT } else { "8787" }

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host "[CyberStar] 未检测到 Node.js，请先安装 Node.js >= 22.5.0：https://nodejs.org/" -ForegroundColor Red
  exit 1
}
$NodeExe = $nodeCmd.Source

function Assert-NodeVersion {
  $raw = (& $NodeExe -p "process.versions.node").Trim()
  $parts = $raw.Split(".")
  $major = [int]$parts[0]
  $minor = if ($parts.Length -gt 1) { [int]$parts[1] } else { 0 }
  if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 5)) {
    Write-Host "[CyberStar] 当前 Node.js 版本为 v$raw，CyberStar 需要 Node.js >= 22.5.0（内置 node:sqlite）。" -ForegroundColor Red
    exit 1
  }
}

function Test-BuildStale {
  if ($Rebuild) { return $true }
  if (-not (Test-Path $CliJs) -or -not (Test-Path $WebHtml)) { return $true }
  $distTime = [Math]::Min(
    (Get-Item $CliJs).LastWriteTimeUtc.Ticks,
    (Get-Item $WebHtml).LastWriteTimeUtc.Ticks
  )
  $srcFiles = Get-ChildItem -Path (Join-Path $RepoRoot "src") -Recurse -File -ErrorAction SilentlyContinue
  foreach ($f in $srcFiles) {
    if ($f.LastWriteTimeUtc.Ticks -gt $distTime) { return $true }
  }
  return $false
}

function Ensure-Built {
  Assert-NodeVersion
  Push-Location $RepoRoot
  try {
    if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
      Write-Host "[CyberStar] 正在安装依赖 (npm install)..." -ForegroundColor Cyan
      npm install
      if ($LASTEXITCODE -ne 0) {
        Write-Host "[CyberStar] 依赖安装失败（退出码 $LASTEXITCODE）。" -ForegroundColor Red
        exit $LASTEXITCODE
      }
    }
    if (Test-BuildStale) {
      Write-Host "[CyberStar] 正在构建服务端与管理后台 (npm run build)..." -ForegroundColor Cyan
      npm run build
      if ($LASTEXITCODE -ne 0) {
        Write-Host "[CyberStar] 项目构建失败（退出码 $LASTEXITCODE）。" -ForegroundColor Red
        exit $LASTEXITCODE
      }
    }
  } finally {
    Pop-Location
  }
}

function Write-HiddenRunner {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $utf16LeBom = New-Object System.Text.UnicodeEncoding($false, $true)
  $cmdBody = "@echo off`r`nchcp 65001 >nul`r`ncd /d `"$RepoRoot`"`r`n`"$NodeExe`" --no-warnings=ExperimentalWarning `"$CliJs`" serve --data-dir `"$DataDir`" >> `"$LogFile`" 2>&1`r`n"
  [System.IO.File]::WriteAllText($CmdFile, $cmdBody, $utf8NoBom)
  $vbsBody = "Set WshShell = CreateObject(`"WScript.Shell`")`r`nWshShell.Run `"`"`"$CmdFile`"`"`", 0, False`r`n"
  [System.IO.File]::WriteAllText($VbsFile, $vbsBody, $utf16LeBom)
}

function Test-LegacyScheduledTask {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    schtasks /Query /TN $TaskName 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

function Remove-LegacyScheduledTask {
  if (-not (Test-LegacyScheduledTask)) { return $true }
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    schtasks /Delete /TN $TaskName /F 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

function Test-RegistryAutostart {
  if (-not (Test-Path $RunRegPath)) { return $false }
  $prop = Get-ItemProperty -Path $RunRegPath -Name $TaskName -ErrorAction SilentlyContinue
  return ($null -ne $prop)
}

function Get-CyberStarProcesses {
  Get-CimInstance Win32_Process | Where-Object {
    $_.Name -eq "node.exe" -and (
      $_.CommandLine -like "*cyberstar*dist*cli.js*serve*" -or
      $_.CommandLine -like "*dist*server*cli.js*serve*"
    )
  }
}

switch ($Action) {
  "start" {
    Ensure-Built
    $existing = Get-CyberStarProcesses
    if ($existing) {
      Write-Host "[CyberStar] 后台服务已在运行 (PID: $($existing.ProcessId -join ', ')) -> http://127.0.0.1:$Port" -ForegroundColor Green
      exit 0
    }
    Write-HiddenRunner
    Start-Process -FilePath "wscript.exe" -ArgumentList "`"$VbsFile`"" -WindowStyle Hidden
    Start-Sleep -Seconds 2
    $running = Get-CyberStarProcesses
    if ($running) {
      Write-Host "[CyberStar] 已在无窗口后台启动 (PID: $($running.ProcessId -join ', ')) -> http://127.0.0.1:$Port" -ForegroundColor Green
      Write-Host "[CyberStar] 日志文件：$LogFile" -ForegroundColor DarkGray
    } else {
      Write-Warning "[CyberStar] 启动后未检测到进程，请查看日志：$LogFile"
      exit 1
    }
  }
  "stop" {
    $procs = Get-CyberStarProcesses
    if (-not $procs) {
      Write-Host "[CyberStar] 当前未在运行" -ForegroundColor Yellow
      exit 0
    }
    foreach ($p in $procs) {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Write-Host "[CyberStar] 已停止后台服务" -ForegroundColor Green
  }
  "restart" {
    & $PSCommandPath -Action stop
    Start-Sleep -Milliseconds 600
    if ($Rebuild) {
      & $PSCommandPath -Action start -Rebuild
    } else {
      & $PSCommandPath -Action start
    }
  }
  "install" {
    Ensure-Built
    Write-HiddenRunner
    if (-not (Test-Path $RunRegPath)) {
      New-Item -Path $RunRegPath -Force | Out-Null
    }
    Set-ItemProperty -Path $RunRegPath -Name $TaskName -Value "`"$WscriptExe`" `"$VbsFile`""
    Remove-LegacyScheduledTask | Out-Null
    Write-Host "[CyberStar] 已注册 Windows 当前用户登录自启 ($TaskName，免管理员·无窗口后台运行)" -ForegroundColor Green
  }
  "uninstall" {
    if (Test-RegistryAutostart) {
      Remove-ItemProperty -Path $RunRegPath -Name $TaskName -ErrorAction Stop
    }
    $legacyOk = Remove-LegacyScheduledTask
    if ($legacyOk) {
      Write-Host "[CyberStar] 已移除 Windows 开机自启 ($TaskName)" -ForegroundColor Green
    } else {
      Write-Warning "[CyberStar] 已移除当前用户注册表自启，但旧版计划任务 $TaskName 移除失败，请以管理员身份重新运行 uninstall"
    }
  }
  "status" {
    $procs = Get-CyberStarProcesses
    $hasReg = Test-RegistryAutostart
    $hasTask = Test-LegacyScheduledTask
    Write-Host "Running: $([bool]$procs) $(if ($procs) { "(PID: $($procs.ProcessId -join ', '))" })"
    Write-Host "Autostart ($TaskName): $($hasReg -or $hasTask) (HKCU\Run=$hasReg, LegacyTask=$hasTask)"
    Write-Host "Console URL: http://127.0.0.1:$Port"
    Write-Host "Log File: $LogFile"
  }
}
