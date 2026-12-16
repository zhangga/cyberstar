#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-status}"
REBUILD=0
if [ "${2:-}" = "--rebuild" ]; then
  REBUILD=1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DATA_DIR="${CYBERSTAR_DATA_DIR:-$REPO_ROOT/data}"
CLI_JS="$REPO_ROOT/dist/server/cli.js"
WEB_HTML="$REPO_ROOT/dist/web/index.html"
LOG_FILE="$DATA_DIR/cyberstar.log"
LABEL="com.cyberstar.daemon"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
PORT="${CYBERSTAR_PORT:-8787}"

assert_node_version() {
  if ! command -v node >/dev/null 2>&1; then
    echo "[CyberStar] 未检测到 Node.js，请先安装 Node.js >= 22.5.0：https://nodejs.org/" >&2
    exit 1
  fi
  local raw major minor
  raw="$(node -p 'process.versions.node')"
  major="${raw%%.*}"
  minor="${raw#*.}"
  minor="${minor%%.*}"
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 5 ]; }; then
    echo "[CyberStar] 当前 Node.js 版本为 v${raw}，CyberStar 需要 Node.js >= 22.5.0（内置 node:sqlite）。" >&2
    exit 1
  fi
}

ensure_built() {
  assert_node_version
  if [ ! -d "$REPO_ROOT/node_modules" ]; then
    echo "[CyberStar] 正在安装依赖 (npm install)..."
    (cd "$REPO_ROOT" && npm install)
  fi
  if [ "$REBUILD" -eq 1 ] || [ ! -f "$CLI_JS" ] || [ ! -f "$WEB_HTML" ] || [ -n "$(find "$REPO_ROOT/src" -type f \( -newer "$CLI_JS" -o -newer "$WEB_HTML" \) -print -quit 2>/dev/null)" ]; then
    echo "[CyberStar] 正在构建服务端与管理后台 (npm run build)..."
    (cd "$REPO_ROOT" && npm run build)
  fi
}

write_plist() {
  local node_bin launch_path
  node_bin="$(command -v node)"
  launch_path="$(dirname "$node_bin"):${PATH:-}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  mkdir -p "$HOME/Library/LaunchAgents" "$DATA_DIR"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>WorkingDirectory</key>
  <string>${REPO_ROOT}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${launch_path}</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
    <string>${node_bin}</string>
    <string>--no-warnings=ExperimentalWarning</string>
    <string>${CLI_JS}</string>
    <string>serve</string>
    <string>--data-dir</string>
    <string>${DATA_DIR}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
EOF
}

case "$ACTION" in
  install|start)
    ensure_built
    write_plist
    launchctl unload "$PLIST" >/dev/null 2>&1 || true
    launchctl load "$PLIST"
    echo "[CyberStar] 已启动 macOS LaunchAgent 常驻服务 -> http://127.0.0.1:${PORT}"
    echo "[CyberStar] 日志文件：$LOG_FILE"
    ;;
  stop|uninstall)
    launchctl unload "$PLIST" >/dev/null 2>&1 || true
    if [ "$ACTION" = "uninstall" ]; then
      rm -f "$PLIST"
      echo "[CyberStar] 已卸载 macOS 开机自启 ($LABEL)"
    else
      echo "[CyberStar] 已停止后台服务"
    fi
    ;;
  restart)
    "$0" stop
    sleep 1
    if [ "$REBUILD" -eq 1 ]; then
      "$0" start --rebuild
    else
      "$0" start
    fi
    ;;
  status)
    launchctl list | grep "$LABEL" || echo "Not loaded: $LABEL"
    echo "Plist: $PLIST ($([ -f "$PLIST" ] && echo exists || echo missing))"
    echo "Console URL: http://127.0.0.1:${PORT}"
    echo "Log: $LOG_FILE"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|install|uninstall} [--rebuild]"
    exit 1
    ;;
esac
