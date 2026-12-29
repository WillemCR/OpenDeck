import net from 'node:net';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Platform } from './platform.ts';
import { SESSION_COOKIE } from './accounts.ts';

/**
 * Agent desktops (noVNC) listen on a port bound to this Mac's loopback only. People reach them
 * through OpenDeck instead, at /desk/<agentId>/..., signed in and only for their own agents.
 */

const PATH = /^\/desk\/([A-Za-z0-9-]{1,64})(\/.*)?$/;

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

async function desk(platform: Platform, token: string | undefined, agentId: string) {
  const user = platform.accounts.sessionUser(token);
  if (!user || user.status !== 'active') return null;
  const agent = platform.store.agent(agentId);
  if (!agent || platform.accounts.ownerOf(agent.workspaceId) !== user.id) return null;
  const status = await platform.computer.status(agent);
  return status.container === 'running' && status.desktopPort ? { agent, port: status.desktopPort } : null;
}
async function target(platform: Platform, token: string | undefined, agentId: string): Promise<number | null> {
  const found = await desk(platform, token, agentId);
  if (found) platform.capacity.touch(found.agent);
  return found?.port ?? null;
}

/** The desktop's pages and scripts, fetched from its loopback port. */
export function deskRoutes(app: Hono, platform: Platform) {
  app.get('/desk/:agentId/*', async (c) => {
    const port = await target(platform, getCookie(c, SESSION_COOKIE), c.req.param('agentId'));
    if (!port) return c.text('Desktop not available. Start the computer, or sign in again.', 404);
    const url = new URL(c.req.url);
    const rest = url.pathname.replace(/^\/desk\/[^/]+/, '') || '/';
    if (rest.split('/').includes('..')) return c.text('Not found', 404);
    const upstream = await fetch(`http://127.0.0.1:${port}${rest}${url.search}`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!upstream) return c.text('The desktop did not answer. Try Reconnect.', 502);
    const headers = new Headers();
    for (const name of ['content-type', 'content-length', 'last-modified', 'etag']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set('Cache-Control', 'no-cache');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(upstream.body, { status: upstream.status, headers });
  });
}

/** The desktop's live connection (a websocket), piped to its loopback port. */
export function deskUpgrades(server: Server, platform: Platform) {
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const match = PATH.exec((req.url ?? '').split('?')[0]);
    if (!match) return;
    const refuse = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    };
    void desk(platform, cookieValue(req.headers.cookie, SESSION_COOKIE), match[1])
      .then((found) => {
        if (!found) return refuse('404 Not Found');
        const { agent, port } = found;
        // An open desktop keeps the computer from stopping as idle.
        platform.capacity.deskOpened(agent);
        let counted = true;
        const release = () => {
          if (counted) platform.capacity.deskClosed(agent);
          counted = false;
        };
        socket.on('close', release);
        const upstream = net.connect(port, '127.0.0.1', () => {
          const lines = [`${req.method} ${match[2] || '/'} HTTP/1.1`];
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const name = req.rawHeaders[i];
            // The desktop needs no cookies; never forward the session.
            if (/^(cookie|host|origin)$/i.test(name)) continue;
            lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
          }
          lines.push(`Host: 127.0.0.1:${port}`);
          upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
          if (head.length) upstream.write(head);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        const close = () => {
          upstream.destroy();
          socket.destroy();
        };
        upstream.on('error', close);
        socket.on('error', close);
        upstream.on('close', () => socket.destroy());
        socket.on('close', () => upstream.destroy());
      })
      .catch(() => refuse('500 Internal Server Error'));
  });
}
