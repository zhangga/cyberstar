param(
  [ValidateSet("start", "stop", "restart", "status", "install", "uninstall")]
  [string]$Action = "status"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $RepoRoot "data"
$CliJs = Join-Path $RepoRoot "dist\server\cli.js"
$LogFile = Join-Path $DataDir "cyberstar.log"
$CmdFile = Join-Path $DataDir "run-daemon.cmd"
$VbsFile = Join-Path $DataDir "run-hidden.vbs"
$TaskName = "CyberStarDaemon"
$NodeExe = (Get-Command node).Source

function Ensure-Built {
  if (-not (Test-Path $CliJs) -or -not (Test-Path (Join-Path $RepoRoot "dist\web\index.html"))) {
    Write-Host "[CyberStar] 正在构建服务端与管理后台..." -ForegroundColor Cyan
    Push-Location $RepoRoot
    npm run build
    Pop-Location
  }
}

function Write-HiddenRunner {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $cmdBody = "@echo off`r`ncd /d `"$RepoRoot`"`r`n`"$NodeExe`" --no-warnings=ExperimentalWarning `"$CliJs`" serve >> `"$LogFile`" 2>&1`r`n"
  [System.IO.File]::WriteAllText($CmdFile, $cmdBody, $utf8NoBom)
  $vbsBody = "Set WshShell = CreateObject(`"WScript.Shell`")`r`nWshShell.Run `"`"`"$CmdFile`"`"`", 0, False`r`n"
  [System.IO.File]::WriteAllText($VbsFile, $vbsBody, $utf8NoBom)
}

function Get-CyberStarProcesses {
  Get-CimInstance Win32_Process | Where-Object {
    $_.Name -eq "node.exe" -and $_.CommandLine -like "*cyberstar*dist*cli.js*serve*"
  }
}

switch ($Action) {
  "start" {
    Ensure-Built
    $existing = Get-CyberStarProcesses
    if ($existing) {
      Write-Host "[CyberStar] 后台服务已在运行 (PID: $($existing.ProcessId -join ', ')) -> http://127.0.0.1:8787" -ForegroundColor Green
      exit 0
    }
    Write-HiddenRunner
    Start-Process -FilePath "wscript.exe" -ArgumentList "`"$VbsFile`"" -WindowStyle Hidden
    Start-Sleep -Seconds 2
    $running = Get-CyberStarProcesses
    if ($running) {
      Write-Host "[CyberStar] 已在无窗口后台启动 (PID: $($running.ProcessId -join ', ')) -> http://127.0.0.1:8787" -ForegroundColor Green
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
    & $PSCommandPath -Action start
  }
  "install" {
    Ensure-Built
    Write-HiddenRunner
    schtasks /Create /TN $TaskName /SC ONLOGON /TR "wscript.exe `"$VbsFile`"" /F | Out-Null
    Write-Host "[CyberStar] 已注册 Windows 登录开机自启任务 ($TaskName，无窗口后台运行)" -ForegroundColor Green
  }
  "uninstall" {
    schtasks /Delete /TN $TaskName /F 2>$null | Out-Null
    Write-Host "[CyberStar] 已移除 Windows 开机自启任务 ($TaskName)" -ForegroundColor Green
  }
  "status" {
    $procs = Get-CyberStarProcesses
    $hasTask = $false
    try { schtasks /Query /TN $TaskName 2>$null | Out-Null; if ($LASTEXITCODE -eq 0) { $hasTask = $true } } catch {}
    Write-Host "Running: $([bool]$procs) $(if ($procs) { "(PID: $($procs.ProcessId -join ', '))" })"
    Write-Host "Autostart ($TaskName): $hasTask"
    Write-Host "Console URL: http://127.0.0.1:8787"
    Write-Host "Log File: $LogFile"
  }
}
