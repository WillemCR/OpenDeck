import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startDeckMcp } from '../src/server/deck-mcp.ts';
import { testApi as createApi } from './helpers/harness.ts';
import fs from 'node:fs';
import { parseNativeMemory, recallFor } from '../src/server/memory.ts';
import { systemPrompt } from '../src/server/prompt.ts';
import { mentions, ownerTargets } from '../src/server/teams.ts';
import { harness, until, type Harness } from './helpers/harness.ts';

let h: Harness;
let server: http.Server | undefined;

afterEach(async () => {
  server?.close();
  server = undefined;
  if (h) {
    await until(() => !h.platform.store.runs({ status: 'queued,running' }).length && !h.platform.runs.activeRunIds().length, 15_000).catch(() => undefined);
    h.cleanup();
  }
});

const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]?.text ?? '';

async function mcp(agentId: string, runId?: string) {
  const p = h.platform;
  if (!server) {
    server = startDeckMcp({ store: p.store, bus: p.bus, runs: p.runs, scheduler: p.scheduler, computer: p.computer, teams: p.teams, log: p.log }, '127.0.0.1', 0);
    await new Promise((r) => server!.once('listening', r));
  }
  const port = (server.address() as AddressInfo).port;
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${p.store.agentToken(agentId)}`, ...(runId ? { 'X-Deck-Run': runId } : {}) } },
    }),
  );
  return client;
}

function crew() {
  h = harness();
  const p = h.platform;
  const boss = p.store.createAgent({ name: 'Boss', role: 'Chief of staff' });
  const sales = p.store.createAgent({ name: 'Sales', role: 'Finds leads' });
  const writer = p.store.createAgent({ name: 'Writer', role: 'Writes copy' });
  return { p, boss, sales, writer };
}

const call = (app: ReturnType<typeof createApi>, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { 'Content-Type': 'application/json', 'X-AgentDeck': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('memory', () => {
  it('stores, dedupes, searches and scopes memories', () => {
    const { p, boss, sales } = crew();
    const a = p.store.addMemory({ agentId: boss.id, kind: 'preference', content: 'The owner wants invoices in Euro', createdBy: 'owner' });
    const again = p.store.addMemory({ agentId: boss.id, kind: 'preference', content: '  the owner wants invoices in euro ', createdBy: 'boss' });
    expect(again.id).toBe(a.id);
    p.store.addMemory({ agentId: null, kind: 'fact', content: 'The owner lives in Doha', createdBy: 'owner' });
    p.store.addMemory({ agentId: sales.id, kind: 'fact', content: 'Sales private note about invoices', createdBy: 'sales' });

    const bossSees = p.store.memories({ agentId: boss.id, scope: 'visible' }).map((m) => m.content);
    expect(bossSees).toEqual(expect.arrayContaining(['The owner wants invoices in Euro', 'The owner lives in Doha']));
    expect(bossSees).not.toContain('Sales private note about invoices');

    expect(p.store.memories({ agentId: boss.id, scope: 'visible', q: 'invoice' }).map((m) => m.id)).toEqual([a.id]);
    // Hostile search text cannot break the query.
    expect(p.store.memories({ q: 'NEAR( "unbalanced * OR' })).toEqual([]);

    p.store.updateMemory(a.id, { content: 'The owner wants invoices in Qatari riyal' });
    expect(p.store.memories({ q: 'riyal' }).map((m) => m.id)).toEqual([a.id]);
    expect(p.store.memories({ q: 'euro' })).toEqual([]);
    p.store.deleteMemory(a.id);
    expect(p.store.memories({ q: 'riyal' })).toEqual([]);
  });

  it('recalls pinned and relevant memories into the system prompt', () => {
    const { p, boss } = crew();
    p.store.addMemory({ agentId: boss.id, kind: 'correction', content: 'Never email clients before 9am', pinned: true, createdBy: 'owner' });
    p.store.addMemory({ agentId: null, kind: 'person', content: 'Maya is the accountant, reach her on WhatsApp', createdBy: 'owner' });
    const recalled = recallFor(p.store, boss, 'send the accountant the report');
    expect(recalled[0].content).toMatch(/9am/);
    expect(recalled.map((m) => m.content)).toContain('Maya is the accountant, reach her on WhatsApp');
    const prompt = systemPrompt(boss, p.store.agents(), new Date(), { memories: recalled });
    expect(prompt).toContain('Never email clients before 9am');
    expect(prompt).toMatch(/\(person, shared\) Maya/);
  });

  it('carries recent private chats into a team room, and the other way round', async () => {
    const { p, boss, sales: research } = crew();
    const priv = p.store.createThread(boss.id, 'Repo fix');
    const say = (threadId: string, role: 'user' | 'assistant', content: string) =>
      p.store.addMessage({ threadId, role, author: role === 'user' ? 'You' : boss.name, content, runId: null, attachments: [] });
    say(priv.id, 'user', 'copy the site files to a new branch');
    say(priv.id, 'assistant', 'Pushed the fix to branch site-fix-42.');
    say(priv.id, 'assistant', 'NO_REPLY');
    const other = p.store.createThread(research.id, 'Research only');
    p.store.addMessage({ threadId: other.id, role: 'assistant', author: research.name, content: 'Secret research notes', runId: null, attachments: [] });
    const team = p.store.createThread(boss.id, 'Team: Growth', 'team', 'team-1');

    const run = p.runs.enqueue({ agentId: boss.id, threadId: team.id, prompt: 'SHOW_PROMPT', display: { role: 'user', author: 'You', content: 'SHOW_PROMPT' }, trigger: 'user' });
    const done = await p.runs.waitFor(run.id, 15_000);
    const prompt = done.result ?? '';
    expect(prompt).toMatch(/private chat "Repo fix"\] owner: copy the site files/);
    expect(prompt).toMatch(/private chat "Repo fix"\] you: Pushed the fix to branch site-fix-42/);
    expect(prompt).not.toContain('NO_REPLY');
    expect(prompt).not.toContain('Secret research notes');
    // The current chat is not repeated as "other chats".
    expect(prompt).not.toMatch(/team room Growth\] owner: SHOW_PROMPT/);

    const back = p.runs.enqueue({ agentId: boss.id, threadId: priv.id, prompt: 'SHOW_PROMPT again', display: { role: 'user', author: 'You', content: 'SHOW_PROMPT again' }, trigger: 'user' });
    const reply = (await p.runs.waitFor(back.id, 15_000)).result ?? '';
    expect(reply).toMatch(/team room Growth\] owner: SHOW_PROMPT/);
  });

  it('shows recalled memories in the run trace', async () => {
    const { p, boss } = crew();
    p.store.addMemory({ agentId: boss.id, kind: 'preference', content: 'Reply in short bullet points', createdBy: 'owner' });
    const thread = p.store.createThread(boss.id, 'chat');
    const run = p.runs.enqueue({ agentId: boss.id, threadId: thread.id, prompt: 'hello', display: { role: 'user', author: 'You', content: 'hello' }, trigger: 'user' });
    await p.runs.waitFor(run.id, 10_000);
    expect(p.store.events(run.id).some((e) => e.summary === 'Recalled 1 memory')).toBe(true);
    expect(p.store.memories({ agentId: boss.id, scope: 'agent' })[0].uses).toBe(1);
  });

  it("keeps memory in OpenDeck: the agent's instructions carry what it remembers", async () => {
    const { p, boss } = crew();
    p.store.addMemory({ agentId: boss.id, workspaceId: boss.workspaceId, kind: 'preference', content: 'The owner prefers short replies.', createdBy: 'owner' });
    const thread = p.store.createThread(boss.id, 'chat');
    const run = p.runs.enqueue({ agentId: boss.id, threadId: thread.id, prompt: 'SHOW_PROMPT short replies', display: { role: 'user', author: 'You', content: 'x' }, trigger: 'user' });
    const done = await p.runs.waitFor(run.id, 10_000);
    expect(done.result).toContain('The owner prefers short replies.');
    expect(done.result).toContain('do not write memory notes to files');
    expect(parseNativeMemory('just text').body).toBe('just text');
  });

  it('gives agents remember, recall, update_memory and forget', async () => {
    const { p, boss, sales } = crew();
    const client = await mcp(boss.id);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['remember', 'recall', 'update_memory', 'forget']));

    expect(textOf(await client.callTool({ name: 'remember', arguments: { content: 'Owner prefers Notion over Google Docs', kind: 'preference' } }))).toMatch(/Remembered/);
    await client.callTool({ name: 'remember', arguments: { content: 'The owner is called Rami', scope: 'shared' } });
    const refused = await client.callTool({ name: 'remember', arguments: { content: 'api key is sk-abcdefghijklmnopqrstuvwxyz123' } });
    expect(refused.isError).toBe(true);

    expect(textOf(await client.callTool({ name: 'recall', arguments: { query: 'notion docs' } }))).toMatch(/Notion/);
    const mine = p.store.memories({ agentId: boss.id, scope: 'agent' })[0];
    expect(mine.createdBy).toBe('boss');
    await client.callTool({ name: 'update_memory', arguments: { id: mine.id.slice(0, 8), content: 'Owner prefers Notion for all docs' } });
    expect(p.store.memory(mine.id)!.content).toBe('Owner prefers Notion for all docs');

    // Another agent's private memory is off limits; shared ones are not.
    const secret = p.store.addMemory({ agentId: sales.id, kind: 'fact', content: 'Sales only', createdBy: 'sales' });
    expect((await client.callTool({ name: 'forget', arguments: { id: secret.id } })).isError).toBe(true);
    const shared = p.store.memories({ scope: 'shared' })[0];
    expect(textOf(await client.callTool({ name: 'forget', arguments: { id: shared.id } }))).toMatch(/Forgot/);
    expect(p.store.memory(shared.id)).toBeNull();
    await client.close();
  });

  it('serves memories over the API', async () => {
    const { p, boss } = crew();
    const app = createApi(p);
    const created = await (await call(app, 'POST', '/api/memories', { agentId: boss.id, kind: 'style', content: 'Signs emails with "Cheers, R"' })).json();
    expect(created.kind).toBe('style');
    await call(app, 'POST', '/api/memories', { agentId: null, content: 'Office is closed on Fridays' });
    const list = await (await app.request(`/api/memories?agentId=${boss.id}`)).json();
    expect(list).toHaveLength(2);
    const patched = await (await call(app, 'PATCH', `/api/memories/${created.id}`, { pinned: true, agentId: null })).json();
    expect(patched).toMatchObject({ pinned: true, agentId: null });
    expect((await call(app, 'DELETE', `/api/memories/${created.id}`)).status).toBe(200);
    expect((await call(app, 'DELETE', `/api/memories/${created.id}`)).status).toBe(404);
  });
});

describe('teams', () => {
  it('finds @mentions of members only', () => {
    const { p, boss, sales, writer } = crew();
    const team = p.store.createTeam({ name: 'Growth', leadId: boss.id, memberIds: [boss.id, sales.id] });
    expect(mentions('hey @sales and @writer', team, p.store.agents()).map((a) => a.slug)).toEqual(['sales']);
    expect(mentions('@team standup', team, p.store.agents()).map((a) => a.id).sort()).toEqual([boss.id, sales.id].sort());
    expect(writer).toBeTruthy();
  });

  it('reaches members the owner addresses at the start of a line or sentence, and the lead wherever named', () => {
    const { p, boss, sales, writer } = crew();
    const team = p.store.createTeam({ name: 'Growth', goal: '', leadId: boss.id, memberIds: [sales.id, writer.id] });
    const to = (text: string) => ownerTargets(text, team, p.store.agents()).map((a) => a.slug);
    expect(to('@sales, log in to firebase.\n@boss do you approve?')).toEqual(['boss', 'sales']);
    expect(to('@sales meet @boss. @boss please share the plan')).toEqual(['boss', 'sales']);
    expect(to('Thanks. @writer send the draft')).toEqual(['writer']);
    expect(to('Ask @sales for the numbers')).toEqual([]);
    expect(to('Plan the week')).toEqual([]);
  });

  it("sends what the owner writes in an agent's team chat to the team room, addressed to that agent", async () => {
    const { p, boss, sales } = crew();
    const team = p.store.createTeam({ name: 'Growth', goal: '', leadId: boss.id, memberIds: [sales.id] });
    const thread = p.store.createThread(sales.id, 'Team: Growth', 'team', team.id);
    const app = createApi(p);
    const form = new FormData();
    form.append('text', 'are you up?');
    const res = await app.request(`/api/threads/${thread.id}/messages`, { method: 'POST', headers: { 'X-AgentDeck': '1' }, body: form });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ teamId: team.id, woke: ['sales'] });
    expect(p.store.teamMessages(team.id).map((m) => m.content)).toEqual(['@sales are you up?']);
    await until(() => p.store.teamMessages(team.id).some((m) => m.authorId === sales.id));

    // Addressing someone else from the same chat reaches them too.
    const again = new FormData();
    again.append('text', '@boss do you approve?');
    const res2 = await app.request(`/api/threads/${thread.id}/messages`, { method: 'POST', headers: { 'X-AgentDeck': '1' }, body: again });
    expect(((await res2.json()) as { woke: string[] }).woke).toEqual(['boss', 'sales']);
  });

  it('routes owner messages to the lead, or to whoever is mentioned, and posts replies in the room', async () => {
    const { p, boss, sales } = crew();
    const team = p.store.createTeam({ name: 'Growth', goal: 'More customers', leadId: boss.id, memberIds: [sales.id] });
    expect(team.memberIds).toEqual([boss.id, sales.id]);

    const first = p.teams.post(team.id, { kind: 'owner' }, 'Plan the week');
    expect(first.woke).toEqual(['boss']);
    await until(() => p.store.teamMessages(team.id).find((m) => m.authorId === boss.id));
    const reply = p.store.teamMessages(team.id).find((m) => m.authorId === boss.id)!;
    expect(reply.content).toMatch(/^echo: \[Team room "Growth"\] The owner wrote:/);
    const bossThread = p.store.findThread(boss.id, 'team', team.id)!;
    expect(bossThread.title).toBe('Team: Growth');

    expect(p.teams.post(team.id, { kind: 'owner' }, '@sales how many leads?').woke).toEqual(['sales']);
    // Naming a member mid-sentence is an instruction for the lead.
    expect(p.teams.post(team.id, { kind: 'owner' }, 'Ask @sales for the numbers').woke).toEqual(['boss']);
    await until(() => p.store.teamMessages(team.id).find((m) => m.authorId === sales.id));
    await until(() => p.store.teamMessages(team.id).filter((m) => m.authorId === boss.id).length >= 2);

    // NO_REPLY stays out of the room.
    const before = p.store.teamMessages(team.id).length;
    const run = p.runs.enqueue({ agentId: boss.id, threadId: bossThread.id, prompt: 'NOREPLY_PLEASE', display: { role: 'user', author: 'You', content: 'x' }, trigger: 'team' });
    await p.runs.waitFor(run.id, 10_000);
    await new Promise((r) => setTimeout(r, 50));
    expect(p.store.teamMessages(team.id).length).toBe(before);
  });

  it('wakes teammates an agent addresses in its reply, and stops long reply chains', async () => {
    const { p, boss, sales } = crew();
    const team = p.store.createTeam({ name: 'Growth', goal: '', leadId: boss.id, memberIds: [sales.id] });
    const bossThread = p.store.findThread(boss.id, 'team', team.id) ?? p.store.createThread(boss.id, 'Team: Growth', 'team', team.id);
    // The fake agent echoes the first line, so Boss's reply addresses @sales after a full stop.
    const run = p.runs.enqueue({ agentId: boss.id, threadId: bossThread.id, prompt: 'Done. @sales please send the file', display: { role: 'user', author: 'You', content: 'x' }, trigger: 'team' });
    await p.runs.waitFor(run.id, 10_000);
    await until(() => p.store.teamMessages(team.id).find((m) => m.authorId === sales.id));
    const salesRun = p.store.runs({ agentId: sales.id }).find((r) => r.parentRunId === run.id);
    expect(salesRun?.depth).toBe(run.depth + 1);

    // A mention mid-sentence is a reference, not a request.
    const quiet = p.runs.enqueue({ agentId: boss.id, threadId: bossThread.id, prompt: 'As @sales said, all good', display: { role: 'user', author: 'You', content: 'x' }, trigger: 'team' });
    await p.runs.waitFor(quiet.id, 10_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(p.store.runs({ agentId: sales.id }).some((r) => r.parentRunId === quiet.id)).toBe(false);

    // Deep in an agent-to-agent exchange, the room gets a note instead of another wake.
    const deep = p.runs.enqueue({ agentId: boss.id, threadId: bossThread.id, prompt: 'Ok. @sales one more thing', display: { role: 'user', author: 'You', content: 'x' }, trigger: 'team', depth: 6 });
    await p.runs.waitFor(deep.id, 10_000);
    await until(() => p.store.teamMessages(team.id).find((m) => m.authorKind === 'system'));
    expect(p.store.runs({ agentId: sales.id }).some((r) => r.parentRunId === deep.id)).toBe(false);
    expect(p.store.teamMessages(team.id).find((m) => m.authorKind === 'system')?.content).toMatch(/@sales was not woken/);
  });

  it('lets a lead delegate, then wakes it with the result to carry on', async () => {
    const { p, boss, sales } = crew();
    const team = p.store.createTeam({ name: 'Growth', leadId: boss.id, memberIds: [sales.id] });
    const client = await mcp(boss.id);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['list_teams', 'team_post', 'delegate_task', 'list_tasks', 'create_team']));
    const teams = JSON.parse(textOf(await client.callTool({ name: 'list_teams', arguments: {} })));
    expect(teams[0]).toMatchObject({ name: 'Growth', lead: 'boss', you_lead: true });

    const sent = textOf(await client.callTool({ name: 'delegate_task', arguments: { to: 'sales', title: 'Find 5 leads', brief: 'Cafes in Doha' } }));
    expect(sent).toMatch(/sent to @sales in "Growth"/);
    const task = p.store.tasks({ teamId: team.id })[0];
    expect(task).toMatchObject({ title: 'Find 5 leads', fromName: 'Boss' });

    const done = await until(() => p.store.task(task.id)?.status === 'done' && p.store.task(task.id));
    expect(done.result).toMatch(/^echo: Task from Boss in team "Growth"/);
    const room = p.store.teamMessages(team.id);
    expect(room.some((m) => m.taskId === task.id && m.content.startsWith('→ @sales'))).toBe(true);
    expect(room.some((m) => m.taskId === task.id && m.content.startsWith('✓ **Find 5 leads**'))).toBe(true);

    // The lead is woken with the result in its team chat, and its reply lands in the room.
    const followUp = await until(() => p.store.runs({ agentId: boss.id }).find((r) => r.prompt.startsWith('Task update in team "Growth": @sales finished')));
    expect(followUp.triggerRef).toBe(sales.id);
    await until(() => p.store.teamMessages(team.id).find((m) => m.authorId === boss.id && m.content.startsWith('echo: Task update')));
    expect(JSON.parse(textOf(await client.callTool({ name: 'list_tasks', arguments: {} })))[0]).toMatchObject({ status: 'done', to: 'sales' });
    await client.close();
  });

  it('returns the result directly with wait=true and does not wake the delegator again', async () => {
    const { p, boss, sales } = crew();
    p.store.createTeam({ name: 'Growth', leadId: boss.id, memberIds: [sales.id] });
    const client = await mcp(boss.id);
    const result = await client.callTool({ name: 'delegate_task', arguments: { to: 'sales', title: 'Quick check', brief: 'Count leads', wait: true } });
    expect(textOf(result)).toMatch(/@sales finished "Quick check":\n\necho: Task from Boss/);
    await new Promise((r) => setTimeout(r, 300));
    expect(p.store.runs({ agentId: boss.id }).some((r) => r.prompt.startsWith('Task update'))).toBe(false);
    expect((await client.callTool({ name: 'delegate_task', arguments: { to: 'boss', title: 'Self', brief: 'nope' } })).isError).toBe(true);
    await client.close();
  });

  it('runs teams over the API: create, owner tasks with a notification, feed, lead hand-over', async () => {
    const { p, boss, sales, writer } = crew();
    const app = createApi(p);
    const team = await (await call(app, 'POST', '/api/teams', { name: 'Content', goal: 'Weekly posts', leadId: boss.id, memberIds: [writer.id] })).json();
    expect(team.memberIds).toEqual([boss.id, writer.id]);
    expect((await call(app, 'POST', `/api/teams/${team.id}/tasks`, { assigneeId: sales.id, title: 'Nope', brief: 'not a member' })).status).toBe(400);

    const task = await (await call(app, 'POST', `/api/teams/${team.id}/tasks`, { assigneeId: writer.id, title: 'Draft a post', brief: 'About our launch' })).json();
    expect(task.fromName).toBe('You');
    await until(() => p.store.task(task.id)?.status === 'done');
    await until(() => p.store.notifications().find((n) => n.title === 'Writer finished: Draft a post'));

    const posted = await (await call(app, 'POST', `/api/teams/${team.id}/messages`, { text: '@writer thanks, great draft' })).json();
    expect(posted.woke).toEqual(['writer']);
    const feed = await (await app.request(`/api/teams/${team.id}/feed`)).json();
    expect(feed.tasks).toHaveLength(1);
    expect(feed.messages.length).toBeGreaterThanOrEqual(3);

    await until(() => !p.store.runs({ status: 'queued,running' }).length && !p.runs.activeRunIds().length);
    expect((await call(app, 'DELETE', `/api/agents/${boss.id}`)).status).toBe(200);
    expect(p.store.team(team.id)!.leadId).toBe(writer.id);
    expect((await call(app, 'DELETE', `/api/teams/${team.id}`)).status).toBe(200);
    expect(p.store.teams()).toEqual([]);
  });
});
