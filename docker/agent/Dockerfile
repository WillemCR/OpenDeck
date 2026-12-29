# OpenDeck agent computer: a Linux desktop (Xvfb + Fluxbox, viewable through noVNC),
# Chromium, Claude Code, and the Playwright MCP server for browser control.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DISPLAY=:99 \
    DISABLE_AUTOUPDATER=1 \
    LANG=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb fluxbox x11vnc novnc websockify supervisor sudo tini x11-utils x11-xserver-utils \
      git curl wget jq ripgrep unzip zip xz-utils ffmpeg xterm dbus-x11 procps less nano vim \
      python3 python3-pip python3-venv build-essential ca-certificates fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/*

# Claude Code and the browser MCP server, plus the Chromium build that server expects.
RUN npm install -g @anthropic-ai/claude-code @playwright/mcp \
  && PWCORE="$(npm root -g)/@playwright/mcp/node_modules/playwright-core/cli.js" \
  && if [ ! -f "$PWCORE" ]; then PWCORE="$(npm root -g)/@playwright/mcp/node_modules/playwright/cli.js"; fi \
  && node "$PWCORE" install chromium \
  && chmod -R a+rX /ms-playwright

# Codex CLI: the agents' brain, signed in with each person's own ChatGPT plan.
RUN npm install -g @openai/codex@0.167.0 && codex --version

# Unprivileged agent user with passwordless sudo, so agents can install their own tools.
RUN useradd -m -s /bin/bash -u 1500 agent \
  && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent \
  && chmod 0440 /etc/sudoers.d/agent

# iptables for OpenDeck's network lock. The agent's container never gets NET_ADMIN; a short-lived
# helper container that shares its network applies the rules, so the agent cannot undo them.
RUN apt-get update && apt-get install -y --no-install-recommends iptables && rm -rf /var/lib/apt/lists/*

COPY supervisord.conf /etc/supervisor/conf.d/agentdeck.conf
COPY entrypoint.sh /usr/local/bin/agentdeck-entrypoint
COPY deck-run /usr/local/bin/deck-run
COPY --chown=agent:agent fluxbox-init /home/agent/.fluxbox/init
COPY --chown=agent:agent fluxbox-overlay /home/agent/.fluxbox/overlay
COPY --chown=agent:agent fluxbox-menu /home/agent/.fluxbox/menu
COPY desk-terminal desk-browser /usr/local/bin/
RUN chmod +x /usr/local/bin/agentdeck-entrypoint /usr/local/bin/deck-run \
  && ln -sf /bin/true /usr/local/bin/fbsetbg \
  && ln -sf /usr/share/novnc/vnc.html /usr/share/novnc/index.html \
  && mkdir -p /home/agent/workspace/inbox /home/agent/workspace/outbox /home/agent/.deck /home/agent/.claude \
  && chown -R agent:agent /home/agent \
  && rm -rf /opt/agent-skel && cp -a /home/agent /opt/agent-skel

# Audio for WhatsApp calls: PulseAudio with a virtual speaker and microphone, and the call driver.
RUN apt-get update && apt-get install -y --no-install-recommends pulseaudio pulseaudio-utils \
  && rm -rf /var/lib/apt/lists/*
COPY pulse.pa /etc/agentdeck/pulse.pa
COPY deck-wacall /usr/local/bin/deck-wacall
RUN chmod +x /usr/local/bin/deck-wacall
ENV PULSE_SERVER=unix:/tmp/pulse/native

USER agent
WORKDIR /home/agent/workspace
EXPOSE 6080
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:6080/vnc.html >/dev/null && xdpyinfo -display :99 >/dev/null 2>&1 && pgrep -x fluxbox >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/agentdeck-entrypoint"]
