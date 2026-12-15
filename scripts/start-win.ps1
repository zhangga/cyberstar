$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)

if (-not (Test-Path "node_modules")) {
    Write-Host "[CyberStar] 正在安装依赖..." -ForegroundColor Cyan
    npm install
}

if (-not (Test-Path "dist\server\cli.js") -or -not (Test-Path "dist\web\index.html")) {
    Write-Host "[CyberStar] 正在构建服务端与 React 管理后台..." -ForegroundColor Cyan
    npm run build
}

Write-Host "[CyberStar] 启动管理后台服务（http://127.0.0.1:8787）..." -ForegroundColor Green
node --no-warnings=ExperimentalWarning dist/server/cli.js serve --open
