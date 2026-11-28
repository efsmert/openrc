#!/bin/zsh
# Installs openRC on this Mac as a LaunchAgent and publishes it inside your
# tailnet with `tailscale serve` (HTTPS, tailnet only, never Funnel).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${OPENRC_PORT:-4777}"
HTTPS_PORT="${OPENRC_HTTPS_PORT:-443}"
LABEL="com.openrc.agent"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE="$(command -v node || true)"
[[ -z "$NODE" && -x /opt/homebrew/bin/node ]] && NODE=/opt/homebrew/bin/node
[[ -z "$NODE" ]] && { echo "node not found"; exit 1; }
TS=""
for c in /usr/local/bin/tailscale /opt/homebrew/bin/tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
  [[ -x "$c" ]] && { TS="$c"; break; }
done
[[ -z "$TS" ]] && { echo "tailscale CLI not found"; exit 1; }

mkdir -p "$HOME/.openrc" "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$ROOT/server/index.mjs</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>OPENRC_PORT</key><string>$PORT</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$HOME/.openrc/agent.log</string>
  <key>StandardErrorPath</key><string>$HOME/.openrc/agent.log</string>
</dict>
</plist>
PL

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

"$TS" serve --bg --https="$HTTPS_PORT" "http://127.0.0.1:$PORT"
sleep 2
curl -s -o /dev/null -w "local agent: HTTP %{http_code} (403 is expected without Tailscale headers)\n" "http://127.0.0.1:$PORT/" || true
"$TS" serve status
