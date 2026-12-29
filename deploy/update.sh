#!/bin/bash
# Ships this checkout to your server and restarts OpenDeck. Data, the secret key and settings stay.
# Usage: OPENDECK_SERVER=root@203.0.113.10 deploy/update.sh
#        (--image also rebuilds the agent computer image, --voice the voice service)
# Optional: OPENDECK_SSH_KEY=~/.ssh/my_server_key to pick the SSH key.
set -euo pipefail
HOST="${OPENDECK_SERVER:?Set OPENDECK_SERVER to user@your-server (see INSTRUCTIONS.md)}"
KEY="${OPENDECK_SSH_KEY:-$HOME/.ssh/id_ed25519}"
cd "$(dirname "$0")/.."
rsync -az --delete -e "ssh -i $KEY" --exclude node_modules --exclude dist --exclude data --exclude .git --exclude tests ./ "$HOST:/opt/opendeck/app/"
ssh -i "$KEY" "$HOST" "set -e; chown -R opendeck:opendeck /opt/opendeck/app
  sudo -u opendeck -H bash -c 'cd /opt/opendeck/app && npm ci --no-audit --no-fund --loglevel=error && npx vite build --logLevel error'
  if [ '${1:-}' = '--image' ]; then docker build -t opendeck-agent:latest /opt/opendeck/app/docker/agent; fi
  if [ '${1:-}' = '--voice' ]; then docker build -t opendeck-voice:latest /opt/opendeck/app/docker/voice && docker rm -f opendeck-voice; fi
  systemctl restart opendeck
  for i in \$(seq 1 40); do curl -s http://127.0.0.1:4910/api/health | grep -q ok && break; sleep 1; done
  curl -s http://127.0.0.1:4910/api/health; echo"
