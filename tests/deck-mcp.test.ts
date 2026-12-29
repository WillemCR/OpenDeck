import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startDeckMcp } from '../src/server/deck-mcp.ts';
import { harness, type Harness } from './helpers/harness.ts';

let h: Harness;
let server: http.Server;
afterEach(() => {
  server?.close();
  h?.cleanup();
});

async function connect(token: string, runId?: string) {
  const port = (server.address() as AddressInfo).port;
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, ...(runId ? { 'X-Deck-Run': runId } : {}) } },
    }),
  );
  return client;
}

function setup() {
  h = harness();
  const p = h.platform;
  server = startDeckMcp({ store: p.store, bus: p.bus, runs: p.runs, scheduler: p.scheduler, computer: p.computer, log: p.log }, '127.0.0.1', 0);
  const boss = p.store.createAgent({ name: 'Boss', role: 'Orchestrates' });
  const sales = p.store.createAgent({ name: 'Sales', role: 'Sells' });
  return { p, boss, sales, token: (id: string) => p.store.agentToken(id)! };
}

const textOf = (result: unknown) => ((result as { content: Array<{ text: string }> }).content[0]?.text ?? '');

describe('deck MCP server', () => {
  it('rejects requests without a valid agent token', async () => {
    setup();
    await new Promise((r) => server.once('listening', r));
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer nope' } });
    expect(res.status).toBe(401);
  });

  it('lists tools and agents', async () => {
    const { boss, token } = setup();
    await new Promise((r) => server.once('listening', r));
    const client = await connect(token(boss.id));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['list_agents', 'send_message', 'notify_user', 'schedule_task', 'send_file']));
    const list = JSON.parse(textOf(await client.callTool({ name: 'list_agents', arguments: {} })));
    expect(list.map((a: { slug: string }) => a.slug)).toEqual(['boss', 'sales']);
    await client.close();
  });

  it('delivers a message to another agent and returns its answer', async () => {
    const { p, boss, sales, token } = setup();
    await new Promise((r) => server.once('listening', r));
    const client = await connect(token(boss.id));
    const result = await client.callTool({ name: 'send_message', arguments: { to: '@sales', message: 'status please', wait: true } });
    expect(textOf(result)).toContain('@sales replied');
    const thread = p.store.findThread(sales.id, 'agent', boss.id)!;
    expect(thread.title).toBe('From Boss');
    const messages = p.store.messages(thread.id);
    expect(messages[0]).toMatchObject({ role: 'agent', author: 'Boss', content: 'status please' });
    expect(p.store.runs({ agentId: sales.id })[0].trigger).toBe('agent');
    await client.close();
  });

  it('notifies the owner and manages schedules', async () => {
    const { p, boss, token } = setup();
    await new Promise((r) => server.once('listening', r));
    const client = await connect(token(boss.id));
    await client.callTool({ name: 'notify_user', arguments: { title: 'Done', message: 'Report ready', level: 'success' } });
    expect(p.store.notifications()[0]).toMatchObject({ title: 'Done', level: 'success', agentId: boss.id });

    const bad = await client.callTool({ name: 'schedule_task', arguments: { name: 'x', cron: 'not a cron', prompt: 'x' } });
    expect(bad.isError).toBe(true);
    const ok = await client.callTool({ name: 'schedule_task', arguments: { name: 'Morning brief', cron: '0 8 * * *', prompt: 'Brief me' } });
    expect(textOf(ok)).toContain('Scheduled "Morning brief"');
    const [schedule] = p.store.schedules(boss.id);
    expect(schedule.nextRunAt).toBeGreaterThan(Date.now());
    await client.callTool({ name: 'delete_schedule', arguments: { id: schedule.id } });
    expect(p.store.schedules(boss.id)).toHaveLength(0);
    await client.close();
  });

  it('copies a file into another agent inbox', async () => {
    const { p, boss, sales, token } = setup();
    await new Promise((r) => server.once('listening', r));
    await p.computer.writeFile(boss, '/home/agent/workspace/leads.csv', 'a,b');
    const client = await connect(token(boss.id));
    const result = await client.callTool({ name: 'send_file', arguments: { to: 'sales', path: '/home/agent/workspace/leads.csv' } });
    expect(textOf(result)).toContain('inbox/from-boss/leads.csv');
    expect((await p.computer.readFile(sales, '/home/agent/workspace/inbox/from-boss/leads.csv')).toString()).toBe('a,b');
    await client.close();
  });
});
