import { useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, LogIn, LogOut, Pencil, Plus, Search, Trash2, TriangleAlert, X } from 'lucide-react';
import { api } from './api.ts';
import type { Agent, McpServerConfig } from '../shared/types.ts';

interface AuthStatus {
  id: string;
  hasToken: boolean;
  signedIn: boolean;
  expiresAt: number | null;
}

type Auth = NonNullable<McpServerConfig['auth']>;

interface Preset {
  name: string;
  label: string;
  url: string;
  auth: Auth;
  tokenName?: string;
  /** What to paste, and where to get it. */
  keyHint?: string;
}

/** Hosted MCP servers checked to answer at these addresses, with how each signs in. */
const PRESETS: Preset[] = [
  { name: 'notion', label: 'Notion', url: 'https://mcp.notion.com/mcp', auth: 'oauth' },
  { name: 'linear', label: 'Linear', url: 'https://mcp.linear.app/mcp', auth: 'oauth' },
  { name: 'atlassian', label: 'Jira & Confluence', url: 'https://mcp.atlassian.com/v1/mcp', auth: 'oauth' },
  { name: 'github', label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', auth: 'token', keyHint: 'A GitHub personal access token (github.com → Settings → Developer settings → Personal access tokens).' },
  { name: 'sentry', label: 'Sentry', url: 'https://mcp.sentry.dev/mcp', auth: 'oauth' },
  { name: 'stripe', label: 'Stripe', url: 'https://mcp.stripe.com', auth: 'oauth' },
  { name: 'vercel', label: 'Vercel', url: 'https://mcp.vercel.com', auth: 'oauth' },
  { name: 'supabase', label: 'Supabase', url: 'https://mcp.supabase.com/mcp', auth: 'oauth' },
  { name: 'canva', label: 'Canva', url: 'https://mcp.canva.com/mcp', auth: 'oauth' },
  { name: 'figma', label: 'Figma', url: 'https://mcp.figma.com/mcp', auth: 'oauth' },
  { name: 'zapier', label: 'Zapier', url: 'https://mcp.zapier.com/api/mcp/mcp', auth: 'oauth' },
  { name: 'context7', label: 'Context7 docs', url: 'https://mcp.context7.com/mcp', auth: 'none' },
  { name: 'huggingface', label: 'Hugging Face', url: 'https://huggingface.co/mcp', auth: 'none' },
  { name: 'exa', label: 'Exa search', url: 'https://mcp.exa.ai/mcp', auth: 'none' },
];

const AUTH_LABEL: Record<Auth, string> = { none: 'No sign-in', token: 'API key or token', oauth: 'Sign in with account' };

const blank = (): McpServerConfig => ({ name: '', type: 'http', url: '', headers: {}, enabled: true, auth: 'none' });

/** The agent's MCP connectors: add from a list or by URL, sign in with an account or save a key. */
export function McpConnectors({ agent }: { agent: Agent }) {
  const [servers, setServers] = useState<McpServerConfig[]>(agent.mcpServers);
  const [status, setStatus] = useState<AuthStatus[]>([]);
  const [editing, setEditing] = useState<{ index: number | null; server: McpServerConfig }>();
  const [message, setMessage] = useState<{ text: string; bad?: boolean }>();
  const [busy, setBusy] = useState<string>();

  const loadStatus = () =>
    void api<AuthStatus[]>(`/agents/${agent.id}/mcp-auth`)
      .then(setStatus)
      .catch(() => undefined);

  useEffect(() => setServers(agent.mcpServers), [agent.mcpServers]);
  useEffect(loadStatus, [agent.id, agent.mcpServers]);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== location.origin || !(e.data as { agentdeckMcpAuth?: string })?.agentdeckMcpAuth) return;
      loadStatus();
      setMessage(e.data.agentdeckMcpAuth === 'done' ? { text: 'Signed in. The agent uses it from its next message.' } : { text: 'Sign-in did not finish. Try again.', bad: true });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  const save = async (next: McpServerConfig[], note: string) => {
    setBusy('save');
    setMessage(undefined);
    try {
      const updated = await api<Agent>(`/agents/${agent.id}`, 'PATCH', { mcpServers: next });
      setServers(updated.mcpServers);
      setMessage({ text: note });
      return updated;
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : String(e), bad: true });
      return null;
    } finally {
      setBusy(undefined);
    }
  };

  const signIn = async (id: string, name: string) => {
    setMessage(undefined);
    setBusy(`sign-in:${id}`);
    // Open the tab now, while the click still counts, so pop-up blockers let it through.
    const tab = window.open('about:blank', '_blank');
    try {
      const result = await api<{ url?: string; signedIn?: boolean }>(`/agents/${agent.id}/mcp-auth/${encodeURIComponent(id)}/sign-in`, 'POST', { origin: location.origin });
      if (result.url) {
        if (tab) tab.location.href = result.url;
        else window.location.assign(result.url);
        setMessage({ text: `Approve OpenDeck on the ${name} tab. This page updates when you are done.` });
      } else {
        tab?.close();
        setMessage({ text: `${name} is signed in.` });
        loadStatus();
      }
    } catch (e) {
      tab?.close();
      setMessage({ text: e instanceof Error ? e.message : String(e), bad: true });
    } finally {
      setBusy(undefined);
    }
  };

  const signOut = async (id: string) => {
    setStatus(await api<AuthStatus[]>(`/agents/${agent.id}/mcp-auth/${encodeURIComponent(id)}/sign-out`, 'POST'));
  };

  const keyOf = (s: McpServerConfig) => s.id || `name:${s.name}`;
  const stateOf = (s: McpServerConfig) => status.find((x) => x.id === keyOf(s));

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>MCP connectors</h3>
        <button className="primary small" onClick={() => setEditing({ index: null, server: blank() })} disabled={!!editing}>
          <Plus size={12} /> Add connector
        </button>
      </div>
      <p className="muted small">
        Tools from other services. Connectors that sign in with your account open the service's sign-in page; keys and sign-ins stay in OpenDeck and only reach the agent while it works.
      </p>

      {servers.length > 0 && (
        <ul className="connector-list">
          {servers.map((s, i) => {
            const st = stateOf(s);
            const auth = s.auth ?? 'none';
            const ready = auth === 'none' || (auth === 'token' && st?.hasToken) || (auth === 'oauth' && st?.signedIn);
            return (
              <li key={keyOf(s)} className={`connector ${s.enabled ? '' : 'off'}`}>
                <div className="connector-main">
                  <strong>{s.name}</strong>
                  <span className="muted small connector-where">{s.type === 'stdio' ? `${s.command ?? ''} ${(s.args ?? []).join(' ')}` : s.url}</span>
                </div>
                <span className={`pill ${ready ? 'ok' : 'warn'}`}>
                  {ready ? <CheckCircle2 size={12} /> : <TriangleAlert size={12} />}
                  {auth === 'none' ? 'Ready' : auth === 'token' ? (st?.hasToken ? 'Key saved' : 'Needs a key') : st?.signedIn ? 'Signed in' : 'Needs sign-in'}
                </span>
                <div className="connector-actions">
                  {auth === 'oauth' && s.type !== 'stdio' && (
                    st?.signedIn ? (
                      <button className="small ghost" onClick={() => void signOut(keyOf(s))} title="Sign out">
                        <LogOut size={12} /> Sign out
                      </button>
                    ) : (
                      <button className="small primary" disabled={busy === `sign-in:${keyOf(s)}`} onClick={() => void signIn(keyOf(s), s.name)}>
                        <LogIn size={12} /> {busy === `sign-in:${keyOf(s)}` ? 'Opening…' : 'Sign in'}
                      </button>
                    )
                  )}
                  <label className="inline small switch" title={s.enabled ? 'On' : 'Off'}>
                    <input
                      type="checkbox"
                      checked={s.enabled}
                      onChange={(e) => void save(servers.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)), e.target.checked ? `${s.name} is on.` : `${s.name} is off.`)}
                    />{' '}
                    on
                  </label>
                  <button className="icon" aria-label={`Edit ${s.name}`} title="Edit" onClick={() => setEditing({ index: i, server: { ...s } })}>
                    <Pencil size={14} />
                  </button>
                  <button
                    className="icon"
                    aria-label={`Remove ${s.name}`}
                    title="Remove"
                    onClick={() => {
                      if (confirm(`Remove ${s.name} from ${agent.name}? Its saved key or sign-in is deleted too.`))
                        void save(servers.filter((_, j) => j !== i), `Removed ${s.name}.`);
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {!servers.length && !editing && <p className="muted small">No connectors yet.</p>}

      {editing && (
        <ConnectorForm
          initial={editing.server}
          isNew={editing.index === null}
          hasToken={!!(editing.index !== null && stateOf(editing.server)?.hasToken)}
          busy={busy === 'save'}
          onCancel={() => setEditing(undefined)}
          onSave={async (server) => {
            const next = editing.index === null ? [...servers, server] : servers.map((x, j) => (j === editing.index ? server : x));
            const updated = await save(next, `Saved ${server.name}. It applies from the next message.`);
            if (!updated) return;
            setEditing(undefined);
            const saved = updated.mcpServers.find((x) => x.name === server.name);
            if (saved && server.auth === 'oauth' && server.type !== 'stdio') {
              const id = saved.id || `name:${saved.name}`;
              const st = await api<AuthStatus[]>(`/agents/${agent.id}/mcp-auth`).catch(() => []);
              setStatus(st);
              if (!st.find((x) => x.id === id)?.signedIn) setMessage({ text: `Saved ${server.name}. Press Sign in to connect your account.` });
            }
          }}
        />
      )}
      {message && <p className={message.bad ? 'error small' : 'muted small'}>{message.text}</p>}
    </section>
  );
}

function ConnectorForm({
  initial,
  isNew,
  hasToken,
  busy,
  onSave,
  onCancel,
}: {
  initial: McpServerConfig;
  isNew: boolean;
  hasToken: boolean;
  busy: boolean;
  onSave: (server: McpServerConfig) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [server, setServer] = useState<McpServerConfig>(initial);
  const [preset, setPreset] = useState<Preset | null>(null);
  const [token, setToken] = useState('');
  const [advanced, setAdvanced] = useState(!!(Object.keys(initial.headers ?? {}).length || Object.keys(initial.env ?? {}).length));
  const [headers, setHeaders] = useState(JSON.stringify(initial.headers ?? {}));
  const [env, setEnv] = useState(JSON.stringify(initial.env ?? {}));
  const [probe, setProbe] = useState<{ text: string; bad?: boolean }>();
  const [error, setError] = useState<string>();
  const set = (patch: Partial<McpServerConfig>) => setServer((s) => ({ ...s, ...patch }));
  const auth = server.auth ?? 'none';
  const remote = server.type !== 'stdio';

  const pick = (p: Preset | null) => {
    setPreset(p);
    setProbe(undefined);
    if (p) setServer((s) => ({ ...s, name: p.name, type: 'http', url: p.url, auth: p.auth, tokenName: p.tokenName }));
    else setServer(blank());
  };

  const detect = async () => {
    if (!server.url) return;
    setProbe({ text: 'Checking how this server signs in…' });
    try {
      const r = await api<{ auth: Auth; detail: string }>('/mcp/probe', 'POST', { url: server.url, type: server.type === 'sse' ? 'sse' : 'http' });
      set({ auth: r.auth });
      setProbe({ text: `${AUTH_LABEL[r.auth]}. ${r.detail}` });
    } catch (e) {
      setProbe({ text: e instanceof Error ? e.message : String(e), bad: true });
    }
  };

  const submit = () => {
    setError(undefined);
    let parsedHeaders: Record<string, string> = {};
    let parsedEnv: Record<string, string> = {};
    try {
      parsedHeaders = JSON.parse(headers || '{}');
      parsedEnv = JSON.parse(env || '{}');
    } catch {
      setError('Extra headers and environment must be JSON, like {"X-Key": "value"}.');
      return;
    }
    if (!server.name.trim()) return setError('Give the connector a name.');
    if (remote && !server.url) return setError('Enter the server URL.');
    if (!remote && !server.command) return setError('Enter the command to run.');
    if (auth === 'token' && !token.trim() && !hasToken) return setError('Paste the API key or token.');
    void onSave({
      ...server,
      name: server.name.trim(),
      headers: remote ? parsedHeaders : undefined,
      env: remote ? undefined : parsedEnv,
      url: remote ? server.url : undefined,
      command: remote ? undefined : server.command,
      args: remote ? undefined : server.args,
      ...(auth === 'token' && token.trim() ? { token: token.trim() } : {}),
    });
  };

  return (
    <div className="connector-form">
      <div className="connector-form-head">
        <strong>{isNew ? 'Add a connector' : `Edit ${initial.name}`}</strong>
        <button className="icon" aria-label="Cancel" onClick={onCancel}>
          <X size={14} />
        </button>
      </div>
      {isNew && (
        <div className="preset-grid" role="list">
          {PRESETS.map((p) => (
            <button key={p.name} role="listitem" className={`preset ${preset?.name === p.name ? 'on' : ''}`} onClick={() => pick(p)}>
              <span>{p.label}</span>
              <small>{p.auth === 'oauth' ? 'Sign in' : p.auth === 'token' ? 'Token' : 'No sign-in'}</small>
            </button>
          ))}
          <button role="listitem" className={`preset ${!preset ? 'on' : ''}`} onClick={() => pick(null)}>
            <span>Custom</span>
            <small>Any MCP server</small>
          </button>
        </div>
      )}

      <div className="connector-fields">
        <label>
          Name
          <input value={server.name} placeholder="e.g. notion" onChange={(e) => set({ name: e.target.value.replace(/[^a-zA-Z0-9_-]/g, '-') })} />
        </label>
        <label>
          Kind
          <select value={server.type} onChange={(e) => set({ type: e.target.value as McpServerConfig['type'], auth: e.target.value === 'stdio' && auth === 'oauth' ? 'none' : auth })}>
            <option value="http">Remote (URL)</option>
            <option value="sse">Remote, older SSE</option>
            <option value="stdio">Command on the agent's computer</option>
          </select>
        </label>
        {remote ? (
          <label className="wide">
            Server URL
            <span className="row">
              <input value={server.url ?? ''} placeholder="https://…/mcp" onChange={(e) => set({ url: e.target.value })} />
              <button className="small" type="button" onClick={() => void detect()} disabled={!server.url}>
                <Search size={12} /> Detect sign-in
              </button>
            </span>
          </label>
        ) : (
          <>
            <label>
              Command
              <input value={server.command ?? ''} placeholder="npx" onChange={(e) => set({ command: e.target.value })} />
            </label>
            <label>
              Arguments
              <input value={(server.args ?? []).join(' ')} placeholder="-y @some/mcp-server" onChange={(e) => set({ args: e.target.value.split(' ').filter(Boolean) })} />
            </label>
          </>
        )}
        {probe && <p className={`wide small ${probe.bad ? 'error' : 'muted'}`}>{probe.text}</p>}

        <label>
          Sign-in
          <select value={auth} onChange={(e) => set({ auth: e.target.value as Auth })}>
            <option value="none">{AUTH_LABEL.none}</option>
            <option value="token">{AUTH_LABEL.token}</option>
            {remote && <option value="oauth">{AUTH_LABEL.oauth}</option>}
          </select>
        </label>
        {auth === 'token' && (
          <>
            <label>
              {remote ? 'Sent in header' : 'Environment variable'}
              <input value={server.tokenName ?? ''} placeholder={remote ? 'Authorization' : 'API_KEY'} onChange={(e) => set({ tokenName: e.target.value })} />
            </label>
            <label className="wide">
              <span className="row">
                <KeyRound size={13} /> {hasToken ? 'Replace the saved key (leave empty to keep it)' : 'API key or token'}
              </span>
              <input type="password" autoComplete="off" value={token} placeholder={hasToken ? '•••••••• saved' : 'Paste it here'} onChange={(e) => setToken(e.target.value)} />
              <small className="faint">
                {preset?.keyHint ?? (remote ? 'Sent as "Bearer <key>" in the Authorization header unless you name another header.' : 'Given to the command as this environment variable.')}
              </small>
            </label>
          </>
        )}
        {auth === 'oauth' && (
          <p className="wide muted small">After saving, press Sign in. The service's own page opens, you approve OpenDeck, and the agent can use your account. OpenDeck renews the access before runs.</p>
        )}

        <button type="button" className="link small wide left" onClick={() => setAdvanced(!advanced)}>
          {advanced ? 'Hide' : 'Show'} extra {remote ? 'headers' : 'environment'}
        </button>
        {advanced && (
          <label className="wide">
            {remote ? 'Extra headers (JSON)' : 'Environment (JSON)'}
            <input value={remote ? headers : env} placeholder='{"X-Workspace": "acme"}' onChange={(e) => (remote ? setHeaders(e.target.value) : setEnv(e.target.value))} />
          </label>
        )}
      </div>
      {error && <p className="error small">{error}</p>}
      <div className="toolbar">
        <span className="grow" />
        <button className="small" onClick={onCancel}>
          Cancel
        </button>
        <button className="primary small" disabled={busy} onClick={submit}>
          {busy ? 'Saving…' : isNew ? 'Add connector' : 'Save'}
        </button>
      </div>
    </div>
  );
}
