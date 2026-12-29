import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { testApi as createApi } from './helpers/harness.ts';
import { startDeckMcp } from '../src/server/deck-mcp.ts';
import { codexPrompt, parseCodexEvents } from '../src/server/imagegen.ts';
import { SHARED_PLUGIN_DIR } from '../src/server/shared-skills.ts';
import { FakeImageGen, harness, until, type Harness } from './helpers/harness.ts';

let h: Harness | undefined;
let server: http.Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
  h?.cleanup();
  h = undefined;
});

const headers = { 'x-agentdeck': '1', 'Content-Type': 'application/json' };
const SKILL = '---\nname: brand-voice\ndescription: How we write.\n---\n\nShort sentences.\n';

function setup(imageGen?: FakeImageGen) {
  h = harness({ imageGen });
  const app = createApi(h.platform);
  const { store } = h.platform;
  const agent = store.createAgent({ name: 'Writer' });
  const thread = store.createThread(agent.id, 'chat');
  const run = async (prompt: string) => {
    const queued = h!.platform.runs.enqueue({ agentId: agent.id, threadId: thread.id, prompt, display: { role: 'user', author: 'You', content: prompt }, trigger: 'user' });
    return until(() => {
      const r = store.getRun(queued.id)!;
      return ['queued', 'running'].includes(r.status) ? null : r;
    });
  };
  return { app, agent, run, store };
}

describe('shared skills', () => {
  it('are copied into each agent\'s Codex skills folder, and removed again', async () => {
    const { app, agent, run, store } = setup();
    expect((await app.request('/api/skills/brand-voice', { method: 'PUT', headers, body: JSON.stringify({ content: SKILL }) })).status).toBe(200);
    expect(await (await app.request('/api/skills')).json()).toMatchObject([{ name: 'brand-voice', description: 'How we write.' }]);

    let done = await run('SHOW_SKILLS');
    expect(done.status).toBe('succeeded');
    expect(store.messages(done.threadId).at(-1)?.content).toBe('echo: skills=brand-voice');
    const local = (p: string) => h!.computer.local(agent, `${SHARED_PLUGIN_DIR}/${p}`);
    expect(SHARED_PLUGIN_DIR).toBe('/home/agent/.codex/skills/opendeck-shared');
    expect(fs.readFileSync(local('brand-voice/SKILL.md'), 'utf8')).toBe(SKILL);

    expect((await app.request('/api/skills/brand-voice', { method: 'DELETE', headers })).status).toBe(200);
    done = await run('SHOW_SKILLS');
    expect(store.messages(done.threadId).at(-1)?.content).toBe('echo: skills=none');
    expect(fs.existsSync(local('brand-voice/SKILL.md'))).toBe(false);
  });

  it("shares an agent's whole skill folder with every agent", async () => {
    const { app, agent } = setup();
    await h!.computer.writeFile(agent, '/home/agent/.agents/skills/pricing/SKILL.md', '---\nname: pricing\ndescription: Quote prices.\n---\n');
    await h!.computer.writeFile(agent, '/home/agent/.agents/skills/pricing/rates.csv', 'plan,price\npro,20\n');
    const res = await app.request(`/api/agents/${agent.id}/skills/pricing/share`, { method: 'POST', headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'pricing', description: 'Quote prices.', files: expect.arrayContaining(['SKILL.md', 'rates.csv']) });
  });

  it('rejects unsafe skill names', async () => {
    const { app } = setup();
    expect((await app.request('/api/skills/..%2Fetc', { method: 'PUT', headers, body: JSON.stringify({ content: 'x' }) })).status).toBe(400);
  });
});

describe('image generation', () => {
  it('reads what Codex reports', () => {
    const jsonl = [
      '{"type":"thread.started","thread_id":"t-1"}',
      'not json',
      '{"type":"item.completed","item":{"type":"agent_message","text":"A red circle."}}',
    ].join('\n');
    expect(parseCodexEvents(jsonl)).toEqual({ threadId: 't-1', error: null, message: 'A red circle.' });
    expect(parseCodexEvents('{"type":"turn.failed","error":{"message":"usage limit"}}').error).toBe('usage limit');
  });

  it('asks Codex for one image and keeps the request as data', () => {
    const p = codexPrompt({ prompt: 'a cat', aspect: 'portrait', references: [{ name: 'a.png', data: Buffer.alloc(1) }] });
    expect(p).toMatch(/exactly one portrait/);
    expect(p).toMatch(/attached image is the reference/);
    expect(p.endsWith('Image request:\na cat')).toBe(true);
  });

  it('gives agents a generate_image tool that saves into their outbox', async () => {
    const fake = new FakeImageGen();
    const { agent } = setup(fake);
    const p = h!.platform;
    server = startDeckMcp({ store: p.store, bus: p.bus, runs: p.runs, scheduler: p.scheduler, computer: p.computer, imageGen: p.imageGen, log: p.log }, '127.0.0.1', 0);
    await new Promise((r) => server!.once('listening', r));
    await h!.computer.writeFile(agent, '/home/agent/workspace/inbox/product.jpg', 'jpeg-bytes');
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${p.store.agentToken(agent.id)}` } },
      }),
    );
    const result = (await client.callTool({
      name: 'generate_image',
      arguments: { prompt: 'Product shot on marble', aspect: 'landscape', file_name: 'Hero Shot', reference_images: ['inbox/product.jpg'] },
    })) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBeFalsy();
    const saved = /saved to (\S+) /.exec(result.content[0].text)?.[1];
    expect(saved).toMatch(/^\/home\/agent\/workspace\/outbox\/images\/hero-shot-\d{8}-\d{6}\.png$/);
    expect(result.content[0].text).toContain(`](${saved})`);
    expect(fs.readFileSync(h!.computer.local(agent, saved!))).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
    expect(fake.requests[0]).toMatchObject({ prompt: 'Product shot on marble', aspect: 'landscape', references: [{ name: 'product.jpg' }] });

    fake.signedIn = false;
    const failed = (await client.callTool({ name: 'generate_image', arguments: { prompt: 'anything' } })) as { content: Array<{ text: string }>; isError?: boolean };
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toMatch(/not set up/);
    await client.close();
  });

  it('exposes sign-in status and the test endpoint', async () => {
    const { app } = setup();
    expect(await (await app.request('/api/imagegen')).json()).toMatchObject({ available: true, signedIn: true });
    const res = await app.request('/api/imagegen/test', { method: 'POST', headers, body: JSON.stringify({ prompt: 'a cat' }) });
    expect((await res.json()).image).toMatch(/^data:image\/png;base64,/);
  });
});
