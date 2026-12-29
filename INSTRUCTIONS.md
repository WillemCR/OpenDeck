# OpenDeck: what it is and what you need to deploy it

## What OpenDeck is

OpenDeck is a self-hosted web dashboard for running a team of autonomous AI agents.

- **People sign in with their own ChatGPT plan.** "Continue with OpenAI" starts a device-code sign-in. Each person's agents then run on that person's plan, through the Codex CLI. There are no API keys to buy and no shared bill.
- **Every agent gets its own computer.** This is a Docker container with a Linux desktop you can watch live in the browser. It also has Chromium, a terminal, a home folder that persists, and `sudo` so the agent can install what it needs.
- **Agents work without you.** They run on schedules (cron), wake up when a message arrives on Telegram, WhatsApp, email, Messenger, Instagram or a webhook, and work together in teams. They hand tasks to each other, remember what they learn, and notify you when something needs you.
- **Several people can share one server.** The first person to sign in becomes the admin. The admin decides who may join (open, approval or closed), how many agents each person gets, and how many agent computers may run at once.

The server is Node.js (Hono API, React dashboard). It keeps its data in a single SQLite file and drives Docker on the same machine.

## Requirements

### For everyone who signs in

- A **ChatGPT plan that includes Codex** (Plus, Pro, Business, Edu or Enterprise).
- Device-code sign-in allowed in ChatGPT. If OpenAI says device codes are off, turn on **"Device code authorization for Codex"** in ChatGPT → Settings → Security.

### Server or computer

| | Minimum | Comfortable |
|---|---|---|
| CPU | 2 vCPU | 4+ vCPU |
| Memory | 8 GB | 16 GB+ |
| Disk | 40 GB free | 100 GB+ (each agent home grows with its work) |
| OS | Ubuntu 22.04/24.04 (or another Linux with systemd), or macOS for local use | Ubuntu 24.04 LTS |
| Network | Outbound internet | A public IPv4 address and a domain name, if people will reach it over the internet |

Each running agent computer takes about 1 to 2 GB of memory. Computers stop when idle and start again on the next message, so the settings for *max computers* and *computers per person* matter more than the total number of agents.

### Software

- **Docker** 24 or newer (Docker Engine on Linux, Docker Desktop on macOS).
- **Node.js 22.13 or newer** (22 LTS recommended) with npm.
- **git**, **rsync** and **ssh** on the machine you deploy from.
- On a public server: **Caddy** (or another reverse proxy that does HTTPS), **ufw** or another firewall, and **sqlite3** for backups.

### Images OpenDeck builds

- `opendeck-agent:latest`, the agent computer. It is built from `docker/agent` (about 6.5 GB) with `npm run image`. It is also used for the sign-in step, so build it before anyone signs in.
- `opendeck-voice:latest` (optional, about 4.6 GB). This is local speech-to-text and text-to-speech for voice messages and live calls, built from `docker/voice`. Without it, OpenDeck still works and voice features are off.

### Optional services

- **Composio** for connecting Gmail, Calendar, Slack, Instagram, YouTube and 250+ other apps. Each person adds their own key in the app, or the server sets `COMPOSIO_API_KEY`.
- **Telegram** bot token, **WhatsApp** (paired by QR code from the agent's computer), **IMAP/SMTP** mailbox, or **Meta** page tokens. You only need these for the channels you want.

## Settings

Everything is optional. These are the defaults (see `.env.example`):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4910` | Web dashboard and API |
| `HOST` | `127.0.0.1` | Keep it on localhost and put a reverse proxy in front |
| `MCP_PORT` | `4911` | Tool endpoint that agents call from their computers |
| `MCP_HOST` | `127.0.0.1` | On Linux servers use `0.0.0.0` and firewall the port to Docker's networks only |
| `CONTAINER_HOST_ALIAS` | `host.docker.internal` | How agent computers reach the server |
| `OPENDECK_DATA_DIR` | `./data` | Database, logs, uploads |
| `OPENDECK_SECRET_KEY` | created in the data folder | Encrypts everyone's sign-in tokens. Back it up. |
| `AGENT_IMAGE` | `opendeck-agent:latest` | Agent computer image |
| `COMPOSIO_API_KEY` | none | Optional shared app-connection key |
| `CALL_MODEL` | Codex default | Model for live voice calls |
| `NODE_ENV` | none | Set `production` on servers |

Settings that people change while OpenDeck runs (sign-up mode, agents per person, max computers, idle minutes, CPU and memory per computer, run time limit, public URL) live in the app under **Settings** and **Admin**.

## Deployment checklist

1. A Linux server with Docker, Node 22, Caddy and a firewall (README → *Deploy on a server*).
2. A system user `opendeck` in the `docker` group, with the app at `/opt/opendeck/app` and data at `/opt/opendeck/data`.
3. `/etc/opendeck/env` with `NODE_ENV=production`, `MCP_HOST=0.0.0.0` and a fixed `OPENDECK_SECRET_KEY`.
4. The agent image built (`docker build -t opendeck-agent:latest docker/agent`).
5. `deploy/opendeck.service` installed and enabled with systemd.
6. Caddy serving your domain (`deploy/Caddyfile`). Ports 80 and 443 are open to everyone. Port 4911 is open only to `172.16.0.0/12`.
7. Sign in first, so that you become the admin. Then choose the sign-up mode under **Admin**.
8. Nightly backups (`deploy/backup.sh`) of the database and files. Keep the secret key with them.

The README walks through each step with exact commands.

## Security notes

- Sign-in tokens are encrypted with `OPENDECK_SECRET_KEY` and only ever written into the owner's own agent computers. Losing the key signs everyone out. It does not lose data.
- Agents have `sudo` inside their own container, not on the host. Give agent computers CPU and memory limits in Settings.
- Never expose port 4911 (the agent tool endpoint) to the internet. Each agent authenticates with its own token, but the firewall is the first line.
- Channel senders that are not on an agent's allow list wait for the owner's approval before the agent sees them.
