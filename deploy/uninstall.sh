#!/bin/zsh
# Stops openRC on this Mac and removes its tailscale serve handler.
LABEL="com.openrc.agent"
HTTPS_PORT="${OPENRC_HTTPS_PORT:-443}"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
for c in /usr/local/bin/tailscale /opt/homebrew/bin/tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
  [[ -x "$c" ]] && { "$c" serve --https="$HTTPS_PORT" off || true; break; }
done
echo "openRC removed."
