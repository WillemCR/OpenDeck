#!/bin/bash
set -euo pipefail
# The home directory is a persistent volume. Fill in any default files it is missing
# (never overwriting the agent's own changes), then start the desktop services.
cp -an /opt/agent-skel/. "$HOME/" 2>/dev/null || true
# Older computers were created with an incomplete Fluxbox config. Without configVersion,
# Fluxbox upgrades its config on first start and restarts itself, which can hang and kill it.
init="$HOME/.fluxbox/init"
grep -q '^session.configVersion' "$init" 2>/dev/null || echo 'session.configVersion: 13' >> "$init"
grep -q styleOverlay "$init" 2>/dev/null || echo 'session.styleOverlay: ~/.fluxbox/overlay' >> "$init"
grep -q '^session.menuFile' "$init" 2>/dev/null || echo 'session.menuFile: ~/.fluxbox/menu' >> "$init"
grep -q '(AgentDeck)' "$HOME/.fluxbox/menu" 2>/dev/null || cp /opt/agent-skel/.fluxbox/menu "$HOME/.fluxbox/menu"
grep -q '^background: none' "$HOME/.fluxbox/overlay" 2>/dev/null || echo 'background: none' >> "$HOME/.fluxbox/overlay"
mkdir -p "$HOME/workspace/inbox" "$HOME/workspace/outbox" "$HOME/.deck/runs" "$HOME/.claude" /tmp/supervisor /tmp/deck-runs
exec /usr/bin/supervisord -c /etc/supervisor/conf.d/agentdeck.conf
