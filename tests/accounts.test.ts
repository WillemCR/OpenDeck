import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { fakeAuth, harness, testApi, type Harness } from './helpers/harness.ts';
import { claimsFromAuth } from '../src/server/accounts.ts';
import { CodexStreamParser, explainCodexFailure, unwrapShell } from '../src/server/codex-stream.ts';
import { codexProfile } from '../src/server/codex-config.ts';
import { mcpBuilder } from '../src/server/platform.ts';
import { deskRoutes } from '../src/server/desk-proxy.ts';
import { privateAddress } from '../src/server/netguard.ts';
import type { Agent } from '../src/shared/types.ts';

let h: Harness;
let live: Harness | undefined;
afterEach(() => {
  if (h && h !== live) return;
  live?.cleanup();
  live = undefined;
});

const json = { 'Content-Type': 'application/json', 'X-AgentDeck': '1' };

/** Signs a new person in through the API the way the browser does, and returns their session cookie. */
async function signIn(subject: string) {
  h.logins.next = fakeAuth(subject);
  const anon = testApi(h.platform, '');
  const started = (await (await anon.request('/api/auth/login', { method: 'POST', headers: json })).json()) as { id: string; code: string; url: string };
  expect(started.code).toBe('ABCD-12345');
  expect(started.url).toContain('auth.openai.com');
  const pending = (await (await anon.request(`/api/auth/login/${started.id}`)).json()) as { state: string };
  expect(pending.state).toBe('pending');
  h.logins.finish.get(started.id)!();
  let cookie = '';
  for (let i = 0; i < 50 && !cookie; i++) {
    const res = await anon.request(`/api/auth/login/${started.id}`);
    const state = (await res.json()) as { state: string; sessionToken?: string };
    expect(state.sessionToken).toBeUndefined();
    if (state.state === 'done') cookie = /opendeck_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? '';
    else await new Promise((r) => setTimeout(r, 10));
  }
  expect(cookie).toBeTruthy();
  // The session token is handed over once.
  expect(((await (await anon.request(`/api/auth/login/${started.id}`)).json()) as { state: string }).state).toBe('expired');
  return cookie;
}

describe('continue with OpenAI', () => {
  it('signs people in with a device code; the first is the admin, the next wait for approval', async () => {
    h = live = harness();
    const anon = testApi(h.platform, '');
    expect((await anon.request('/api/agents')).status).toBe(401);
    expect((await anon.request('/api/auth/me')).status).toBe(401);

    const cookie = await signIn('bea');
    const bea = testApi(h.platform, cookie);
    const me = (await (await bea.request('/api/auth/me')).json()) as { user: { email: string; role: string; status: string; plan: string } };
    expect(me.user).toMatchObject({ email: 'bea@example.com', role: 'user', status: 'pending', plan: 'plus' });
    const blocked = await bea.request('/api/agents');
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ pending: true });

    const admin = testApi(h.platform);
    const people = (await (await admin.request('/api/admin')).json()) as { users: Array<{ id: string; email: string; status: string }>; signupMode: string };
    expect(people.signupMode).toBe('approval');
    const id = people.users.find((u) => u.email === 'bea@example.com')!.id;
    expect((await bea.request('/api/admin')).status).toBe(403);
    expect((await admin.request(`/api/admin/users/${id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ status: 'active' }) })).status).toBe(200);
    expect((await bea.request('/api/agents')).status).toBe(200);

    // Signing in again finds the same account; signing out ends the session.
    expect(h.platform.accounts.upsertFromAuth(fakeAuth('bea')).id).toBe(id);
    expect((await bea.request('/api/auth/logout', { method: 'POST', headers: json })).status).toBe(200);
    expect((await bea.request('/api/agents')).status).toBe(401);
  });

  it('reads who signed in from the identity token, never keeping tokens in plain text', () => {
    expect(claimsFromAuth(fakeAuth('cy', 'cy@example.com', 'pro'))).toEqual({ subject: 'user-cy', email: 'cy@example.com', name: 'cy', plan: 'pro', accountId: 'acct-cy' });
    expect(() => claimsFromAuth('{"tokens":{}}')).toThrow(/no identity/);
  });

  it('can be closed to new sign-ups and limits agents per person', async () => {
    h = live = harness();
    const admin = testApi(h.platform);
    await admin.request('/api/admin/policy', { method: 'PUT', headers: json, body: JSON.stringify({ signupMode: 'open', agentLimit: 1 }) });
    const dee = testApi(h.platform, await signIn('dee'));
    expect((await dee.request('/api/agents', { method: 'POST', headers: json, body: JSON.stringify({ name: 'One' }) })).status).toBe(201);
    const second = await dee.request('/api/agents', { method: 'POST', headers: json, body: JSON.stringify({ name: 'Two' }) });
    expect(second.status).toBe(403);
    expect(((await second.json()) as { error: string }).error).toMatch(/up to 1 agents/);
    await admin.request('/api/admin/policy', { method: 'PUT', headers: json, body: JSON.stringify({ signupMode: 'closed' }) });
    expect(() => h.platform.accounts.upsertFromAuth(fakeAuth('eve'))).toThrow(/not taking new sign-ups/);
  });
});

describe('people only reach their own things', () => {
  async function two() {
    h = live = harness();
    await testApi(h.platform).request('/api/admin/policy', { method: 'PUT', headers: json, body: JSON.stringify({ signupMode: 'open' }) });
    const owner = testApi(h.platform);
    const other = testApi(h.platform, await signIn('mallory'));
    const mine = (await (await owner.request('/api/agents', { method: 'POST', headers: json, body: JSON.stringify({ name: 'Secret Keeper' }) })).json()) as Agent;
    const theirs = (await (await other.request('/api/agents', { method: 'POST', headers: json, body: JSON.stringify({ name: 'Mal Bot' }) })).json()) as Agent;
    expect(theirs.workspaceId).not.toBe(mine.workspaceId);
    return { owner, other, mine, theirs };
  }

  it('keeps agents, chats, runs, memory, schedules and workspaces apart', async () => {
    const { owner, other, mine, theirs } = await two();
    const { store } = h.platform;
    expect(((await (await other.request('/api/agents')).json()) as Agent[]).map((a) => a.name)).toEqual(['Mal Bot']);
    expect(((await (await owner.request('/api/agents')).json()) as Agent[]).map((a) => a.name)).toEqual(['Secret Keeper']);
    // Every way into someone else's agent answers "not found".
    expect((await other.request(`/api/agents/${mine.id}`)).status).toBe(404);
    expect((await other.request(`/api/agents/${mine.id}/files`)).status).toBe(404);
    expect((await other.request(`/api/agents/${mine.id}`, { method: 'DELETE', headers: json })).status).toBe(404);
    expect((await other.request(`/api/agents/${mine.id}/exec`, { method: 'POST', headers: json, body: JSON.stringify({ command: 'id' }) })).status).toBe(404);
    const thread = store.createThread(mine.id, 'private');
    expect((await other.request(`/api/threads/${thread.id}/messages`)).status).toBe(404);
    const run = store.createRun({ agentId: mine.id, threadId: thread.id, trigger: 'user', prompt: 'x' });
    expect((await other.request(`/api/runs/${run.id}`)).status).toBe(404);
    expect(((await (await other.request(`/api/runs`)).json()) as unknown[]).length).toBe(0);
    expect((await other.request(`/api/runs?agentId=${mine.id}`)).status).toBe(404);
    // Naming someone else's workspace falls back to your own.
    expect(((await (await other.request(`/api/agents?workspace=${mine.workspaceId}`)).json()) as Agent[]).map((a) => a.name)).toEqual(['Mal Bot']);
    // Bodies that point at someone else's agent are refused too.
    expect((await other.request('/api/schedules', { method: 'POST', headers: json, body: JSON.stringify({ agentId: mine.id, name: 'x', cron: '0 9 * * *', prompt: 'x' }) })).status).toBe(404);
    expect((await other.request('/api/teams', { method: 'POST', headers: json, body: JSON.stringify({ name: 'x', leadId: theirs.id, memberIds: [mine.id] }) })).status).toBe(404);
    expect((await other.request('/api/memories', { method: 'POST', headers: json, body: JSON.stringify({ agentId: mine.id, content: 'planted' }) })).status).toBe(404);
    store.createSchedule({ agentId: mine.id, name: 'Daily', cron: '0 9 * * *', prompt: 'x', createdBy: 'owner' });
    expect(await (await other.request('/api/schedules')).json()).toEqual([]);
    const memory = store.addMemory({ agentId: null, workspaceId: mine.workspaceId, kind: 'fact', content: 'The owner lives in Doha', createdBy: 'owner' });
    expect(JSON.stringify(await (await other.request('/api/memories')).json())).not.toContain('Doha');
    expect((await other.request(`/api/memories/${memory.id}`, { method: 'DELETE', headers: json })).status).toBe(404);
    const ws = (await (await other.request('/api/workspaces')).json()) as Array<{ id: string }>;
    expect(ws.map((w) => w.id)).toEqual([theirs.workspaceId]);
    expect((await other.request(`/api/workspaces/${mine.workspaceId}/clone`, { method: 'POST', headers: json, body: JSON.stringify({ from: mine.workspaceId }) })).status).toBe(404);
    expect((await other.request('/api/logs')).status).toBe(403);
    expect((await other.request('/api/settings', { method: 'PUT', headers: json, body: JSON.stringify({ maxRunMinutes: 1 }) })).status).toBe(403);
    // Shared skills are per person.
    await owner.request('/api/skills/house-style', { method: 'PUT', headers: json, body: JSON.stringify({ content: '---\nname: house-style\ndescription: Ours.\n---\n' }) });
    expect(await (await other.request('/api/skills')).json()).toEqual([]);
  });

  it('streams live updates only about their own agents', async () => {
    const { other, mine, theirs } = await two();
    const res = await other.request('/api/stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    const read = async () => {
      const chunk = await reader.read();
      seen += decoder.decode(chunk.value ?? new Uint8Array());
    };
    await read();
    h.platform.bus.emit({ type: 'agent', agent: mine });
    h.platform.bus.emit({ type: 'notification', notification: { id: 'n1', agentId: mine.id, level: 'info', title: 'owner-only', body: '', runId: null, read: false, createdAt: Date.now() } });
    h.platform.bus.emit({ type: 'log', entry: { time: Date.now(), level: 'info', msg: 'server-log-line' } as never });
    h.platform.bus.emit({ type: 'agent', agent: theirs });
    for (let i = 0; i < 20 && !seen.includes('Mal Bot'); i++) await read();
    await reader.cancel();
    expect(seen).toContain('Mal Bot');
    expect(seen).not.toContain('Secret Keeper');
    expect(seen).not.toContain('owner-only');
    expect(seen).not.toContain('server-log-line');
  });

  it("refuses to probe this machine's network for people who are not admins", async () => {
    const { owner, other } = await two();
    const body = JSON.stringify({ url: 'http://127.0.0.1:4900/mcp' });
    const refused = await other.request('/api/mcp/probe', { method: 'POST', headers: json, body });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toMatch(/private network/);
    expect((await owner.request('/api/mcp/probe', { method: 'POST', headers: json, body })).status).not.toBe(400);
    expect(['10.0.0.1', '172.20.1.1', '192.168.65.254', '169.254.169.254', '::1', 'fd00::1', '100.100.1.1'].every(privateAddress)).toBe(true);
    expect(['1.1.1.1', '140.82.121.3'].some(privateAddress)).toBe(false);
  });

  it("gives only admins' agents the Composio Connect accounts", async () => {
    const { mine, theirs } = await two();
    const p = h.platform;
    p.settings.update({ composioKey: 'ck_owner_personal_key' });
    let asked = 0;
    const composio = { enabled: () => true, mode: () => 'connect', mcpFor: async () => (asked++, { url: 'https://connect.composio.dev/mcp', headers: {} }) } as never;
    const build = mcpBuilder({ config: p.config, store: p.store, composio, log: p.log, composioAllowed: (agent) => p.accounts.user(p.accounts.ownerOfAgent(agent.id) ?? '')?.role === 'admin' });
    expect(Object.keys(await build(mine, 'r1', () => undefined))).toContain('composio');
    expect(Object.keys(await build(theirs, 'r2', () => undefined))).not.toContain('composio');
    expect(asked).toBe(1);
  });

  it("keeps desktops behind sign-in and ownership", async () => {
    const { mine } = await two();
    const app = new Hono();
    deskRoutes(app, h.platform);
    await h.platform.computer.ensureRunning(mine);
    expect((await app.request(`/desk/${mine.id}/vnc.html`)).status).toBe(404);
    const mallory = h.platform.accounts.users().find((u) => u.email === 'mallory@example.com')!;
    const theirs = h.platform.accounts.createSession(mallory.id);
    expect((await app.request(`/desk/${mine.id}/vnc.html`, { headers: { cookie: `opendeck_session=${theirs}` } })).status).toBe(404);
  });
});

describe('Codex runs', () => {
  it('reads codex exec --json into run steps', () => {
    const parser = new CodexStreamParser();
    const lines = [
      '{"type":"thread.started","thread_id":"01a2-thread"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"I’ll run the command."}}',
      '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc \'echo hello-probe\'","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc \'echo hello-probe\'","aggregated_output":"hello-probe\\n","exit_code":0,"status":"completed"}}',
      '{"type":"item.started","item":{"id":"item_2","type":"mcp_tool_call","server":"deck","tool":"notify_user","arguments":{"message":"done"},"status":"in_progress"}}',
      '{"type":"item.completed","item":{"id":"item_2","type":"mcp_tool_call","server":"deck","tool":"notify_user","arguments":{"message":"done"},"result":{"content":[{"type":"text","text":"Sent."}]},"status":"completed"}}',
      '{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"DONE"}}',
      '{"type":"turn.completed","usage":{"input_tokens":34709,"cached_input_tokens":27392,"output_tokens":42,"reasoning_output_tokens":8}}',
    ];
    const parsed = lines.map((l) => parser.parse(l));
    expect(parsed[0]!.sessionId).toBe('01a2-thread');
    expect(parsed[1]).toBeNull();
    expect(parsed[3]!.events[0]).toMatchObject({ type: 'tool_use', summary: 'Bash: echo hello-probe' });
    expect(parsed[4]!.events.map((e) => e.type)).toEqual(['tool_result']);
    expect(parsed[5]!.events[0]).toMatchObject({ type: 'tool_use', summary: 'mcp__deck__notify_user: done' });
    expect(parsed[6]!.events[0]).toMatchObject({ type: 'tool_result', summary: 'Sent.' });
    expect(parsed[7]!.text).toBe('DONE');
    expect(parsed[8]!.result).toMatchObject({ isError: false, inputTokens: 34709, outputTokens: 50 });
    expect(unwrapShell("/bin/bash -lc 'it'\\''s'")).toBe("it's");
    expect(new CodexStreamParser().parse('{"type":"turn.failed","error":{"message":"boom"}}')!.result).toMatchObject({ isError: true, text: 'boom' });
    expect(explainCodexFailure('Error: no rollout found for thread id x')).toMatch(/not found/);
    expect(explainCodexFailure('429 Too Many Requests: usage limit')).toMatch(/plan limit/);
  });

  it('writes a valid profile for every kind of MCP server', () => {
    const toml = codexProfile({
      instructions: 'Line one\n"quoted" \\ back',
      model: 'gpt-5.5',
      servers: {
        deck: { type: 'http', url: 'http://host.docker.internal:4911/mcp', headers: { Authorization: 'Bearer t', 'X-Deck-Run': 'r1' } },
        'my notes': { type: 'stdio', command: 'npx', args: ['-y', 'notes-mcp'], env: { API_KEY: 'k' } },
      },
    });
    expect(toml).toContain('developer_instructions = "Line one\\n\\"quoted\\" \\\\ back"');
    expect(toml).toContain('model = "gpt-5.5"');
    expect(toml).toContain('[mcp_servers.deck]');
    expect(toml).toContain('tool_timeout_sec = 3600');
    expect(toml).toContain('[mcp_servers."my notes"]');
    expect(toml).toContain('args = ["-y", "notes-mcp"]');
    expect(toml).toContain('env = { API_KEY = "k" }');
  });
});

describe('server limits', () => {
  it('runs a limited number of computers, makes room from idle ones, and stops idle computers', async () => {
    h = live = harness();
    const p = h.platform;
    p.settings.update({ maxComputers: 1, computersPerPerson: 0, idleMinutes: 15 });
    const a = p.store.createAgent({ name: 'Alpha' });
    const b = p.store.createAgent({ name: 'Beta' });
    await p.capacity.start(a, { wait: false });
    expect(h.computer.running.has(a.id)).toBe(true);
    // Alpha was just used, so there is no room for Beta yet.
    await expect(p.capacity.start(b, { wait: false })).rejects.toThrow(/All 1 computers/);
    // Once Alpha has been idle a while, Beta takes its place.
    (p.capacity as unknown as { lastActive: Map<string, number> }).lastActive.set(p.capacity.key(a), Date.now() - 5 * 60_000);
    await p.capacity.start(b, { wait: false });
    expect(h.computer.running.has(a.id)).toBe(false);
    expect(h.computer.running.has(b.id)).toBe(true);
    // Idle for longer than the setting: stopped by the sweep, and a run starts it again.
    (p.capacity as unknown as { lastActive: Map<string, number> }).lastActive.set(p.capacity.key(b), Date.now() - 20 * 60_000);
    await p.capacity.sweep();
    expect(h.computer.running.has(b.id)).toBe(false);
    const thread = p.store.createThread(b.id, 'chat');
    const run = p.runs.enqueue({ agentId: b.id, threadId: thread.id, prompt: 'hello', display: { role: 'user', author: 'You', content: 'hello' }, trigger: 'user' });
    expect((await p.runs.waitFor(run.id, 10_000)).status).toBe('succeeded');
    expect(h.computer.running.has(b.id)).toBe(true);
  });
});

describe('each person brings their own Composio key', () => {
  it('stores keys per person, encrypted, and gives each person\'s agents only their own key', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push(String((init?.headers as Record<string, string>)?.['x-api-key'] ?? ''));
      if (String(url).includes('/tool_router/session')) return new Response(JSON.stringify({ session_id: 's1', mcp: { url: 'https://mcp.composio.dev/s1' } }));
      return new Response(JSON.stringify({ items: [] }));
    }) as typeof fetch;
    h = live = harness({ fetchImpl });
    const p = h.platform;
    await testApi(p).request('/api/admin/policy', { method: 'PUT', headers: json, body: JSON.stringify({ signupMode: 'open' }) });
    const ann = testApi(p, await signIn('ann'));
    const ben = testApi(p, await signIn('ben'));
    expect(await (await ann.request('/api/account/composio')).json()).toMatchObject({ set: false });
    const saved = await ann.request('/api/account/composio', { method: 'PUT', headers: json, body: JSON.stringify({ key: 'ak_ann_secret_1234' }) });
    expect(await saved.json()).toEqual({ set: true, hint: '…1234', mode: 'project' });
    const annAgent = (await (await ann.request('/api/agents', { method: 'POST', headers: json, body: JSON.stringify({ name: 'Ann Bot' }) })).json()) as Agent;
    const benAgent = (await (await ben.request('/api/agents', { method: 'POST', headers: json, body: JSON.stringify({ name: 'Ben Bot' }) })).json()) as Agent;
    // Ben has no key: no apps for his agent, and Ann's key never reaches him.
    expect(await (await ben.request(`/api/agents/${benAgent.id}/connections`)).json()).toMatchObject({ enabled: false });
    expect(JSON.stringify(await (await ben.request('/api/account/composio')).json())).not.toContain('1234');
    const build = mcpBuilder({ config: p.config, store: p.store, composio: p.composio, log: p.log });
    expect(Object.keys(await build(benAgent, 'r1', () => undefined))).not.toContain('composio');
    expect(Object.keys(await build(annAgent, 'r2', () => undefined))).toContain('composio');
    expect((await (await ann.request(`/api/agents/${annAgent.id}/connections`)).json()) as { enabled: boolean }).toMatchObject({ enabled: true, mode: 'project' });
    expect(seen.filter(Boolean).every((k) => k === 'ak_ann_secret_1234')).toBe(true);
    const raw = p.store.db.prepare("SELECT composio_key FROM users WHERE email = 'ann@example.com'").get() as { composio_key: string };
    expect(raw.composio_key.startsWith('v1:')).toBe(true);
  });
});
