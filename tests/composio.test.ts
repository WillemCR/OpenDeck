import { afterEach, describe, expect, it } from 'vitest';
import { testApi as createApi } from './helpers/harness.ts';
import { CONNECT_MCP_URL, composioMode, findUrl } from '../src/server/composio.ts';
import { mcpBuilder } from '../src/server/platform.ts';
import { harness, type Harness } from './helpers/harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function setup(fetchImpl: typeof fetch) {
  h = harness({ fetchImpl });
  const app = createApi(h.platform);
  const put = (body: unknown) =>
    app.request('/api/settings', { method: 'PUT', body: JSON.stringify(body), headers: { 'x-agentdeck': '1', 'Content-Type': 'application/json' } });
  return { app, put };
}

describe('Composio keys', () => {
  it('tells the two key kinds apart', () => {
    expect(composioMode('ck_abc')).toBe('connect');
    expect(composioMode('  ck_abc ')).toBe('connect');
    expect(composioMode('ak_abc')).toBe('project');
  });

  it('finds the sign-in link whatever Composio calls it', () => {
    expect(findUrl({ status: 'initiated', redirect_url: 'https://connect.composio.dev/link/x' })).toBe('https://connect.composio.dev/link/x');
    expect(findUrl({ accounts: [{ auth: { connectionLink: 'https://a.b/c' } }] })).toBe('https://a.b/c');
    expect(findUrl({ note: 'https://not-a-link-field.example' })).toBeNull();
  });

  it('refuses to save a key Composio rejects, and keeps the old one', async () => {
    const { put } = setup((async () => json(401, { error: { message: 'Invalid API key: ak_**bad' } })) as typeof fetch);
    const res = await put({ composioKey: 'ak_bad' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/rejected this key.*Invalid API key/);
    expect(h.platform.settings.composioKey()).toBeNull();
  });

  it('saves a project key Composio accepts', async () => {
    const seen: string[] = [];
    const { put } = setup((async (url: string, init?: RequestInit) => {
      seen.push(`${url} ${(init?.headers as Record<string, string>)['x-api-key']}`);
      return json(200, { items: [] });
    }) as typeof fetch);
    const res = await put({ composioKey: ' ak_good ' });
    expect(res.status).toBe(200);
    const view = await res.json();
    expect(view).toMatchObject({ composioKeySet: true, composioMode: 'project' });
    expect(seen[0]).toMatch(/toolkits\?limit=1 ak_good$/);
  });

  it('removing the key needs no check', async () => {
    const { put } = setup((async () => {
      throw new Error('should not be called');
    }) as typeof fetch);
    h.platform.settings.update({ composioKey: 'ak_old' });
    const res = await put({ composioKey: null });
    expect(res.status).toBe(200);
    expect(h.platform.settings.composioKey()).toBeNull();
  });

  it('gives agents Composio Connect with the consumer key header', async () => {
    h = harness();
    h.platform.settings.update({ composioKey: 'ck_personal' });
    const agent = h.platform.store.createAgent({ name: 'Mailer' });
    const { config: cfg, store, composio } = h.platform;
    const build = mcpBuilder({ config: cfg, store, composio, log: (await import('pino')).default({ level: 'silent' }) });
    const servers = (await build(agent, 'run-1', () => undefined)) as Record<string, any>;
    expect(servers.composio).toEqual({ type: 'http', url: CONNECT_MCP_URL, headers: { 'x-consumer-api-key': 'ck_personal' } });
  });
});
