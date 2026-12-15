#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -d "node_modules" ]; then
  echo "[CyberStar] 正在安装依赖..."
  npm install
fi

if [ ! -f "dist/server/cli.js" ] || [ ! -f "dist/web/index.html" ]; then
  echo "[CyberStar] 正在构建服务端与 React 管理后台..."
  npm run build
fi

echo "[CyberStar] 运行环境自检..."
node --no-warnings=ExperimentalWarning dist/server/cli.js doctor || true

echo "[CyberStar] 启动管理后台服务（http://127.0.0.1:8787）..."
exec node --no-warnings=ExperimentalWarning dist/server/cli.js serve --open
