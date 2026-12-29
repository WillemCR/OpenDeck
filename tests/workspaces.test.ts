import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startDeckMcp } from '../src/server/deck-mcp.ts';
import { testApi as createApi } from './helpers/harness.ts';
import { Store } from '../src/server/db.ts';
import { recallFor } from '../src/server/memory.ts';
import { remapMentions } from '../src/server/workspaces.ts';
import { DEFAULT_WORKSPACE, type Agent, type Team, type Workspace, type WorkspaceSummary } from '../src/shared/types.ts';
import { harness, until, type Harness } from './helpers/harness.ts';

let h: Harness;
let server: http.Server | undefined;

afterEach(async () => {
  server?.close();
  server = undefined;
  if (h) {
    await h.platform.workspaces.idle();
    await until(() => !h.platform.store.runs({ status: 'queued,running' }).length && !h.platform.runs.activeRunIds().length, 15_000).catch(() => undefined);
    h.cleanup();
  }
});

const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]?.text ?? '';

const call = (app: ReturnType<typeof createApi>, method: string, path: string, body?: unknown, workspace?: string) =>
  app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-AgentDeck': '1', ...(workspace ? { 'X-Workspace': workspace } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function mcp(agentId: string) {
  const p = h.platform;
  if (!server) {
    server = startDeckMcp({ store: p.store, bus: p.bus, runs: p.runs, scheduler: p.scheduler, computer: p.computer, teams: p.teams, log: p.log }, '127.0.0.1', 0);
    await new Promise((r) => server!.once('listening', r));
  }
  const port = (server.address() as AddressInfo).port;
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${p.store.agentToken(agentId)}` } },
    }),
  );
  return client;
}

/** A main workspace with a lead who knows a researcher, as an owner would set one up. */
function office() {
  h = harness();
  const p = h.platform;
  const boss = p.store.createAgent({ name: 'Boss', role: 'Chief of staff', persona: 'Ask @research for facts. Never email @boss-lookalike.' });
  const research = p.store.createAgent({ name: 'Research', role: 'Finds facts' });
  return { p, boss, research, app: createApi(p) };
}

describe('workspaces', () => {
  it('moves existing data into the default workspace when upgrading an old database', () => {
    const file = `${fs.mkdtempSync('/tmp/agentdeck-ws-')}/old.sqlite`;
    const old = new Store(file);
    // Simulate a database from before workspaces: no workspace columns, no workspace rows.
    old.db.exec('DROP TABLE workspaces');
    const agent = old.createAgent({ name: 'Legacy' });
    old.addMemory({ agentId: null, kind: 'fact', content: 'Shared from the old days', createdBy: 'owner' });
    old.close();
    const upgraded = new Store(file);
    expect(upgraded.workspaces().map((w) => [w.id, w.name])).toEqual([[DEFAULT_WORKSPACE, 'Main']]);
    expect(upgraded.agent(agent.id)?.workspaceId).toBe(DEFAULT_WORKSPACE);
    expect(upgraded.memories({ scope: 'shared', workspaceId: DEFAULT_WORKSPACE }).map((m) => m.content)).toEqual(['Shared from the old days']);
    upgraded.close();
  });

  it('remaps @mentions of cloned agents only', () => {
    const map = new Map([
      ['research', 'research-sales'],
      ['boss', 'boss-sales'],
    ]);
    expect(remapMentions('Ask @research, then @Boss. Not @boss-lookalike or @someone or email@research.example', map)).toBe(
      'Ask @research-sales, then @boss-sales. Not @boss-lookalike or @someone or email@research-sales.example',
    );
  });

  it('keeps agents, teams and shared memory separate per workspace', async () => {
    const { p, boss, research, app } = office();
    const res = await call(app, 'POST', '/api/workspaces', { name: 'Side project', description: 'Weekend stuff' });
    expect(res.status).toBe(201);
    const { workspace } = (await res.json()) as { workspace: Workspace };

    // An agent created while the dashboard is on the new workspace lands there.
    const created = await call(app, 'POST', '/api/agents', { name: 'Scout' }, workspace.id);
    const scout = (await created.json()) as Agent;
    expect(scout.workspaceId).toBe(workspace.id);

    p.store.addMemory({ agentId: null, kind: 'fact', content: 'Main office shared fact about invoices', createdBy: 'owner' });
    await call(app, 'POST', '/api/memories', { agentId: null, kind: 'fact', content: 'Side project shared fact about invoices' }, workspace.id);

    // Each agent only recalls its own workspace's shared memory.
    expect(recallFor(p.store, boss, 'invoices').map((m) => m.content)).toEqual(['Main office shared fact about invoices']);
    expect(recallFor(p.store, scout, 'invoices').map((m) => m.content)).toEqual(['Side project shared fact about invoices']);

    // Lists follow the workspace header.
    const overview = (await (await call(app, 'GET', '/api/overview', undefined, workspace.id)).json()) as { agents: Agent[]; memoryCount: number };
    expect(overview.agents.map((a) => a.name)).toEqual(['Scout']);
    expect(overview.memoryCount).toBe(1);
    const main = (await (await call(app, 'GET', '/api/overview', undefined, DEFAULT_WORKSPACE)).json()) as { agents: Agent[] };
    expect(main.agents.map((a) => a.name)).toEqual(['Boss', 'Research']);
    const memories = (await (await call(app, 'GET', '/api/memories', undefined, workspace.id)).json()) as { content: string }[];
    expect(memories.map((m) => m.content)).toEqual(['Side project shared fact about invoices']);

    // Teams cannot mix workspaces.
    const mixed = await call(app, 'POST', '/api/teams', { name: 'Mixed', leadId: boss.id, memberIds: [scout.id] });
    expect(mixed.status).toBe(400);
    expect(((await mixed.json()) as { error: string }).error).toMatch(/another workspace/);

    // Agents cannot see or reach peers in other workspaces.
    const client = await mcp(scout.id);
    const listed = JSON.parse(textOf(await client.callTool({ name: 'list_agents', arguments: {} }))) as { slug: string }[];
    expect(listed.map((a) => a.slug)).toEqual([scout.slug]);
    const blocked = await client.callTool({ name: 'send_message', arguments: { to: research.slug, message: 'hi' } });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toMatch(/No agent called/);
    // ...and a shared memory from another workspace cannot be edited by id.
    const foreign = p.store.memories({ scope: 'shared', workspaceId: DEFAULT_WORKSPACE })[0];
    const forget = await client.callTool({ name: 'forget', arguments: { id: foreign.id } });
    expect(forget.isError).toBe(true);
    await client.close();

    // Shared memories an agent saves go to its own workspace.
    const scoutClient = await mcp(scout.id);
    await scoutClient.callTool({ name: 'remember', arguments: { content: 'Scout likes short briefs', scope: 'shared' } });
    await scoutClient.close();
    expect(p.store.memories({ scope: 'shared', workspaceId: workspace.id }).map((m) => m.content)).toContain('Scout likes short briefs');
    expect(p.store.memories({ scope: 'shared', workspaceId: DEFAULT_WORKSPACE }).map((m) => m.content)).not.toContain('Scout likes short briefs');
  });

  it('clones agents with memory, schedules, teams, skills and files', async () => {
    const { p, boss, research, app } = office();
    p.store.addMemory({ agentId: boss.id, kind: 'preference', content: 'Send @research the hard questions', pinned: true, createdBy: 'owner' });
    p.store.addMemory({ agentId: null, kind: 'fact', content: 'The owner lives in the Netherlands', createdBy: 'owner' });
    p.store.createSchedule({ agentId: boss.id, name: 'Morning brief', cron: '0 8 * * *', prompt: 'Ask @research for news, then brief the owner.' });
    const team = p.store.createTeam({ name: 'Office', goal: 'Run the office with @research', leadId: boss.id, memberIds: [boss.id, research.id] });
    p.teams.post(team.id, { kind: 'owner' }, 'This message stays in the original room');
    await p.computer.writeFile(boss, '/home/agent/.agents/skills/briefing/SKILL.md', '---\nname: briefing\ndescription: Morning brief\n---\nBe short.');
    await p.computer.writeFile(boss, '/home/agent/workspace/notes/plan.md', '# Plan');

    const res = await call(app, 'POST', '/api/workspaces', {
      name: 'Sales',
      clone: { from: DEFAULT_WORKSPACE, options: { memories: true, sharedMemories: true, skills: true, files: true, schedules: true, teams: true } },
    });
    expect(res.status).toBe(201);
    const { workspace, agents, teams } = (await res.json()) as { workspace: Workspace; agents: Agent[]; teams: Team[] };
    expect(agents.map((a) => a.slug)).toEqual(['boss-sales', 'research-sales']);
    const [boss2, research2] = agents;
    expect(boss2.workspaceId).toBe(workspace.id);
    expect(boss2.id).not.toBe(boss.id);
    // Mentions point at the clones; unrelated handles stay.
    expect(p.store.agent(boss2.id)?.persona).toBe('Ask @research-sales for facts. Never email @boss-lookalike.');

    const own = p.store.memories({ agentId: boss2.id, scope: 'agent' });
    expect(own.map((m) => [m.content, m.pinned])).toEqual([['Send @research-sales the hard questions', true]]);
    expect(p.store.memories({ scope: 'shared', workspaceId: workspace.id }).map((m) => m.content)).toEqual(['The owner lives in the Netherlands']);

    const [schedule] = p.store.schedules(boss2.id);
    expect(schedule).toMatchObject({ name: 'Morning brief', enabled: false, prompt: 'Ask @research-sales for news, then brief the owner.' });
    // The original keeps running.
    expect(p.store.schedules(boss.id)[0].enabled).toBe(true);

    expect(teams).toHaveLength(1);
    expect(teams[0]).toMatchObject({ name: 'Office', workspaceId: workspace.id, leadId: boss2.id, memberIds: [boss2.id, research2.id], goal: 'Run the office with @research-sales' });
    expect(p.store.teamMessages(teams[0].id)).toEqual([]);

    await p.workspaces.idle();
    expect((await p.computer.readFile(boss2, '/home/agent/.agents/skills/briefing/SKILL.md')).toString()).toContain('Be short.');
    expect((await p.computer.readFile(boss2, '/home/agent/workspace/notes/plan.md')).toString()).toBe('# Plan');
    const done = p.store.notifications().find((n) => n.title.includes('"Sales"'));
    expect(done).toMatchObject({ level: 'success', title: 'Workspace "Sales" is ready' });

    // Cloning a clone back does not stack suffixes.
    const again = await call(app, 'POST', '/api/workspaces', { name: 'Ops', clone: { from: workspace.id, agentIds: [research2.id] } });
    const ops = (await again.json()) as { agents: Agent[] };
    expect(ops.agents.map((a) => a.slug)).toEqual(['research-ops']);

    // Summaries count what is in each workspace.
    const summaries = (await (await call(app, 'GET', '/api/workspaces')).json()) as WorkspaceSummary[];
    expect(summaries.map((s) => [s.name, s.agents, s.teams])).toEqual([
      ['Main', 2, 1],
      ['Sales', 2, 1],
      ['Ops', 1, 0],
    ]);
  });

  it('clones selected agents into an existing workspace without their files when asked', async () => {
    const { p, boss, research, app } = office();
    await p.computer.writeFile(research, '/home/agent/workspace/secret.txt', 'x');
    p.store.addMemory({ agentId: research.id, kind: 'fact', content: 'Research private note', createdBy: 'owner' });
    const ws = p.store.createWorkspace({ name: 'Lab' });
    p.accounts.claim(ws.id, p.accounts.users()[0].id);
    const res = await call(app, 'POST', `/api/workspaces/${ws.id}/clone`, {
      from: DEFAULT_WORKSPACE,
      agentIds: [research.id],
      options: { memories: false, sharedMemories: false, skills: false, files: false, schedules: false, teams: true },
    });
    expect(res.status).toBe(201);
    const { agents } = (await res.json()) as { agents: Agent[] };
    expect(agents.map((a) => a.name)).toEqual(['Research']);
    // Boss was not cloned, so the team is not either; no memory came along.
    expect(p.store.teams(ws.id)).toEqual([]);
    expect(p.store.memories({ agentId: agents[0].id, scope: 'agent' })).toEqual([]);
    await p.workspaces.idle();
    await expect(p.computer.readFile(agents[0], '/home/agent/workspace/secret.txt')).rejects.toThrow();

    // Agents from another workspace are refused.
    const wrong = await call(app, 'POST', `/api/workspaces/${ws.id}/clone`, { from: ws.id, agentIds: [boss.id] });
    expect(wrong.status).toBe(400);
  });

  it('deletes a workspace with its agents, teams and memories, but never the last one', async () => {
    const { p, app } = office();
    const res = await call(app, 'POST', '/api/workspaces', { name: 'Temp', clone: { from: DEFAULT_WORKSPACE } });
    const { workspace, agents } = (await res.json()) as { workspace: Workspace; agents: Agent[] };
    await p.workspaces.idle();
    expect(p.store.agents(workspace.id)).toHaveLength(2);

    const removed = await call(app, 'DELETE', `/api/workspaces/${workspace.id}`);
    expect(removed.status).toBe(200);
    expect(p.store.workspace(workspace.id)).toBeNull();
    expect(agents.every((a) => !p.store.agent(a.id))).toBe(true);
    expect(p.store.teams(workspace.id)).toEqual([]);
    expect(p.store.memories({ workspaceId: workspace.id })).toEqual([]);
    expect(h.events.some((e) => e.type === 'workspace_deleted' && e.workspaceId === workspace.id)).toBe(true);
    // The original workspace is untouched.
    expect(p.store.agents(DEFAULT_WORKSPACE)).toHaveLength(2);

    for (const agent of p.store.agents(DEFAULT_WORKSPACE)) await p.workspaces.removeAgent(agent);
    const last = await call(app, 'DELETE', `/api/workspaces/${DEFAULT_WORKSPACE}`);
    expect(last.status).toBe(409);
    expect(((await last.json()) as { error: string }).error).toMatch(/only workspace/);
  });

  it('gives each agent only its own workspace peers in the system prompt', async () => {
    const { p, boss } = office();
    const ws = p.store.createWorkspace({ name: 'Elsewhere' });
    p.accounts.claim(ws.id, p.accounts.users()[0].id);
    const stranger = p.store.createAgent({ name: 'Stranger', workspaceId: ws.id });
    p.runs.enqueue({ agentId: boss.id, threadId: p.store.createThread(boss.id, 't').id, prompt: 'SHOW_PROMPT', display: { role: 'user', author: 'You', content: 'SHOW_PROMPT' }, trigger: 'user' });
    await until(() => p.store.runs({ agentId: boss.id, status: 'succeeded' }).length === 1, 15_000);
    const prompt = p.store.runs({ agentId: boss.id })[0].result ?? '';
    expect(prompt).toContain('@research');
    expect(prompt).not.toContain(`@${stranger.slug}`);
  });
});
