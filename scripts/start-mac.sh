#!/usr/bin/env bash
set -euo pipefail

REBUILD=0
NO_OPEN=0
for arg in "$@"; do
  case "$arg" in
    --rebuild) REBUILD=1 ;;
    --no-open) NO_OPEN=1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

assert_node_version() {
  if ! command -v node >/dev/null 2>&1; then
    echo "[CyberStar] 未检测到 Node.js，请先安装 Node.js >= 22.5.0（推荐 LTS 22+）：https://nodejs.org/" >&2
    exit 1
  fi
  local raw major minor
  raw="$(node -p 'process.versions.node')"
  major="${raw%%.*}"
  minor="${raw#*.}"
  minor="${minor%%.*}"
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 5 ]; }; then
    echo "[CyberStar] 当前 Node.js 版本为 v${raw}，CyberStar 需要 Node.js >= 22.5.0（内置 node:sqlite）。请升级后重试：https://nodejs.org/" >&2
    exit 1
  fi
}

is_build_stale() {
  if [ "$REBUILD" -eq 1 ]; then
    return 0
  fi
  local cli_js="$REPO_ROOT/dist/server/cli.js"
  local web_html="$REPO_ROOT/dist/web/index.html"
  if [ ! -f "$cli_js" ] || [ ! -f "$web_html" ]; then
    return 0
  fi
  if [ -n "$(find "$REPO_ROOT/src" "$REPO_ROOT/package.json" "$REPO_ROOT/index.html" "$REPO_ROOT/vite.config.ts" -type f \( -newer "$cli_js" -o -newer "$web_html" \) -print -quit 2>/dev/null)" ]; then
    return 0
  fi
  return 1
}

assert_node_version

if [ ! -d "node_modules" ]; then
  echo "[CyberStar] 首次运行，正在安装依赖 (npm install)..."
  npm install
fi

if is_build_stale; then
  echo "[CyberStar] 正在构建服务端与 React 管理后台 (npm run build)..."
  npm run build
fi

echo "[CyberStar] 运行环境自检..."
node --no-warnings=ExperimentalWarning dist/server/cli.js doctor || true

PORT="${CYBERSTAR_PORT:-8787}"
echo "[CyberStar] 启动管理后台服务（http://127.0.0.1:${PORT}）..."
if [ "$NO_OPEN" -eq 1 ]; then
  exec node --no-warnings=ExperimentalWarning dist/server/cli.js serve
else
  exec node --no-warnings=ExperimentalWarning dist/server/cli.js serve --open
fi
