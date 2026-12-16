#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-status}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DATA_DIR="$REPO_ROOT/data"
CLI_JS="$REPO_ROOT/dist/server/cli.js"
LOG_FILE="$DATA_DIR/cyberstar.log"
LABEL="com.cyberstar.daemon"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
NODE_BIN="$(command -v node)"

ensure_built() {
  if [ ! -f "$CLI_JS" ] || [ ! -f "$REPO_ROOT/dist/web/index.html" ]; then
    echo "[CyberStar] 正在构建服务端与管理后台..."
    (cd "$REPO_ROOT" && npm run build)
  fi
}

write_plist() {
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
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>--no-warnings=ExperimentalWarning</string>
    <string>${CLI_JS}</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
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
    echo "[CyberStar] 已启动 macOS LaunchAgent 常驻服务 -> http://127.0.0.1:8787"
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
    "$0" start
    ;;
  status)
    launchctl list | grep "$LABEL" || echo "Not loaded: $LABEL"
    echo "Plist: $PLIST ($([ -f "$PLIST" ] && echo exists || echo missing))"
    echo "Log: $LOG_FILE"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|install|uninstall}"
    exit 1
    ;;
esac
