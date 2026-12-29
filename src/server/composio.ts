import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import type { Store } from './db.ts';
import type { Settings } from './settings.ts';
import type { Agent } from '../shared/types.ts';

const BASE = 'https://backend.composio.dev';
/** Composio Connect: the personal MCP server that `ck_` consumer keys use. */
export const CONNECT_MCP_URL = 'https://connect.composio.dev/mcp';
/** Toolkits AgentDeck checks for accounts in Connect mode, besides the ones connected through it. */
const CONNECT_DEFAULT_TOOLKITS = ['gmail', 'googlecalendar', 'instagram', 'youtube', 'slack', 'higgsfield_mcp', 'higgsfield'];

/**
 * Composio has two kinds of key:
 * - `ck_…` consumer key (Composio Connect, composio.dev "For You"): one personal set of accounts, shared by every agent.
 * - `ak_…` project API key (platform dashboard): each agent is its own Composio user with its own accounts.
 */
export type ComposioMode = 'connect' | 'project';
export const composioMode = (key: string): ComposioMode => (key.trim().startsWith('ck_') ? 'connect' : 'project');
const SESSION_TTL_MS = 6 * 3600 * 1000;

interface CachedSession {
  sessionId: string;
  url: string;
  headers: Record<string, string>;
  createdAt: number;
}

export interface ConnectedAccount {
  id: string;
  toolkit: string;
  alias: string | null;
  status: string;
  createdAt: string | null;
}

/**
 * Composio connects agents to external accounts (Gmail, Instagram, YouTube, ...).
 * Each agent is its own Composio user, so an agent only sees the accounts connected for it.
 */
export class Composio {
  constructor(
    private store: Store,
    private settings: Settings,
    private log: Logger,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  /**
   * Whose Composio key an agent uses: on OpenDeck everyone brings their own. Without a resolver
   * (single-owner use) every agent uses the key in Settings.
   */
  keyFor: (agent: Agent) => string | null = () => this.settings.composioKey();

  private keyOf(agent: Agent): string {
    const key = this.keyFor(agent)?.trim();
    if (!key) throw new Error('Add your Composio API key under Account first.');
    return key;
  }

  enabled(agent?: Agent) {
    return !!(agent ? this.keyFor(agent) : this.settings.composioKey());
  }

  mode(agent?: Agent): ComposioMode | null {
    const key = agent ? this.keyFor(agent) : this.settings.composioKey();
    return key ? composioMode(key) : null;
  }

  /** Checks a key with Composio before it is saved, so a bad key never looks connected. */
  async verify(key: string): Promise<{ ok: true; mode: ComposioMode } | { ok: false; mode: ComposioMode; error: string }> {
    const mode = composioMode(key);
    try {
      if (mode === 'connect') {
        const client = await this.connectClient(key);
        await client.close();
      } else {
        const response = await this.fetchImpl(`${BASE}/api/v3/toolkits?limit=1`, {
          headers: { 'x-api-key': key.trim() },
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) {
          const text = await response.text();
          let message = text.slice(0, 200);
          try {
            message = JSON.parse(text)?.error?.message ?? message;
          } catch {
            /* keep raw text */
          }
          throw new Error(`Composio ${response.status}: ${message}`);
        }
      }
      return { ok: true, mode };
    } catch (error) {
      return { ok: false, mode, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async connectClient(key: string) {
    const transport = new StreamableHTTPClientTransport(new URL(CONNECT_MCP_URL), {
      requestInit: { headers: { 'x-consumer-api-key': key.trim() } },
      fetch: this.fetchImpl,
    });
    const client = new Client({ name: 'agentdeck', version: '0.1.0' });
    try {
      await client.connect(transport);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(/401|unauthori[sz]ed|invalid/i.test(message) ? `Composio rejected the consumer key (${message})` : message);
    }
    return client;
  }

  /** Runs COMPOSIO_MANAGE_CONNECTIONS on Composio Connect and returns its data. */
  private async manage(key: string, toolkits: Array<{ name: string; action: 'add' | 'list' | 'remove'; alias?: string; account_id?: string }>) {
    const client = await this.connectClient(key);
    try {
      const result: any = await client.callTool({ name: 'COMPOSIO_MANAGE_CONNECTIONS', arguments: { toolkits } });
      const text = (result?.content ?? []).find((part: any) => part?.type === 'text')?.text ?? '{}';
      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`Composio: ${String(text).slice(0, 300)}`);
      }
      if (result?.isError || parsed?.successful === false) throw new Error(`Composio: ${parsed?.error ?? String(text).slice(0, 300)}`);
      return parsed?.data ?? parsed;
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  /** Toolkits connected through one Connect key, remembered per key (never the key itself). */
  private toolkitSetting(key: string) {
    return `composio_connect_toolkits:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  }
  private connectToolkits(key: string): string[] {
    const saved = JSON.parse(this.store.setting(this.toolkitSetting(key)) ?? this.store.setting('composio_connect_toolkits') ?? '[]') as string[];
    return [...new Set([...CONNECT_DEFAULT_TOOLKITS, ...saved])];
  }

  private rememberToolkit(key: string, toolkit: string) {
    const saved = JSON.parse(this.store.setting(this.toolkitSetting(key)) ?? '[]') as string[];
    if (!saved.includes(toolkit)) this.store.setSetting(this.toolkitSetting(key), JSON.stringify([...saved, toolkit]));
  }

  private async call(key: string, method: string, pathname: string, body?: unknown) {
    const response = await this.fetchImpl(`${BASE}${pathname}`, {
      method,
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    if (!response.ok) {
      const message = data?.error?.message ?? data?.message ?? data?.error ?? text.slice(0, 300);
      throw new Error(`Composio ${response.status}: ${typeof message === 'string' ? message : JSON.stringify(message)}`);
    }
    return data;
  }

  private cacheKey(agent: Agent) {
    return `composio_session:${agent.id}`;
  }

  /** The MCP server entry for an agent, creating or reusing a Composio session. */
  async mcpFor(agent: Agent, options: { refresh?: boolean } = {}): Promise<{ url: string; headers: Record<string, string> }> {
    const key = this.keyOf(agent);
    if (composioMode(key) === 'connect') return { url: CONNECT_MCP_URL, headers: { 'x-consumer-api-key': key } };
    const raw = this.store.setting(this.cacheKey(agent));
    const cached = raw ? (JSON.parse(raw) as CachedSession) : null;
    if (cached && !options.refresh && Date.now() - cached.createdAt < SESSION_TTL_MS) return cached;
    const session = await this.session(agent);
    return session;
  }

  private async session(agent: Agent): Promise<CachedSession> {
    const data = await this.call(this.keyOf(agent), 'POST', '/api/v3.1/tool_router/session', {
      user_id: agent.id,
      multi_account: { enable: true, max_accounts_per_toolkit: 10, require_explicit_selection: false },
    });
    const sessionId = data?.session_id ?? data?.id;
    const url = data?.mcp?.url ?? data?.mcp_url ?? data?.url;
    if (!sessionId || !url) throw new Error('Composio did not return a session MCP address.');
    const session: CachedSession = { sessionId, url, headers: data?.mcp?.headers ?? {}, createdAt: Date.now() };
    this.store.setSetting(this.cacheKey(agent), JSON.stringify(session));
    this.log.info({ component: 'composio', agentId: agent.id }, 'Composio session created');
    return session;
  }

  /**
   * Runs Composio tools for an agent from AgentDeck itself (not inside a run), through the same
   * tool session the agent uses, so it works with both kinds of key. `run(slug, args)` returns the
   * tool's data, or throws with the tool's error.
   */
  async withTools<T>(agent: Agent, work: (run: (slug: string, args: Record<string, unknown>) => Promise<any>) => Promise<T>): Promise<T> {
    const mcp = await this.mcpFor(agent);
    const client = new Client({ name: 'agentdeck', version: '0.1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: mcp.headers }, fetch: this.fetchImpl }));
    const run = async (slug: string, args: Record<string, unknown>) => {
      const result = await client.callTool(
        { name: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: { tools: [{ tool_slug: slug, arguments: args }], sync_response_to_workbench: false, thought: `AgentDeck runs ${slug}` } },
        undefined,
        { timeout: 90_000 },
      );
      const text = ((result.content as Array<{ type: string; text?: string }>) ?? []).map((c) => c.text ?? '').join('');
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`Composio: ${text.slice(0, 200) || 'no answer'}`);
      }
      const response = data?.data?.results?.[0]?.response ?? data?.data?.results?.[0];
      if (!data?.successful || !response?.successful) {
        const message = response?.error ?? data?.error ?? data?.data?.results?.[0]?.error ?? 'the tool failed';
        throw new Error(`${slug}: ${typeof message === 'string' ? message : JSON.stringify(message)}`.slice(0, 400));
      }
      if (response.data === undefined) throw new Error(`${slug}: Composio shortened the answer; ask for less at a time.`);
      return response.data;
    };
    try {
      return await work(run);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  /** Starts connecting an account. Returns the page the owner opens to sign in. */
  async link(agent: Agent, toolkit: string, alias?: string): Promise<{ redirectUrl: string }> {
    const key = this.keyOf(agent);
    if (composioMode(key) === 'connect') {
      const slug = toolkit.trim().toLowerCase();
      const data = await this.manage(key, [{ name: slug, action: 'add', ...(alias?.trim() ? { alias: alias.trim() } : {}) }]);
      const redirectUrl = findUrl(data?.results?.[slug] ?? data);
      if (!redirectUrl) throw new Error(`Composio did not return a sign-in link: ${JSON.stringify(data?.results?.[slug] ?? data).slice(0, 300)}`);
      this.rememberToolkit(key, slug);
      return { redirectUrl };
    }
    const session = await this.mcpFor(agent);
    const attempt = async (sessionId: string) =>
      this.call(key, 'POST', `/api/v3.1/tool_router/session/${encodeURIComponent(sessionId)}/link`, {
        toolkit: toolkit.trim().toLowerCase(),
        ...(alias?.trim() ? { alias: alias.trim() } : {}),
      });
    let data: any;
    try {
      data = await attempt((session as CachedSession).sessionId);
    } catch (error) {
      // Sessions expire; make a fresh one and try once more.
      const fresh = await this.session(agent);
      data = await attempt(fresh.sessionId);
      void error;
    }
    const redirectUrl = data?.redirect_url ?? data?.redirectUrl ?? data?.url;
    if (!redirectUrl) throw new Error('Composio did not return a sign-in link.');
    return { redirectUrl };
  }

  async accounts(agent: Agent): Promise<ConnectedAccount[]> {
    const key = this.keyOf(agent);
    if (composioMode(key) === 'connect') {
      const data = await this.manage(key, this.connectToolkits(key).map((name) => ({ name, action: 'list' as const })));
      const results = (data?.results ?? {}) as Record<string, { accounts?: Array<Record<string, any>> }>;
      return Object.entries(results).flatMap(([toolkit, entry]) =>
        (entry?.accounts ?? []).map((item) => ({
          // The toolkit is part of the id because Connect needs it to remove an account.
          id: `${toolkit}:${String(item.id ?? item.account_id ?? '')}`,
          toolkit,
          alias: item.alias ?? null,
          status: String(item.status ?? 'unknown'),
          createdAt: item.created_at ?? null,
        })),
      );
    }
    const data = await this.call(key, 'GET', `/api/v3/connected_accounts?user_ids=${encodeURIComponent(agent.id)}&limit=100`);
    const items = (data?.items ?? data?.data ?? []) as Array<Record<string, any>>;
    return items.map((item) => ({
      id: String(item.id ?? item.nanoid ?? ''),
      toolkit: String(item.toolkit?.slug ?? item.toolkit_slug ?? item.appName ?? 'unknown'),
      alias: item.alias ?? item.word_id ?? null,
      status: String(item.status ?? 'unknown'),
      createdAt: item.created_at ?? null,
    }));
  }

  async disconnect(agent: Agent, accountId: string) {
    const key = this.keyOf(agent);
    if (composioMode(key) === 'connect') {
      const split = accountId.indexOf(':');
      if (split < 1) throw new Error('Unknown account.');
      await this.manage(key, [{ name: accountId.slice(0, split), action: 'remove', account_id: accountId.slice(split + 1) }]);
      return;
    }
    await this.call(key, 'DELETE', `/api/v3/connected_accounts/${encodeURIComponent(accountId)}`);
  }

  forget(agent: Agent) {
    this.store.setSetting(this.cacheKey(agent), null);
  }
}

/** Finds the sign-in link in a Composio response, whatever the field is called. */
export function findUrl(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, item] of entries)
    if (typeof item === 'string' && /^https?:\/\//.test(item) && /redirect|url|link/i.test(key)) return item;
  for (const [, item] of entries) {
    const found = Array.isArray(item) ? item.map(findUrl).find(Boolean) : findUrl(item);
    if (found) return found;
  }
  return null;
}
