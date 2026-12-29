import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { fileResponse, withHeightReporter } from '../src/server/api.ts';
import { testApi as createApi } from './helpers/harness.ts';
import { mcpBuilder } from '../src/server/platform.ts';
import { DockerComputer, sharedName } from '../src/server/computer.ts';
import { systemPrompt } from '../src/server/prompt.ts';
import { tokenValue } from '../src/server/mcp-auth.ts';
import { TelegramConnector } from '../src/server/channels/telegram.ts';
import type { Agent } from '../src/shared/types.ts';
import { harness, type Harness } from './helpers/harness.ts';

let h: Harness | undefined;
let oauthServer: http.Server | undefined;
afterEach(() => {
  oauthServer?.close();
  oauthServer = undefined;
  h?.cleanup();
  h = undefined;
});

const headers = { 'x-agentdeck': '1', 'Content-Type': 'application/json' };

/** A tiny MCP server behind OAuth: discovery, dynamic registration, PKCE code exchange and refresh. */
async function fakeOAuthServer() {
  const seen: { registered: number; exchanges: number; refreshes: number; verifier?: string; challenge?: string } = { registered: 0, exchanges: 0, refreshes: 0 };
  let n = 0;
  oauthServer = http.createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(oauthServer!.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const body = await new Promise<string>((r) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => r(b));
    });
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/mcp') {
      if (req.headers.authorization?.startsWith('Bearer access-')) return json(200, { jsonrpc: '2.0', id: 1, result: {} });
      res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }).end();
      return;
    }
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return json(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    if (url.pathname === '/register') {
      seen.registered++;
      return json(201, { ...JSON.parse(body), client_id: `client-${seen.registered}` });
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      if (form.get('grant_type') === 'authorization_code') {
        seen.exchanges++;
        seen.verifier = form.get('code_verifier') ?? undefined;
        if (form.get('code') !== 'good-code') return json(400, { error: 'invalid_grant' });
      } else seen.refreshes++;
      n++;
      return json(200, { access_token: `access-${n}`, token_type: 'Bearer', expires_in: 3600, refresh_token: `refresh-${n}` });
    }
    res.writeHead(404).end();
  });
  oauthServer.listen(0, '127.0.0.1');
  await new Promise((r) => oauthServer!.once('listening', r));
  return { url: `http://127.0.0.1:${(oauthServer.address() as AddressInfo).port}/mcp`, seen };
}

describe('connector keys', () => {
  it('stores API keys out of the agent settings and puts them in the run config', async () => {
    h = harness();
    const app = createApi(h.platform);
    const { store } = h.platform;
    const agent = store.createAgent({ name: 'Coder' });
    let res = await app.request(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        mcpServers: [
          { name: 'github', type: 'http', url: 'https://api.githubcopilot.com/mcp/', enabled: true, auth: 'token', token: 'ghp_secret123' },
          { name: 'local', type: 'stdio', command: 'npx', args: ['-y', 'x'], enabled: true, auth: 'token', tokenName: 'X_KEY', token: 'k-456' },
          { name: 'docs', type: 'http', url: 'https://mcp.context7.com/mcp', enabled: true, auth: 'none' },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as Agent;
    expect(JSON.stringify(updated)).not.toContain('ghp_secret123');
    expect(JSON.stringify(store.agent(agent.id))).not.toContain('k-456');
    expect(updated.mcpServers.map((s) => [s.name, s.hasToken, !!s.id])).toEqual([
      ['github', true, true],
      ['local', true, true],
      ['docs', false, true],
    ]);

    const build = mcpBuilder({ config: h.platform.config, store, composio: h.platform.composio, log: h.platform.log, mcpAuth: h.platform.mcpAuth });
    const servers = (await build(store.agent(agent.id)!, 'run-1', () => undefined)) as Record<string, any>;
    expect(servers.github.headers.Authorization).toBe('Bearer ghp_secret123');
    expect(servers.local.env.X_KEY).toBe('k-456');
    expect(servers.docs.headers).toEqual({});

    // Saving again without the key keeps it; removing a connector deletes its key.
    const kept = updated.mcpServers.filter((s) => s.name !== 'local');
    res = await app.request(`/api/agents/${agent.id}`, { method: 'PATCH', headers, body: JSON.stringify({ mcpServers: kept }) });
    expect(((await res.json()) as Agent).mcpServers[0].hasToken).toBe(true);
    expect(store.mcpSecretIds(agent.id)).toEqual([updated.mcpServers[0].id]);

    // A key-based connector without a key is left out of the run, with a note.
    store.deleteMcpSecret(agent.id, updated.mcpServers[0].id!);
    const notes: string[] = [];
    const again = (await build(store.agent(agent.id)!, 'run-2', (n) => notes.push(n))) as Record<string, any>;
    expect(again.github).toBeUndefined();
    expect(notes[0]).toMatch(/github has no API key saved/);
  });

  it('sends keys the way the header expects', () => {
    expect(tokenValue({}, 'abc')).toBe('Bearer abc');
    expect(tokenValue({}, 'Basic xyz')).toBe('Basic xyz');
    expect(tokenValue({ tokenName: 'X-Api-Key' }, 'abc')).toBe('abc');
  });
});

describe('connector sign-in (OAuth)', () => {
  it('registers, signs in with PKCE, gives runs the token and renews it', async () => {
    const remote = await fakeOAuthServer();
    h = harness();
    const app = createApi(h.platform);
    const { store, mcpAuth } = h.platform;
    const agent = store.createAgent({ name: 'Planner' });

    const probe = await app.request('/api/mcp/probe', { method: 'POST', headers, body: JSON.stringify({ url: remote.url }) });
    expect(((await probe.json()) as { auth: string }).auth).toBe('oauth');

    const saved = (await (
      await app.request(`/api/agents/${agent.id}`, { method: 'PATCH', headers, body: JSON.stringify({ mcpServers: [{ name: 'notes', type: 'http', url: remote.url, enabled: true, auth: 'oauth' }] }) })
    ).json()) as Agent;
    const id = saved.mcpServers[0].id!;

    // Not signed in yet: the run leaves it out and says why.
    const build = mcpBuilder({ config: h.platform.config, store, composio: h.platform.composio, log: h.platform.log, mcpAuth });
    const notes: string[] = [];
    expect(((await build(store.agent(agent.id)!, 'r', (n) => notes.push(n))) as Record<string, unknown>).notes).toBeUndefined();
    expect(notes[0]).toMatch(/notes is off for this run: notes is not signed in/);

    const start = await app.request(`/api/agents/${agent.id}/mcp-auth/${id}/sign-in`, { method: 'POST', headers, body: JSON.stringify({ origin: 'http://localhost:4900' }) });
    expect(start.status).toBe(200);
    const authUrl = new URL(((await start.json()) as { url: string }).url);
    expect(authUrl.pathname).toBe('/authorize');
    expect(authUrl.searchParams.get('client_id')).toBe('client-1');
    expect(authUrl.searchParams.get('redirect_uri')).toBe('http://localhost:4900/api/mcp-oauth/callback');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const state = authUrl.searchParams.get('state')!;

    // A wrong state is refused; the real one finishes the sign-in.
    expect((await app.request(`/api/mcp-oauth/callback?state=nope&code=good-code`)).status).toBe(400);
    const done = await app.request(`/api/mcp-oauth/callback?state=${state}&code=good-code`);
    expect(done.status).toBe(200);
    expect(await done.text()).toContain('Signed in');
    expect(remote.seen.verifier).toHaveLength(43);
    expect((await app.request(`/api/mcp-oauth/callback?state=${state}&code=good-code`)).status).toBe(400);

    const status = (await (await app.request(`/api/agents/${agent.id}/mcp-auth`)).json()) as { id: string; signedIn: boolean; expiresAt: number }[];
    expect(status[0]).toMatchObject({ id, signedIn: true });
    expect(JSON.stringify(status)).not.toContain('access-');

    let servers = (await build(store.agent(agent.id)!, 'r', () => undefined)) as Record<string, any>;
    expect(servers.notes.headers.Authorization).toBe('Bearer access-1');

    // Close to expiry, the next run renews it with the refresh token.
    const secret = store.mcpSecret(agent.id, id)!;
    store.saveMcpSecret(agent.id, id, { ...secret, obtainedAt: Date.now() - 3590_000 });
    servers = (await build(store.agent(agent.id)!, 'r', () => undefined)) as Record<string, any>;
    expect(servers.notes.headers.Authorization).toBe('Bearer access-2');
    expect(remote.seen.refreshes).toBe(1);

    // Signing in from the public link registers a client for that address.
    const again = await app.request(`/api/agents/${agent.id}/mcp-auth/${id}/sign-in`, { method: 'POST', headers, body: JSON.stringify({ origin: 'https://deck.example.com' }) });
    expect(new URL(((await again.json()) as { url: string }).url).searchParams.get('client_id')).toBe('client-2');

    const out = (await (await app.request(`/api/agents/${agent.id}/mcp-auth/${id}/sign-out`, { method: 'POST', headers })).json()) as { signedIn: boolean }[];
    expect(out[0].signedIn).toBe(false);
  });
});

describe('own or shared computer', () => {
  it('is chosen at setup and decides the container and instructions', async () => {
    h = harness();
    const app = createApi(h.platform);
    const res = await app.request('/api/agents', { method: 'POST', headers, body: JSON.stringify({ name: 'Light', persona: 'Be brief.', ownComputer: false }) });
    const light = (await res.json()) as Agent;
    expect(light.ownComputer).toBe(false);
    const own = h.platform.store.createAgent({ name: 'Heavy' });
    expect(own.ownComputer).toBe(true);

    // It cannot be switched afterwards.
    const patched = (await (await app.request(`/api/agents/${light.id}`, { method: 'PATCH', headers, body: JSON.stringify({ ownComputer: true }) })).json()) as Agent;
    expect(patched.ownComputer).toBe(false);

    const docker = new DockerComputer({} as never, { image: 'x', memoryMb: () => 1024, hostAlias: 'h', log: h.platform.log });
    expect(docker.containerName(own)).toBe('opendeck-heavy');
    expect(docker.containerName(light)).toBe(sharedName(light.workspaceId));
    expect(docker.volumeName(light)).toBe(`${sharedName(light.workspaceId)}-home`);

    const peers = h.platform.store.agents(light.workspaceId);
    const shared = systemPrompt(light, peers);
    expect(shared).toMatch(/You share a Linux computer/);
    expect(shared).toContain('/home/agent/workspace/light/outbox');
    expect(shared).toContain('Be brief.');
    expect(systemPrompt(own, peers)).toMatch(/You have your own Linux computer/);
  });
});

describe('pages and media in the chat', () => {
  it('answers byte ranges for video players', async () => {
    const data = Buffer.from('0123456789');
    const part = fileResponse(data, 'bytes=2-5', { 'Content-Type': 'video/mp4' });
    expect(part.status).toBe(206);
    expect(part.headers.get('Content-Range')).toBe('bytes 2-5/10');
    expect(Buffer.from(await part.arrayBuffer()).toString()).toBe('2345');
    expect((await fileResponse(data, 'bytes=-3', {}).arrayBuffer()).byteLength).toBe(3);
    expect(fileResponse(data, 'bytes=20-', {}).status).toBe(416);
    expect(fileResponse(data, undefined, {}).headers.get('Accept-Ranges')).toBe('bytes');
  });

  it('serves an agent page sandboxed, sized to its content, with its files next to it', async () => {
    h = harness();
    const app = createApi(h.platform);
    const agent = h.platform.store.createAgent({ name: 'Reporter' });
    await h.platform.computer.writeFile(agent, '/home/agent/workspace/outbox/report.html', '<html><body><h1>Status</h1><img src="chart.png"></body></html>');
    await h.platform.computer.writeFile(agent, '/home/agent/workspace/outbox/chart.png', Buffer.from('89504e47', 'hex'));
    const page = await app.request(`/api/agents/${agent.id}/view/home/agent/workspace/outbox/report.html`);
    expect(page.status).toBe(200);
    expect(page.headers.get('Content-Security-Policy')).toMatch(/sandbox allow-scripts/);
    expect(page.headers.get('Content-Security-Policy')).not.toMatch(/allow-same-origin/);
    const html = await page.text();
    expect(html).toContain('agentdeckHeight');
    expect(html.indexOf('agentdeckHeight')).toBeLessThan(html.indexOf('</body>'));
    const img = await app.request(`/api/agents/${agent.id}/view/home/agent/workspace/outbox/chart.png`);
    expect(img.headers.get('Content-Type')).toBe('image/png');
    expect((await app.request(`/api/agents/${agent.id}/view/etc/passwd`)).status).toBeGreaterThanOrEqual(400);
    expect(withHeightReporter('<p>no body</p>')).toMatch(/^<p>no body<\/p><script>/);
  });
});

describe('videos on chat apps', () => {
  it('sends an mp4 to Telegram as a playable video', async () => {
    const calls: { method: string; fields: string[] }[] = [];
    const host = {
      record: () => ({ config: { botToken: '1:T' } }),
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ method: String(url).split('/').pop()!, fields: init.body instanceof FormData ? [...init.body.keys()] : [] });
        return Response.json({ ok: true, result: {} });
      }) as typeof fetch,
    };
    const tg = new TelegramConnector(host as never);
    await tg.send('42', 'here', [
      { name: 'clip.mp4', data: Buffer.from('x') },
      { name: 'pic.png', data: Buffer.from('x') },
      { name: 'report.html', data: Buffer.from('x') },
    ]);
    expect(calls.map((c) => c.method)).toEqual(['sendMessage', 'sendVideo', 'sendPhoto', 'sendDocument']);
    expect(calls[1].fields).toEqual(['chat_id', 'supports_streaming', 'video']);
  });
});
