import { createHmac, randomBytes } from 'node:crypto';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { testApi as createApi } from './helpers/harness.ts';
import { startDeckMcp } from '../src/server/deck-mcp.ts';
import { senderAllowed, senderKey, type Channel } from '../src/shared/channels.ts';
import { channelPrompt, splitReply } from '../src/server/channels/manager.ts';
import { unwrapWhatsApp } from '../src/server/channels/whatsapp.ts';
import { isAutomated, mailServers } from '../src/server/channels/email.ts';
import { validMetaSignature } from '../src/server/channels/meta.ts';
import { chunkText } from '../src/server/channels/types.ts';
import { FakeVoice, harness, until, type Harness } from './helpers/harness.ts';

let h: Harness | undefined;
let server: http.Server | undefined;
afterEach(async () => {
  server?.close();
  server = undefined;
  await h?.platform.channels.stopAll();
  if (h) await until(() => h!.platform.store.runs({ status: 'queued,running' }).length === 0 && h!.platform.runs.activeRunIds().length === 0);
  h?.cleanup();
  h = undefined;
});

const headers = { 'x-agentdeck': '1', 'Content-Type': 'application/json' };

describe('sender allow lists', () => {
  it('matches phone numbers, usernames, ids and email domains', () => {
    expect(senderKey('+974 5551-2345')).toBe('97455512345');
    expect(senderAllowed(['+974 5551 2345'], ['+97455512345'])).toBe(true);
    expect(senderAllowed(['@Rami'], ['12345', '@rami'])).toBe(true);
    expect(senderAllowed(['rami'], ['12345', '@rami'])).toBe(true);
    expect(senderAllowed(['12345'], ['12345'])).toBe(true);
    expect(senderAllowed(['@example.com'], ['boss@example.com'])).toBe(true);
    expect(senderAllowed(['@example.com'], ['boss@evil.com'])).toBe(false);
    expect(senderAllowed(['boss@example.com'], ['Boss@Example.com'])).toBe(true);
    expect(senderAllowed([], ['anyone'])).toBe(false);
    expect(senderAllowed(['+1555'], ['+97455512345'])).toBe(false);
  });
});

describe('replies', () => {
  it('turns embedded agent files into attachments', () => {
    const r = splitReply('Done!\n\n![chart](/home/agent/workspace/outbox/c.png)\n\nSee [the report](workspace/outbox/r.pdf) and [docs](https://x.com).');
    expect(r.paths).toEqual(['/home/agent/workspace/outbox/c.png', '/home/agent/workspace/outbox/r.pdf']);
    expect(r.text).toBe('Done!\n\nSee the report and [docs](https://x.com).');
  });

  it('splits long text for chat apps', () => {
    const parts = chunkText(`${'a'.repeat(30)}\n\n${'b'.repeat(30)}`, 40);
    expect(parts).toEqual(['a'.repeat(30), 'b'.repeat(30)]);
  });

  it('tells the agent its reply goes back to the sender', () => {
    const base = { id: 'c1', agentId: 'a', kind: 'telegram' as const, name: 'Bot', enabled: true, autoReply: true, allowAll: false, allowFrom: [], pending: [], config: {}, cursor: {}, hookKey: 'k', lastMessageAt: null, createdBy: 'owner', createdAt: 0 };
    const p = channelPrompt(base, { conversationId: '42', conversationName: 'Rami', senderIds: ['42'], senderName: 'Rami', text: 'hi', files: [] }, []);
    expect(p).toMatch(/^New Telegram message from Rami \(42\)/);
    expect(p).toMatch(/sent straight back/);
    expect(p).toMatch(/channel_send with channel "c1" and to "42"/);
    expect(p).toMatch(/very first step, before any other tool, is send_update/);
    expect(channelPrompt({ ...base, kind: 'email' }, { conversationId: 'a@b.c', conversationName: 'x', senderIds: ['a@b.c'], senderName: 'x', text: 'hi', files: [] }, [])).not.toMatch(/send_update/);
    expect(channelPrompt({ ...base, autoReply: false }, { conversationId: '42', conversationName: 'x', senderIds: ['42'], senderName: 'x', text: 'hi', files: [] }, [])).not.toMatch(/send_update/);
    expect(channelPrompt({ ...base, allowAll: true }, { conversationId: '1', conversationName: 'x', senderIds: ['1'], senderName: 'x', text: 'hi', files: [] }, [])).toMatch(/not necessarily the owner/);
  });
});

describe('connector parsing', () => {
  it('reads WhatsApp text, captions and wrapped messages', () => {
    expect(unwrapWhatsApp({ conversation: 'hello' }).text).toBe('hello');
    expect(unwrapWhatsApp({ ephemeralMessage: { message: { extendedTextMessage: { text: 'hi @me', contextInfo: { mentionedJid: ['1@s.whatsapp.net'] } } } } })).toMatchObject({
      text: 'hi @me',
      mentioned: ['1@s.whatsapp.net'],
    });
    expect(unwrapWhatsApp({ imageMessage: { caption: 'look', mimetype: 'image/jpeg' } })).toMatchObject({ text: 'look', media: { kind: 'image' } });
    expect(unwrapWhatsApp({ documentMessage: { fileName: 'a.pdf' } }).media?.name).toBe('a.pdf');
  });

  it('skips automated email and fills in mail servers', () => {
    const mail = (h: Record<string, string>, from = 'boss@example.com') => ({ headers: new Map(Object.entries(h)), from: { value: [{ address: from, name: '' }], html: '', text: '' } }) as never;
    expect(isAutomated(mail({}))).toBe(false);
    expect(isAutomated(mail({ 'auto-submitted': 'auto-replied' }))).toBe(true);
    expect(isAutomated(mail({ 'list-id': '<news.example.com>' }))).toBe(true);
    expect(isAutomated(mail({}, 'no-reply@shop.com'))).toBe(true);
    expect(mailServers({ address: 'me@gmail.com' })).toMatchObject({ imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com', imapPort: 993, smtpPort: 465 });
    expect(mailServers({ address: 'me@corp.io', smtpPort: '587' })).toMatchObject({ imapHost: 'imap.corp.io', smtpSecure: false });
  });

  it('checks Meta webhook signatures', () => {
    const body = '{"entry":[]}';
    const appSecret = randomBytes(16).toString('hex');
    const sig = `sha256=${createHmac('sha256', appSecret).update(body).digest('hex')}`;
    expect(validMetaSignature(appSecret, body, sig)).toBe(true);
    expect(validMetaSignature(`${appSecret}x`, body, sig)).toBe(false);
    expect(validMetaSignature(appSecret, body, null)).toBe(false);
  });
});

function setup(options: Parameters<typeof harness>[0] = {}) {
  h = harness(options);
  const app = createApi(h.platform);
  const agent = h.platform.store.createAgent({ name: 'Mounir' });
  return { app, agent, store: h.platform.store };
}

describe('webhook channel', () => {
  it('wakes the agent instantly and returns its reply; unknown senders wait for approval', async () => {
    const { app, agent, store } = setup();
    let res = await app.request(`/api/agents/${agent.id}/channels`, { method: 'POST', headers, body: JSON.stringify({ kind: 'webhook', name: 'n8n', allowFrom: ['me'] }) });
    expect(res.status).toBe(201);
    const channel = (await res.json()) as Channel;
    expect(channel).toMatchObject({ state: 'connected', hookPath: `/hooks/${channel.id}` });
    const key = channel.config.key;
    expect(key).toHaveLength(32);

    expect((await app.request(`/hooks/${channel.id}`, { method: 'POST', body: '{"text":"x"}', headers: { 'Content-Type': 'application/json' } })).status).toBe(401);

    const started = Date.now();
    res = await app.request(`/hooks/${channel.id}?wait=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AgentDeck-Key': key },
      body: JSON.stringify({ text: 'hello there', from: 'me' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reply: string };
    expect(body.reply).toBe('echo: New Webhook message from me (me), via the AgentDeck channel "n8n":');
    expect(Date.now() - started).toBeLessThan(5000);
    const thread = store.threads(agent.id).find((t) => t.kind === 'channel')!;
    expect(thread.title).toBe('Webhook · me');
    expect(store.messages(thread.id).map((m) => m.author)).toEqual(['me · Webhook', 'Mounir']);
    expect(store.runs({ agentId: agent.id })[0]).toMatchObject({ trigger: 'channel', triggerRef: channel.id });

    // A stranger is held, not shown to the agent.
    res = await app.request(`/hooks/${channel.id}?key=${key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'let me in', from: 'stranger' }) });
    expect(res.status).toBe(202);
    expect(store.runs({ agentId: agent.id })).toHaveLength(1);
    let view = ((await (await app.request(`/api/channels?agentId=${agent.id}`)).json()) as Channel[])[0];
    expect(view.pending).toMatchObject([{ id: 'stranger', preview: 'let me in' }]);
    expect(store.notifications().some((n) => n.title.includes('new Webhook sender'))).toBe(true);

    res = await app.request(`/api/channels/${channel.id}/allow`, { method: 'POST', headers, body: JSON.stringify({ sender: 'stranger' }) });
    view = (await res.json()) as Channel;
    expect(view.allowFrom).toEqual(['me', 'stranger']);
    expect(view.pending).toEqual([]);

    // Twilio-style form posts work too; NO_REPLY sends nothing back.
    res = await app.request(`/hooks/${channel.id}?wait=1&key=${key}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'Body=NOREPLY_PLEASE&From=stranger',
    });
    expect(((await res.json()) as { reply: string }).reply).toBe('');
  });

  it('posts the reply to a reply URL, with files the agent embedded', async () => {
    const posted: { url: string; body: { conversation: string; text: string; files: { name: string; base64: string }[] } }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      posted.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response('ok');
    }) as typeof fetch;
    const { app, agent } = setup({ fetchImpl });
    await h!.computer.writeFile(agent, '/home/agent/workspace/outbox/pic.png', Buffer.from('png-bytes'));
    const channel = (await (
      await app.request(`/api/agents/${agent.id}/channels`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'webhook', name: 'zap', allowAll: true, config: { replyUrl: 'https://hooks.example.com/reply' } }),
      })
    ).json()) as Channel;
    await app.request(`/hooks/${channel.id}?key=${channel.config.key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'IMAGE_PLEASE', conversation: 'c-9' }) });
    await until(() => posted.length > 0);
    expect(posted[0].url).toBe('https://hooks.example.com/reply');
    expect(posted[0].body).toMatchObject({ conversation: 'c-9', text: 'echo: here it is', files: [{ name: 'pic.png', base64: Buffer.from('png-bytes').toString('base64') }] });
  });
});

/** A stand-in for api.telegram.org: queued updates are returned by a long poll. */
function fakeTelegram() {
  const queue: unknown[] = [];
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let wake: (() => void) | null = null;
  let nextId = 1;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/file/bot')) return new Response(Buffer.from('photo-bytes'));
    const method = u.split('/').pop()!;
    const body = init?.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(String(init?.body ?? '{}'));
    calls.push({ method, body });
    const ok = (result: unknown) => Response.json({ ok: true, result });
    if (u.includes('/botBAD')) return Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 });
    if (method === 'getMe') return ok({ id: 999, is_bot: true, username: 'mounir_bot' });
    if (method === 'getFile') return ok({ file_path: 'photos/p.jpg' });
    if (method === 'getUpdates') {
      if (!queue.length)
        await new Promise<void>((resolve) => {
          wake = resolve;
          init?.signal?.addEventListener('abort', () => resolve());
        });
      if (init?.signal?.aborted) throw new Error('aborted');
      return ok(queue.splice(0).filter((u) => (u as { update_id: number }).update_id >= Number(body.offset ?? 0)));
    }
    return ok(true);
  }) as typeof fetch;
  const push = (message: Record<string, unknown>) => {
    queue.push({ update_id: nextId++, message: { message_id: nextId, date: 0, ...message } });
    wake?.();
  };
  return { fetchImpl, calls, push };
}

describe('telegram channel', () => {
  it('answers a Telegram message right away and sends the reply to the chat', async () => {
    const tg = fakeTelegram();
    const { app, agent, store } = setup({ fetchImpl: tg.fetchImpl });
    const channel = (await (
      await app.request(`/api/agents/${agent.id}/channels`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'telegram', name: 'My bot', config: { botToken: '123:SECRET-TOKEN' }, allowFrom: ['@rami'] }),
      })
    ).json()) as Channel;
    expect(channel).toMatchObject({ state: 'connected', account: '@mounir_bot', config: { botToken: '••••OKEN' } });
    expect(JSON.stringify(channel)).not.toContain('SECRET');

    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: 42, type: 'private' }, caption: 'what is this?', photo: [{ file_id: 'small' }, { file_id: 'big' }] });
    const sent = await until(() => tg.calls.find((c) => c.method === 'sendMessage'));
    expect(sent.body).toEqual({ chat_id: '42', text: 'echo: New Telegram message from Rami (42, @rami), via the AgentDeck channel "My bot":' });
    expect(tg.calls.some((c) => c.method === 'sendChatAction' && c.body.action === 'typing')).toBe(true);
    const thread = store.threads(agent.id).find((t) => t.kind === 'channel')!;
    const first = store.messages(thread.id)[0];
    expect(first.content).toBe('what is this?');
    expect(first.attachments[0].path).toMatch(/^\/home\/agent\/workspace\/inbox\/telegram\/\d{8}-\d{6}-photo-\d+\.jpg$/);
    expect(tg.calls.find((c) => c.method === 'getFile')?.body).toEqual({ file_id: 'big' });

    // Groups: ignored unless the bot is mentioned.
    const before = store.runs({ agentId: agent.id }).length;
    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: -5, type: 'group', title: 'Team' }, text: 'chatting among ourselves' });
    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: -5, type: 'group', title: 'Team' }, text: '@mounir_bot NOREPLY_PLEASE' });
    await until(() => store.runs({ agentId: agent.id }).length === before + 1);
    expect(store.threads(agent.id).some((t) => t.title === 'Telegram · Team')).toBe(true);
    expect(store.channel(channel.id)!.cursor.offset).toBe(4);
  });

  it('lets the agent say what it understood before a long task, and only in that chat', async () => {
    const tg = fakeTelegram();
    const { app, agent, store } = setup({ fetchImpl: tg.fetchImpl });
    const channel = (await (
      await app.request(`/api/agents/${agent.id}/channels`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'telegram', name: 'My bot', config: { botToken: '123:SECRET-TOKEN' }, allowFrom: ['@rami'] }),
      })
    ).json()) as Channel;
    const p = h!.platform;
    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: 42, type: 'private' }, text: 'SLEEP build me the report' });
    const run = await until(() => store.runs({ agentId: agent.id, status: 'running' })[0]);

    server = startDeckMcp({ store: p.store, bus: p.bus, runs: p.runs, scheduler: p.scheduler, computer: p.computer, channels: p.channels, log: p.log }, '127.0.0.1', 0);
    await new Promise((r) => server!.once('listening', r));
    const connect = async (runId?: string) => {
      const client = new Client({ name: 'test', version: '1' });
      const auth = { Authorization: `Bearer ${p.store.agentToken(agent.id)}`, ...(runId ? { 'X-Deck-Run': runId } : {}) };
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server!.address() as AddressInfo).port}/mcp`), { requestInit: { headers: auth } }));
      return client;
    };
    const outside = await connect();
    expect((await outside.listTools()).tools.map((t) => t.name)).not.toContain('send_update');
    await outside.close();

    const client = await connect(run.id);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('send_update');
    const res = (await client.callTool({ name: 'send_update', arguments: { text: 'Got it: a report on X. Starting now.' } })) as { content: Array<{ text: string }> };
    expect(res.content[0].text).toMatch(/^Sent \(update 1\)/);
    expect(tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body)).toEqual([{ chat_id: '42', text: 'Got it: a report on X. Starting now.' }]);
    expect(store.messages(run.threadId).map((m) => [m.role, m.content])).toContainEqual(['assistant', 'Got it: a report on X. Starting now.']);

    // A second message while the first is still being worked on is acknowledged by AgentDeck.
    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: 42, type: 'private' }, text: 'also add a chart' });
    await until(() => tg.calls.filter((c) => c.method === 'sendMessage').length === 2, 8000);
    expect(tg.calls.filter((c) => c.method === 'sendMessage')[1].body.text).toMatch(/^Got your message/);

    await p.runs.cancel(run.id);
    await until(() => !p.channels.canUpdate(run.id));
    expect(((await client.callTool({ name: 'send_update', arguments: { text: 'late' } })) as { isError?: boolean }).isError).toBe(true);
    await client.close();
    expect(channel.id).toBeTruthy();
  }, 20_000);

  it('sends a retried or restart-cut answer back to the chat', async () => {
    const tg = fakeTelegram();
    const { app, agent, store } = setup({ fetchImpl: tg.fetchImpl });
    await app.request(`/api/agents/${agent.id}/channels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'telegram', name: 'My bot', config: { botToken: '123:SECRET-TOKEN' }, allowFrom: ['@rami'] }),
    });
    const sends = () => tg.calls.filter((c) => c.method === 'sendMessage');
    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: 42, type: 'private' }, text: 'hello' });
    await until(() => sends().length === 1);
    const first = store.runs({ agentId: agent.id })[0];

    const res = await app.request(`/api/runs/${first.id}/retry`, { method: 'POST', headers });
    expect(res.status).toBe(202);
    await until(() => sends().length === 2);
    expect(sends()[1].body.chat_id).toBe('42');

    // A run the restart cut off is run again once, and answered in the chat.
    const p = h!.platform;
    const cut = store.updateRun(first.id, { status: 'interrupted' });
    p.channels.resume({ interrupted: [cut], queued: [] });
    await until(() => sends().length === 3);
    await until(() => store.runs({ agentId: agent.id }).filter((r) => r.parentRunId === first.id && r.status === 'succeeded').length === 2);
    // ...but not a second time: a re-run that was cut off again stays cut off.
    const latest = store.runs({ agentId: agent.id }).find((r) => r.parentRunId === first.id)!;
    const retryOfRetry = store.updateRun(latest.id, { status: 'interrupted' });
    const before = store.runs({ agentId: agent.id }).length;
    p.channels.resume({ interrupted: [retryOfRetry], queued: [] });
    expect(store.runs({ agentId: agent.id }).length).toBe(before);
  });

  it('reports a bad bot token clearly', async () => {
    const tg = fakeTelegram();
    const { app, agent } = setup({ fetchImpl: tg.fetchImpl });
    const channel = (await (
      await app.request(`/api/agents/${agent.id}/channels`, { method: 'POST', headers, body: JSON.stringify({ kind: 'telegram', name: 'x', config: { botToken: 'BAD' } }) })
    ).json()) as Channel;
    expect(channel).toMatchObject({ state: 'error', detail: expect.stringMatching(/rejected the bot token/) });
  });
});

describe('agent channel tools', () => {
  it('lets an agent create, list, update and use a channel without seeing its key', async () => {
    const posted: string[] = [];
    const { agent } = setup({ fetchImpl: (async (_u: string, init?: RequestInit) => (posted.push(String(init?.body)), new Response('ok'))) as typeof fetch });
    const p = h!.platform;
    server = startDeckMcp({ store: p.store, bus: p.bus, runs: p.runs, scheduler: p.scheduler, computer: p.computer, channels: p.channels, log: p.log }, '127.0.0.1', 0);
    await new Promise((r) => server!.once('listening', r));
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${p.store.agentToken(agent.id)}` } },
      }),
    );
    type Result = { content: Array<{ text: string }>; isError?: boolean };
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result;

    expect((await call('create_channel', { kind: 'telegram', name: 'x' })).content[0].text).toMatch(/Missing config for Telegram: botToken/);
    const created = await call('create_channel', { kind: 'webhook', name: 'Alerts', config: { replyUrl: 'https://r.example.com' }, allow_from: ['grafana'] });
    expect(created.isError).toBeFalsy();
    const record = p.store.channels(agent.id)[0];
    expect(record).toMatchObject({ name: 'Alerts', createdBy: agent.slug, allowFrom: ['grafana'] });
    expect(created.content[0].text).not.toContain(record.hookKey);
    const listed = await call('list_channels', {});
    expect(listed.content[0].text).not.toContain(record.hookKey);
    expect(JSON.parse(listed.content[0].text)[0]).toMatchObject({ kind: 'webhook', state: 'connected', allow_from: ['grafana'] });

    await call('update_channel', { id: record.id, allow_from: ['grafana', 'github'], auto_reply: false });
    expect(p.store.channel(record.id)).toMatchObject({ allowFrom: ['grafana', 'github'], autoReply: false });

    const sent = await call('channel_send', { channel: record.id, to: 'ops', text: 'deploy finished' });
    expect(sent.content[0].text).toBe('Sent to ops on Webhook.');
    expect(JSON.parse(posted[0])).toMatchObject({ conversation: 'ops', text: 'deploy finished' });

    expect((await call('delete_channel', { id: record.id })).content[0].text).toBe('Deleted "Alerts".');
    expect(p.store.channels(agent.id)).toEqual([]);
    await client.close();
  });
});

describe('voice messages', () => {
  async function telegram(voice: FakeVoice, settings: Record<string, unknown> = {}) {
    const tg = fakeTelegram();
    const { app, agent, store } = setup({ fetchImpl: tg.fetchImpl, voice });
    const channel = (await (
      await app.request(`/api/agents/${agent.id}/channels`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'telegram', name: 'My bot', config: { botToken: '123:SECRET-TOKEN' }, allowFrom: ['@rami'], ...settings }),
      })
    ).json()) as Channel;
    return { tg, app, agent, store, channel };
  }

  it('writes down voice notes and answers a voice note with one, in the chosen voice', async () => {
    const voice = new FakeVoice();
    const { tg, agent, store, channel } = await telegram(voice, { voice: 'mirror', voiceId: 'bm_george' });
    expect(channel.config).toMatchObject({ voice: 'mirror', voiceId: 'bm_george' });
    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: 42, type: 'private' }, voice: { file_id: 'v1', mime_type: 'audio/ogg' } });
    await until(() => tg.calls.find((c) => c.method === 'sendVoice'));
    const thread = store.threads(agent.id).find((t) => t.kind === 'channel')!;
    expect(store.messages(thread.id)[0].content).toBe('[Voice message, transcribed] what time is it');
    const run = store.runs({ threadId: thread.id })[0];
    expect(run.prompt).toContain('Your reply will be sent as a voice message');
    expect(voice.said[0]).toMatchObject({ language: 'en', voice: 'bm_george' });
    expect(voice.said[0].text.startsWith('echo: New Telegram message')).toBe(true);
    // A plain spoken reply goes as a voice note only.
    expect(tg.calls.some((c) => c.method === 'sendMessage')).toBe(false);
  });

  it('answers typed messages with text, unless the agent asks for a voice note; off means text only', async () => {
    const voice = new FakeVoice();
    const { tg, app, store, agent, channel } = await telegram(voice);
    expect(channel.config.voice).toBeUndefined();
    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: 42, type: 'private' }, text: 'hello' });
    await until(() => tg.calls.find((c) => c.method === 'sendMessage'));
    expect(tg.calls.some((c) => c.method === 'sendVoice')).toBe(false);
    const thread = store.threads(agent.id).find((t) => t.kind === 'channel')!;
    expect(store.runs({ threadId: thread.id })[0].prompt).toContain('start your final message with [voice]');

    const patched = (await (await app.request(`/api/channels/${channel.id}`, { method: 'PATCH', headers, body: JSON.stringify({ voice: 'off' }) })).json()) as Channel;
    expect(patched.config.voice).toBe('off');
    expect(patched.config.botToken).toBe('••••OKEN');
    tg.push({ from: { id: 42, first_name: 'Rami', username: 'rami' }, chat: { id: 42, type: 'private' }, voice: { file_id: 'v2', mime_type: 'audio/ogg' } });
    await until(() => tg.calls.filter((c) => c.method === 'sendMessage').length >= 2);
    expect(tg.calls.some((c) => c.method === 'sendVoice')).toBe(false);
    expect(voice.said).toEqual([]);
  });

  it('lists voices and plays samples', async () => {
    const { app } = setup();
    expect(await (await app.request('/api/voices')).json()).toMatchObject({ available: true, voices: [{ id: 'af_heart' }, { id: 'bm_george' }] });
    const sample = await app.request('/api/voices/bm_george/sample');
    expect(sample.headers.get('content-type')).toBe('audio/mpeg');
    expect(await sample.text()).toBe('ID3:bm_george');
  });
});
