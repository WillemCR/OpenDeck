import { randomBytes } from 'node:crypto';
import type { Logger } from 'pino';
import {
  auth,
  discoverOAuthServerInfo,
  extractResourceMetadataUrl,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Store } from './db.ts';
import type { Agent, McpServerConfig } from '../shared/types.ts';

/** What AgentDeck keeps for one connector: an API key, or an OAuth sign-in. Never shown to the browser. */
export interface McpSecret {
  token?: string;
  redirectUrl?: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  obtainedAt?: number;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
}

export interface McpAuthStatus {
  id: string;
  hasToken: boolean;
  signedIn: boolean;
  /** When the sign-in's access expires; AgentDeck renews it before runs when the service allows. */
  expiresAt: number | null;
}

export type ProbeResult = { auth: 'none' | 'oauth' | 'token'; detail: string };

const PENDING_MS = 15 * 60_000;
const RENEW_MARGIN_MS = 2 * 60_000;

/** The key a connector's secrets are stored under: its id, or its name for ones saved before ids. */
export const serverKey = (server: Pick<McpServerConfig, 'id' | 'name'>) => server.id || `name:${server.name}`;

/** The header (or variable) value for an API key: "Bearer …" unless the key already says how it is sent. */
export function tokenValue(server: Pick<McpServerConfig, 'tokenName'>, token: string) {
  const name = server.tokenName || 'Authorization';
  return name.toLowerCase() === 'authorization' && !/^(bearer|basic|token)\s/i.test(token) ? `Bearer ${token}` : token;
}

/**
 * Signs agents in to MCP servers that need it. API keys are stored here instead of in the agent's
 * settings; OAuth sign-ins run in the owner's browser (with dynamic client registration and PKCE)
 * and their tokens are renewed before each run.
 */
export class McpAuth {
  private pending = new Map<string, { agentId: string; serverId: string; redirectUrl: string; at: number }>();

  constructor(private deps: { store: Store; log: Logger; fetchFn?: typeof fetch }) {}

  private load(agentId: string, id: string): McpSecret {
    return this.deps.store.mcpSecret(agentId, id) ?? {};
  }
  private save(agentId: string, id: string, secret: McpSecret) {
    this.deps.store.saveMcpSecret(agentId, id, secret);
  }

  setToken(agentId: string, id: string, token: string) {
    this.save(agentId, id, { ...this.load(agentId, id), token });
  }
  clearToken(agentId: string, id: string) {
    const { token: _gone, ...rest } = this.load(agentId, id);
    this.save(agentId, id, rest);
  }
  token(agentId: string, id: string) {
    return this.load(agentId, id).token ?? null;
  }

  /** Forgets everything stored for connectors the agent no longer has. */
  prune(agentId: string, keep: string[]) {
    for (const id of this.deps.store.mcpSecretIds(agentId)) if (!keep.includes(id)) this.deps.store.deleteMcpSecret(agentId, id);
  }

  status(agent: Agent): McpAuthStatus[] {
    return agent.mcpServers.map((server) => {
      const id = serverKey(server);
      const secret = this.load(agent.id, id);
      const expiresIn = secret.tokens?.expires_in;
      return {
        id,
        hasToken: !!secret.token,
        signedIn: !!secret.tokens?.access_token,
        expiresAt: secret.tokens && expiresIn && secret.obtainedAt ? secret.obtainedAt + expiresIn * 1000 : null,
      };
    });
  }

  private provider(agentId: string, id: string, redirectUrl: string, capture?: { url?: URL; state?: string }): OAuthClientProvider {
    const read = () => this.load(agentId, id);
    const write = (patch: Partial<McpSecret>) => this.save(agentId, id, { ...read(), ...patch });
    const metadata: OAuthClientMetadata = {
      client_name: 'AgentDeck',
      redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    return {
      get redirectUrl() {
        return redirectUrl;
      },
      get clientMetadata() {
        return metadata;
      },
      state: () => capture?.state ?? randomBytes(16).toString('hex'),
      // A client registered for another address (localhost vs. the public link) registers again.
      clientInformation: () => (read().redirectUrl === redirectUrl ? read().client : undefined),
      saveClientInformation: (client) => write({ client, redirectUrl }),
      tokens: () => read().tokens,
      saveTokens: (tokens) => write({ tokens, obtainedAt: Date.now() }),
      redirectToAuthorization: (url) => {
        if (capture) capture.url = url;
      },
      saveCodeVerifier: (verifier) => write({ verifier }),
      codeVerifier: () => {
        const verifier = read().verifier;
        if (!verifier) throw new Error('The sign-in expired. Start it again.');
        return verifier;
      },
      saveDiscoveryState: (discovery) => write({ discovery }),
      discoveryState: () => read().discovery,
      invalidateCredentials: (scope) => {
        const s = read();
        if (scope === 'all') this.save(agentId, id, { token: s.token });
        else if (scope === 'client') write({ client: undefined, redirectUrl: undefined });
        else if (scope === 'tokens') write({ tokens: undefined, obtainedAt: undefined });
        else if (scope === 'verifier') write({ verifier: undefined });
        else if (scope === 'discovery') write({ discovery: undefined });
      },
    };
  }

  /** Starts a sign-in: returns the page the owner opens to approve AgentDeck. */
  async start(agent: Agent, server: McpServerConfig, redirectUrl: string): Promise<{ url: string } | { signedIn: true }> {
    if (!server.url) throw new Error('This connector has no URL.');
    const id = serverKey(server);
    for (const [key, p] of this.pending) if (Date.now() - p.at > PENDING_MS) this.pending.delete(key);
    // Signing in again replaces the old sign-in.
    const { token } = this.load(agent.id, id);
    const kept = this.load(agent.id, id);
    this.save(agent.id, id, { token, client: kept.client, redirectUrl: kept.redirectUrl });
    const capture: { url?: URL; state: string } = { state: randomBytes(16).toString('hex') };
    try {
      const result = await auth(this.provider(agent.id, id, redirectUrl, capture), { serverUrl: server.url, fetchFn: this.deps.fetchFn });
      if (result === 'AUTHORIZED') return { signedIn: true };
    } catch (error) {
      throw new Error(friendly(error));
    }
    if (!capture.url) throw new Error('The service did not return a sign-in page.');
    this.pending.set(capture.state, { agentId: agent.id, serverId: id, redirectUrl, at: Date.now() });
    this.deps.log.info({ component: 'mcp-auth', agentId: agent.id, server: server.name }, `Sign-in started for ${server.name}`);
    return { url: capture.url.toString() };
  }

  /** The owner came back from the service's sign-in page. */
  async finish(state: string, code: string): Promise<{ agentId: string; serverId: string }> {
    const pending = this.pending.get(state);
    if (!pending || Date.now() - pending.at > PENDING_MS) throw new Error('This sign-in link expired or was already used. Start it again from AgentDeck.');
    this.pending.delete(state);
    const agent = this.deps.store.agent(pending.agentId);
    const server = agent?.mcpServers.find((s) => serverKey(s) === pending.serverId);
    if (!agent || !server?.url) throw new Error('That connector was removed.');
    try {
      const result = await auth(this.provider(agent.id, pending.serverId, pending.redirectUrl), {
        serverUrl: server.url,
        authorizationCode: code,
        fetchFn: this.deps.fetchFn,
      });
      if (result !== 'AUTHORIZED') throw new Error('The service did not finish the sign-in.');
    } catch (error) {
      throw new Error(friendly(error));
    }
    this.deps.log.info({ component: 'mcp-auth', agentId: agent.id, server: server.name }, `Signed in to ${server.name}`);
    return pending;
  }

  signOut(agentId: string, id: string) {
    const { token } = this.load(agentId, id);
    this.save(agentId, id, { token });
  }

  /** The Authorization header for a run, renewing the access first when it is about to expire. */
  async bearer(agent: Agent, server: McpServerConfig): Promise<string> {
    const id = serverKey(server);
    const secret = this.load(agent.id, id);
    if (!secret.tokens?.access_token) throw new Error(`${server.name} is not signed in. Sign in under Connectors.`);
    const expiresAt = secret.tokens.expires_in && secret.obtainedAt ? secret.obtainedAt + secret.tokens.expires_in * 1000 : null;
    if (expiresAt && expiresAt - RENEW_MARGIN_MS < Date.now()) {
      if (!secret.tokens.refresh_token || !secret.redirectUrl) throw new Error(`${server.name}'s sign-in expired. Sign in again under Connectors.`);
      try {
        const result = await auth(this.provider(agent.id, id, secret.redirectUrl), { serverUrl: server.url!, fetchFn: this.deps.fetchFn });
        if (result !== 'AUTHORIZED') throw new Error('renewal was refused');
      } catch (error) {
        this.deps.log.warn({ component: 'mcp-auth', agentId: agent.id, server: server.name, err: error }, `Could not renew ${server.name}`);
        throw new Error(`${server.name}'s sign-in expired and could not be renewed. Sign in again under Connectors.`);
      }
    }
    const fresh = this.load(agent.id, id).tokens!;
    return `${fresh.token_type && fresh.token_type.toLowerCase() !== 'bearer' ? fresh.token_type : 'Bearer'} ${fresh.access_token}`;
  }

  /** Finds out how a server wants to be signed in to. */
  async probe(url: string, type: 'http' | 'sse' = 'http'): Promise<ProbeResult> {
    const fetchFn = this.deps.fetchFn ?? fetch;
    let res: Response;
    try {
      res =
        type === 'sse'
          ? await fetchFn(url, { headers: { Accept: 'text/event-stream' }, signal: AbortSignal.timeout(10_000) })
          : await fetchFn(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'AgentDeck', version: '1' } },
              }),
              signal: AbortSignal.timeout(10_000),
            });
      void res.body?.cancel().catch(() => undefined);
    } catch (error) {
      return { auth: 'none', detail: `Could not reach the server: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (res.ok) return { auth: 'none', detail: 'The server answered without signing in.' };
    if (res.status !== 401 && res.status !== 403) return { auth: 'none', detail: `The server answered ${res.status}. Check the URL.` };
    try {
      const info = await discoverOAuthServerInfo(url, { resourceMetadataUrl: extractResourceMetadataUrl(res), fetchFn: this.deps.fetchFn });
      if (info.authorizationServerMetadata?.registration_endpoint) return { auth: 'oauth', detail: 'Signs in with your account (OAuth).' };
      return { auth: 'token', detail: 'This service needs an access token or API key; it does not let new apps sign in on their own.' };
    } catch {
      return { auth: 'token', detail: 'The server needs an access token or API key.' };
    }
  }
}

function friendly(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  if (/registration/i.test(text) && /not support|dynamic/i.test(text))
    return 'This service does not let new apps sign in on their own. Use an access token or API key instead.';
  return text;
}
