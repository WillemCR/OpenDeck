#!/bin/bash
# Keeps OpenDeck running in the background on macOS and restarts it if it stops.
# Usage: scripts/install-mac-service.sh        (install and start)
#        scripts/install-mac-service.sh remove (stop and remove)
set -euo pipefail
LABEL=com.opendeck.server
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [ "${1:-}" = "remove" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "OpenDeck service removed."
  exit 0
fi
NPM="$(command -v npm)"
mkdir -p "$DIR/data/logs" "$HOME/Library/LaunchAgents"
(cd "$DIR" && npm run build >/dev/null)
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>ProgramArguments</key><array><string>$NPM</string><string>start</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(dirname "$NPM"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DIR/data/logs/service.out</string>
  <key>StandardErrorPath</key><string>$DIR/data/logs/service.err</string>
</dict></plist>
PLIST
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "OpenDeck runs in the background now: http://127.0.0.1:4900"
