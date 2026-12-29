import http from 'node:http';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type { Logger } from 'pino';
import { callsEnabled, describeCall, describeConversation, type WhatsAppCalls } from './calls.ts';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Bus } from './bus.ts';
import type { Store } from './db.ts';
import type { Computer } from './computer.ts';
import { WORKSPACE } from './computer.ts';
import type { RunManager } from './runner.ts';
import type { Scheduler } from './scheduler.ts';
import { validateCron } from './scheduler.ts';
import { agentMessagePrompt } from './prompt.ts';
import type { Agent } from '../shared/types.ts';
import type { ImageGen } from './imagegen.ts';
import type { ChannelManager } from './channels/manager.ts';
import { CHANNEL_KINDS, channelKind, type Channel, type ChannelKind } from '../shared/channels.ts';
import type { TeamManager } from './teams.ts';
import { planPrompt, renderPrompt, type StoryboardManager } from './storyboards.ts';
import { findMemory } from './memory.ts';
import { MEMORY_KINDS, type MemoryKind, type Team } from '../shared/types.ts';

interface Deps {
  store: Store;
  bus: Bus;
  runs: RunManager;
  scheduler: Scheduler;
  computer: Computer;
  imageGen?: ImageGen;
  channels?: ChannelManager;
  teams?: TeamManager;
  storyboards?: StoryboardManager;
  calls?: WhatsAppCalls;
  log: Logger;
}

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
const fail = (value: string) => ({ content: [{ type: 'text' as const, text: value }], isError: true });

/** The tools every agent gets for working with the owner and with other agents. */
export function buildDeckServer(deps: Deps, self: Agent, callerRunId: string | null) {
  const { store, bus, runs, scheduler, computer, imageGen, channels, teams, storyboards, calls, log } = deps;
  const callerRun = callerRunId ? store.getRun(callerRunId) : null;
  const server = new McpServer({ name: 'agentdeck', version: '0.1.0' });
  // Agents only see and reach peers in their own workspace.
  const findAgent = (ref: string) => {
    const agent = store.agent(ref.trim().replace(/^@/, ''));
    return agent && agent.workspaceId === self.workspaceId ? agent : null;
  };

  server.registerTool(
    'list_agents',
    { description: 'List the other agents you can message, with their roles and whether they are busy.', inputSchema: {} },
    async () => {
      const list = store.agents(self.workspaceId).map((a) => ({
        slug: a.slug,
        name: a.name,
        role: a.role,
        you: a.id === self.id,
        busy: runs.busy(a.id),
      }));
      return text(JSON.stringify(list, null, 2));
    },
  );

  server.registerTool(
    'send_message',
    {
      description:
        'Send a message to another agent. With wait=true you get their final answer back (they run in their own computer). Use it to delegate work or ask for information.',
      inputSchema: {
        to: z.string().describe('Agent slug, for example "lead-finder"'),
        message: z.string().min(1),
        wait: z.boolean().optional().describe('Wait for their answer (default false)'),
        timeout_minutes: z.number().min(1).max(120).optional(),
      },
    },
    async ({ to, message, wait, timeout_minutes }) => {
      const target = findAgent(to);
      if (!target) return fail(`No agent called "${to}". Use list_agents.`);
      if (target.id === self.id) return fail('You cannot message yourself.');
      const thread =
        store.findThread(target.id, 'agent', self.id) ?? store.createThread(target.id, `From ${self.name}`, 'agent', self.id);
      try {
        const run = runs.enqueue({
          agentId: target.id,
          threadId: thread.id,
          prompt: agentMessagePrompt(self, message, !!wait),
          display: { role: 'agent', author: self.name, content: message },
          trigger: 'agent',
          triggerRef: self.id,
          parentRunId: callerRunId,
          depth: (callerRun?.depth ?? 0) + 1,
        });
        log.info({ component: 'deck', agentId: self.id, runId: callerRunId ?? undefined, to: target.slug }, `Message to @${target.slug}`);
        if (!wait) return text(`Delivered to @${target.slug}. Run id: ${run.id}. Use get_run to check its outcome later.`);
        const done = await runs.waitFor(run.id, (timeout_minutes ?? 15) * 60_000);
        if (done.status === 'succeeded') return text(`@${target.slug} replied:\n\n${done.result ?? '(no reply text)'}`);
        if (['queued', 'running'].includes(done.status))
          return text(`@${target.slug} is still working (run ${run.id}). Check later with get_run.`);
        return fail(`@${target.slug}'s run ${done.status}: ${done.error ?? 'no details'}`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    'get_run',
    { description: 'Check the status and result of a run started with send_message.', inputSchema: { run_id: z.string() } },
    async ({ run_id }) => {
      const run = store.getRun(run_id);
      if (!run) return fail('Run not found.');
      return text(JSON.stringify({ status: run.status, result: run.result, error: run.error }, null, 2));
    },
  );

  server.registerTool(
    'notify_user',
    {
      description:
        'Send the owner a notification in AgentDeck. Use for finished results, blockers, approvals you need, and anything time-sensitive.',
      inputSchema: {
        title: z.string().min(1).max(200),
        message: z.string().min(1),
        level: z.enum(['info', 'success', 'warning', 'error']).optional(),
      },
    },
    async ({ title, message, level }) => {
      const notification = store.addNotification({
        agentId: self.id,
        level: level ?? 'info',
        title,
        body: message,
        runId: callerRunId,
      });
      bus.emit({ type: 'notification', notification });
      log.info({ component: 'deck', agentId: self.id, runId: callerRunId ?? undefined }, `Notification: ${title}`);
      return text('The owner has been notified.');
    },
  );

  server.registerTool(
    'schedule_task',
    {
      description:
        'Create a recurring task for yourself. cron uses 5 fields (minute hour day month weekday), e.g. "0 8 * * *" for 08:00 daily. The prompt is what you will be told each time it runs.',
      inputSchema: {
        name: z.string().min(1).max(120),
        cron: z.string().min(1),
        prompt: z.string().min(1),
        timezone: z.string().optional().describe('IANA timezone, e.g. "Asia/Qatar". Defaults to the server timezone.'),
      },
    },
    async ({ name, cron, prompt, timezone }) => {
      try {
        const next = validateCron(cron, timezone);
        if (!next) return fail('That cron expression never runs.');
        const schedule = store.createSchedule({ agentId: self.id, name, cron, prompt, timezone, createdBy: self.slug });
        scheduler.sync(schedule);
        return text(`Scheduled "${name}" (id ${schedule.id}). Next run: ${next.toString()}.`);
      } catch (error) {
        return fail(`Invalid schedule: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  );

  server.registerTool(
    'list_schedules',
    { description: 'List your recurring tasks.', inputSchema: {} },
    async () =>
      text(
        JSON.stringify(
          store.schedules(self.id).map((s) => ({
            id: s.id,
            name: s.name,
            cron: s.cron,
            timezone: s.timezone,
            enabled: s.enabled,
            nextRun: s.nextRunAt ? new Date(s.nextRunAt).toString() : null,
          })),
          null,
          2,
        ),
      ),
  );

  server.registerTool(
    'delete_schedule',
    { description: 'Delete one of your recurring tasks.', inputSchema: { id: z.string() } },
    async ({ id }) => {
      const schedule = store.schedule(id);
      if (!schedule || schedule.agentId !== self.id) return fail('Schedule not found.');
      scheduler.remove(id);
      store.deleteSchedule(id);
      return text(`Deleted "${schedule.name}".`);
    },
  );

  server.registerTool(
    'send_file',
    {
      description: "Copy a file from your computer into another agent's inbox.",
      inputSchema: { to: z.string(), path: z.string().describe('Path on your computer') },
    },
    async ({ to, path: file }) => {
      const target = findAgent(to);
      if (!target) return fail(`No agent called "${to}".`);
      try {
        const data = await computer.readFile(self, file);
        await computer.ensureRunning(target);
        const destination = `${WORKSPACE}/inbox/from-${self.slug}/${path.posix.basename(file)}`;
        await computer.writeFile(target, destination, data);
        return text(`Copied to @${target.slug} at ${destination}.`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  if (imageGen)
    server.registerTool(
      'generate_image',
      {
        description:
          "Generate an image with the owner's ChatGPT plan (GPT image model). Takes 30 seconds to a few minutes. The image is saved in your outbox; embed the returned markdown in your reply so the owner sees it. Give reference_images to edit a picture or keep a product, person or style consistent.",
        inputSchema: {
          prompt: z.string().min(3).max(8000).describe('What to draw: subject, setting, style, composition, colors, and any exact text to render'),
          aspect: z.enum(['square', 'portrait', 'landscape']).optional().describe('Default square'),
          file_name: z.string().max(80).optional().describe('Name for the file, without extension'),
          reference_images: z.array(z.string()).max(4).optional().describe('Paths of images on your computer to base the result on'),
        },
      },
      async ({ prompt, aspect, file_name, reference_images }) => {
        try {
          const references = [];
          for (const ref of reference_images ?? []) references.push({ name: path.posix.basename(ref), data: await computer.readFile(self, ref) });
          const image = await imageGen.generate({ prompt, aspect, references });
          const base =
            (file_name ?? prompt)
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 50) || 'image';
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
          const file = `${WORKSPACE}/outbox/images/${base}-${stamp}.${image.ext}`;
          await computer.writeFile(self, file, image.data);
          log.info({ component: 'imagegen', agentId: self.id, runId: callerRunId, file, seconds: image.seconds }, 'Image saved for agent');
          return text(
            `Image saved to ${file} (${Math.round(image.data.length / 1024)} KB, ${image.seconds}s). Look at it with the Read tool to check it. To show it to the owner, put this line in your reply:\n![${prompt.slice(0, 60).replace(/[\[\]\n]/g, ' ')}](${file})`,
          );
        } catch (error) {
          return fail(`Image generation failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    );

  if (channels) {
    const kinds = CHANNEL_KINDS.map((k) => k.kind) as [ChannelKind, ...ChannelKind[]];
    // What an agent may see of its channels: never the webhook key or secrets.
    const describe = (c: Channel) => {
      const { key: _key, ...config } = c.config;
      return {
        id: c.id,
        kind: c.kind,
        name: c.name,
        enabled: c.enabled,
        state: c.state,
        detail: c.detail,
        account: c.account,
        auto_reply: c.autoReply,
        allow_all: c.allowAll,
        allow_from: c.allowFrom,
        waiting_senders: c.pending.map((p) => ({ id: p.id, name: p.name, preview: p.preview })),
        config,
        webhook_path: c.hookPath,
      };
    };
    const mine = (id: string) => {
      const c = channels.get(id);
      return c && c.agentId === self.id ? c : null;
    };
    const waitForQr = async (id: string) => {
      for (let i = 0; i < 40; i++) {
        const c = channels.get(id);
        if (!c || c.qr || c.state === 'connected' || c.state === 'error') return c;
        await new Promise((r) => setTimeout(r, 500));
      }
      return channels.get(id);
    };
    const qrNote = async (c: Channel | null) => {
      if (!c?.qr) return '';
      const file = `${WORKSPACE}/outbox/channels/${c.kind}-${c.id.slice(0, 8)}-qr.png`;
      await computer.writeFile(self, file, Buffer.from(c.qr.split(',')[1], 'base64'));
      return `\n\nThe owner must scan this QR code with WhatsApp → Settings → Linked devices → Link a device (it refreshes every ~20 s; the live one is in AgentDeck → ${self.name} → Channels). Show it in your reply:\n![WhatsApp QR code](${file})`;
    };

    server.registerTool(
      'create_channel',
      {
        description: `Set up an instant trigger: AgentDeck keeps a live connection to a messaging app or mailbox and wakes you the moment a message arrives, then (with auto_reply) sends your final message back to the sender. Kinds: ${CHANNEL_KINDS.map((k) => `${k.kind} (${k.transport}; config: ${k.fields.map((f) => f.key + (f.required ? '*' : '')).join(', ') || 'none'})`).join('; ')}. Only senders in allow_from reach you; others wait for the owner's approval. Put the owner's own id there (Telegram user id or @username, phone with country code, email address). Never put secrets in your replies.`,
        inputSchema: {
          kind: z.enum(kinds),
          name: z.string().min(1).max(80).describe('A short name, e.g. "Owner WhatsApp"'),
          config: z.record(z.string(), z.string()).optional().describe('Connection settings for this kind (tokens, addresses)'),
          allow_from: z.array(z.string()).max(200).optional().describe('Senders allowed to wake you'),
          allow_all: z.boolean().optional().describe('Accept anyone (public bots). Default false.'),
          auto_reply: z.boolean().optional().describe('Send your final message back automatically. Default true.'),
        },
      },
      async ({ kind, name, config, allow_from, allow_all, auto_reply }) => {
        const info = channelKind(kind);
        const clean: Record<string, string> = {};
        for (const field of info.fields) if (config?.[field.key]?.trim()) clean[field.key] = config[field.key].trim();
        const missing = info.fields.filter((f) => f.required && !clean[f.key]).map((f) => f.key);
        if (missing.length) return fail(`Missing config for ${info.label}: ${missing.join(', ')}. ${info.setup}`);
        const record = store.createChannel({
          agentId: self.id,
          kind,
          name,
          config: clean,
          allowFrom: allow_from ?? [],
          allowAll: allow_all ?? false,
          autoReply: auto_reply ?? true,
          createdBy: self.slug,
        });
        await channels.start(record.id);
        const c = kind === 'whatsapp' ? await waitForQr(record.id) : await new Promise<Channel | null>((r) => setTimeout(() => r(channels.get(record.id)), 1500));
        log.info({ component: 'deck', agentId: self.id, channelId: record.id }, `Agent created ${info.label} channel "${name}"`);
        const extra = ['webhook', 'messenger', 'instagram'].includes(kind)
          ? `\n\nThe webhook URL and key are shown to the owner in AgentDeck → ${self.name} → Channels; ask them to configure the caller there.`
          : '';
        return text(`Channel created.\n${JSON.stringify(c ? describe(c) : { id: record.id }, null, 2)}${await qrNote(c)}${extra}`);
      },
    );

    server.registerTool(
      'list_channels',
      { description: 'List your message triggers (channels), their connection state and senders waiting for approval.', inputSchema: {} },
      async () => text(JSON.stringify(channels.list(self.id).map(describe), null, 2)),
    );

    server.registerTool(
      'update_channel',
      {
        description: 'Change one of your channels: allow senders, turn it on or off, switch auto-reply. Only allow senders the owner told you to.',
        inputSchema: {
          id: z.string(),
          allow_from: z.array(z.string()).max(200).optional().describe('Replaces the whole allow list'),
          allow_all: z.boolean().optional(),
          auto_reply: z.boolean().optional(),
          enabled: z.boolean().optional(),
          name: z.string().min(1).max(80).optional(),
        },
      },
      async ({ id, allow_from, allow_all, auto_reply, enabled, name }) => {
        const c = mine(id);
        if (!c) return fail('Channel not found. Use list_channels.');
        const record = store.channel(id)!;
        store.updateChannel(id, {
          ...(allow_from ? { allowFrom: allow_from, pending: record.pending.filter((p) => !allow_from.includes(p.id)) } : {}),
          ...(allow_all !== undefined ? { allowAll: allow_all } : {}),
          ...(auto_reply !== undefined ? { autoReply: auto_reply } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(name ? { name } : {}),
        });
        if (enabled !== undefined) await (enabled ? channels.start(id) : channels.stop(id));
        bus.emit({ type: 'channel', channel: channels.get(id)! });
        const updated = enabled ? await waitForQr(id) : channels.get(id);
        return text(`Updated.\n${JSON.stringify(describe(updated!), null, 2)}${await qrNote(updated)}`);
      },
    );

    server.registerTool(
      'delete_channel',
      { description: 'Delete one of your channels (WhatsApp is unlinked).', inputSchema: { id: z.string() } },
      async ({ id }) => {
        const c = mine(id);
        if (!c) return fail('Channel not found.');
        await channels.remove(id);
        return text(`Deleted "${c.name}".`);
      },
    );

    if (channels.canUpdate(callerRunId))
      server.registerTool(
        'send_update',
        {
          description:
            'Send a message right now to the person whose chat message you are answering, while you keep working. Use it first, before long work, to say what you understood and that you are starting; then for milestones, blockers and questions. Your final message is still sent as the reply.',
          inputSchema: {
            text: z.string().min(1).max(4000),
            files: z.array(z.string()).max(5).optional().describe('Paths on your computer to send with it'),
          },
        },
        async ({ text: body, files }) => {
          try {
            const attachments = [];
            for (const file of files ?? []) attachments.push({ name: path.posix.basename(file), data: await computer.readFile(self, file) });
            const n = await channels.update(callerRunId!, body, attachments);
            return text(`Sent (update ${n}). Keep working; your final message is the reply.`);
          } catch (error) {
            return fail(`Not sent: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
      );

    server.registerTool(
      'channel_send',
      {
        description:
          'Send a message (and optional files from your computer) on one of your channels: to a Telegram chat id, WhatsApp JID or phone number, email address, or Meta sender id. Use it to answer later, send progress, or reach the owner when you were not triggered by them. Only message people the owner approved.',
        inputSchema: {
          channel: z.string().describe('Channel id from list_channels'),
          to: z.string().describe('Conversation id; the trigger message tells you which one'),
          text: z.string().min(1).max(20_000),
          files: z.array(z.string()).max(10).optional().describe('Paths on your computer'),
        },
      },
      async ({ channel, to, text: body, files }) => {
        const c = mine(channel);
        if (!c) return fail('Channel not found. Use list_channels.');
        let target = to.trim();
        if (c.kind === 'whatsapp' && /^\+?[\d\s()-]{6,}$/.test(target)) target = `${target.replace(/\D/g, '')}@s.whatsapp.net`;
        try {
          const attachments = [];
          for (const file of files ?? []) attachments.push({ name: path.posix.basename(file), data: await computer.readFile(self, file) });
          await channels.send(c.id, target, body, attachments);
          return text(`Sent to ${target} on ${channelKind(c.kind).label}.`);
        } catch (error) {
          return fail(`Not sent: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    );
  }

  // ---- WhatsApp calls (WhatsApp Web on this agent's computer) ----
  if (calls && callsEnabled(store, self))
    server.registerTool(
      'whatsapp_call',
      {
        description:
          'Place a WhatsApp voice call from your computer\'s WhatsApp Web: your message is spoken aloud in your voice, then you hear their answer (transcribed for you) and the call ends. Takes up to two minutes. Only call people the owner told you to call, or who expect your call; never call strangers, and never call repeatedly. Keep the message under 60 words and say who you are calling for. You cannot hold a back-and-forth conversation yet: ask one clear question if you need an answer.',
        inputSchema: {
          to: z.string().min(7).max(30).describe('Phone number in international format, e.g. +31612345678'),
          message: z.string().min(3).max(1200).describe('What to say, written as you would say it'),
          language: z.string().regex(/^[a-z]{2}$/).optional().describe('Language code of the message, e.g. en, ar, nl. Default: guessed'),
          listen_seconds: z.number().int().min(5).max(120).optional().describe('How long to listen for their answer (default 30)'),
        },
      },
      async ({ to, message, language, listen_seconds }) => {
        try {
          const result = await calls.call(self, { to, message, language, listenSeconds: listen_seconds });
          return text(describeCall(to, result));
        } catch (error) {
          return fail(`The call did not happen: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    );

  if (calls && callsEnabled(store, self))
    server.registerTool(
      'whatsapp_conversation',
      {
        description:
          'Call someone on WhatsApp and hold a real two-way conversation to reach a goal (confirm a time, ask a question, book something). A fast voice assistant speaks for you in your voice and listens; you get the summary and full transcript when the call ends. Takes as long as the call (up to max_minutes). Only call people the owner told you to call or who expect your call. Put everything the call needs to know in goal and context: during the call it cannot look anything else up.',
        inputSchema: {
          to: z.string().min(7).max(30).describe('Phone number in international format, e.g. +31612345678'),
          goal: z.string().min(5).max(1000).describe('What the call must achieve, and what to do if they say no'),
          context: z.string().max(3000).optional().describe('Facts the call may use: names, dates, options, limits'),
          language: z.string().regex(/^[a-z]{2}$/).optional().describe('Language to start in, e.g. en, ar, nl (it switches to theirs)'),
          max_minutes: z.number().int().min(1).max(20).optional().describe('Hang up after this long (default 5)'),
        },
      },
      async ({ to, goal, context, language, max_minutes }) => {
        try {
          const result = await calls.converse(self, { to, goal, context, language, maxMinutes: max_minutes });
          return text(describeConversation(to, result));
        } catch (error) {
          return fail(`The call did not happen: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    );

  // ---- memory ----
  const kinds = MEMORY_KINDS.map((k) => k.kind) as [MemoryKind, ...MemoryKind[]];
  const showMemory = (m: { id: string; kind: string; content: string; agentId: string | null; pinned: boolean }) =>
    `[${m.id.slice(0, 8)}] (${m.kind}${m.agentId === null ? ', shared' : ''}${m.pinned ? ', pinned' : ''}) ${m.content}`;
  const SECRET = /(sk-[a-z0-9_-]{16,}|ghp_[a-z0-9]{20,}|xox[abp]-[a-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:\d[ -]?){13,19}\b)/i;

  server.registerTool(
    'remember',
    {
      description:
        'Save one thing you learned so you know it in every future conversation: a preference or correction from the owner, a fact about a person, account, project or deadline, a way of doing a task that works, or how the owner writes. One short, self-contained sentence per memory. Scope "shared" makes every agent know it (use it for facts about the owner); "mine" keeps it to you.',
      inputSchema: {
        content: z.string().min(3).max(1000),
        kind: z.enum(kinds).optional().describe(MEMORY_KINDS.map((k) => `${k.kind}: ${k.hint}`).join('; ')),
        scope: z.enum(['mine', 'shared']).optional().describe('Default "mine"'),
        pinned: z.boolean().optional().describe('Always in your prompt, for rules that must never be forgotten'),
      },
    },
    async ({ content, kind, scope, pinned }) => {
      if (SECRET.test(content)) return fail('That looks like a secret (token, key or card number). Do not store secrets in memory.');
      const memory = store.addMemory({
        agentId: scope === 'shared' ? null : self.id,
        workspaceId: self.workspaceId,
        kind: kind ?? 'fact',
        content,
        pinned,
        createdBy: self.slug,
        source: callerRunId,
      });
      bus.emit({ type: 'memory', memory });
      log.info({ component: 'memory', agentId: self.id, runId: callerRunId ?? undefined, memoryId: memory.id }, `Remembered: ${content.slice(0, 80)}`);
      return text(`Remembered ${showMemory(memory)}`);
    },
  );

  server.registerTool(
    'recall',
    {
      description: 'Search your memory (yours and the shared one) by keywords. Returns the best matches with their ids.',
      inputSchema: { query: z.string().min(1).max(500), limit: z.number().int().min(1).max(50).optional() },
    },
    async ({ query, limit }) => {
      const found = store.memories({ agentId: self.id, scope: 'visible', q: query, limit: limit ?? 15 });
      if (found.length) store.touchMemories(found.map((m) => m.id));
      return text(found.length ? found.map(showMemory).join('\n') : 'Nothing in memory matches that.');
    },
  );

  server.registerTool(
    'update_memory',
    {
      description: 'Correct or change a memory (yours or a shared one) by its id from your prompt or recall.',
      inputSchema: {
        id: z.string().min(6),
        content: z.string().min(3).max(1000).optional(),
        kind: z.enum(kinds).optional(),
        pinned: z.boolean().optional(),
      },
    },
    async ({ id, content, kind, pinned }) => {
      const memory = findMemory(store, self, id);
      if (!memory) return fail('No memory with that id that you can change.');
      if (content && SECRET.test(content)) return fail('That looks like a secret. Do not store secrets in memory.');
      const updated = store.updateMemory(memory.id, { ...(content ? { content } : {}), ...(kind ? { kind } : {}), ...(pinned !== undefined ? { pinned } : {}) });
      bus.emit({ type: 'memory', memory: updated });
      return text(`Updated ${showMemory(updated)}`);
    },
  );

  server.registerTool(
    'forget',
    { description: 'Delete a memory that is wrong or no longer true.', inputSchema: { id: z.string().min(6) } },
    async ({ id }) => {
      const memory = findMemory(store, self, id);
      if (!memory) return fail('No memory with that id that you can delete.');
      store.deleteMemory(memory.id);
      bus.emit({ type: 'memory_deleted', memoryId: memory.id });
      return text(`Forgot: ${memory.content}`);
    },
  );

  // ---- teams ----
  if (teams) {
    const myTeams = () => store.teamsOf(self.id);
    const pickTeam = (ref?: string): Team | string => {
      const mine = myTeams();
      if (ref) {
        const team = mine.find((t) => t.id === ref || t.id.startsWith(ref) || t.name.toLowerCase() === ref.toLowerCase());
        return team ?? `You are not in a team called "${ref}". Your teams: ${mine.map((t) => t.name).join(', ') || 'none'}.`;
      }
      if (mine.length === 1) return mine[0];
      return mine.length ? `Say which team: ${mine.map((t) => `"${t.name}"`).join(', ')}.` : 'You are not in any team.';
    };
    const slugOf = (id: string) => store.agent(id)?.slug ?? id;

    server.registerTool(
      'list_teams',
      { description: 'Your teams: goal, lead, members with roles, and open tasks.', inputSchema: {} },
      async () =>
        text(
          JSON.stringify(
            myTeams().map((t) => ({
              id: t.id,
              name: t.name,
              goal: t.goal,
              lead: slugOf(t.leadId),
              you_lead: t.leadId === self.id,
              members: t.memberIds.map((id) => {
                const a = store.agent(id);
                return { slug: a?.slug, name: a?.name, role: a?.role, busy: a ? runs.busy(a.id) : false };
              }),
              open_tasks: store.tasks({ teamId: t.id, status: 'open,working', limit: 30 }).map((k) => ({ id: k.id.slice(0, 8), title: k.title, to: slugOf(k.assigneeId), status: k.status })),
            })),
            null,
            2,
          ),
        ),
    );

    server.registerTool(
      'team_post',
      {
        description: 'Write in a team room. The owner and all members see it; members you @mention (or @team for everyone) are woken to respond.',
        inputSchema: { message: z.string().min(1).max(20_000), team: z.string().optional().describe('Team name or id; optional if you are in one team') },
      },
      async ({ message, team }) => {
        const picked = pickTeam(team);
        if (typeof picked === 'string') return fail(picked);
        try {
          const { woke } = teams.post(picked.id, { kind: 'agent', agent: self, runId: callerRunId }, message);
          return text(`Posted in "${picked.name}".${woke.length ? ` Woke ${woke.map((w) => `@${w}`).join(', ')}.` : ''}`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    );

    server.registerTool(
      'delegate_task',
      {
        description:
          'Hand a task to another agent. It works on it in its own computer; when it finishes, the result comes back to you automatically as a new message so you can continue (or set wait=true to block until it is done). Write a complete brief: goal, inputs, constraints, and what to return.',
        inputSchema: {
          to: z.string().describe('Agent slug'),
          title: z.string().min(3).max(200),
          brief: z.string().min(3).max(20_000),
          team: z.string().optional().describe('Team name or id; defaults to a team you share with them'),
          wait: z.boolean().optional(),
          timeout_minutes: z.number().min(1).max(120).optional(),
        },
      },
      async ({ to, title, brief, team, wait, timeout_minutes }) => {
        const assignee = findAgent(to);
        if (!assignee) return fail(`No agent called "${to}". Use list_agents.`);
        let picked: Team | null = null;
        if (team) {
          const found = pickTeam(team);
          if (typeof found === 'string') return fail(found);
          picked = found;
        } else picked = myTeams().find((t) => t.memberIds.includes(assignee.id)) ?? null;
        if (picked && !picked.memberIds.includes(assignee.id)) return fail(`@${assignee.slug} is not in "${picked.name}".`);
        try {
          const { task, run } = teams.delegate({ team: picked, from: self, fromRunId: callerRunId, assignee, title, brief, wait });
          if (!wait) return text(`Task ${task.id.slice(0, 8)} sent to @${assignee.slug}${picked ? ` in "${picked.name}"` : ''}. Its result will come back to you as a new message; finish your current reply now.`);
          const done = await runs.waitFor(run.id, (timeout_minutes ?? 20) * 60_000);
          if (['queued', 'running'].includes(done.status)) {
            teams.release(task.id);
            return text(`@${assignee.slug} is still working on task ${task.id.slice(0, 8)}. The result will come back to you as a message.`);
          }
          const final = store.task(task.id)!;
          return final.status === 'done' ? text(`@${assignee.slug} finished "${title}":\n\n${final.result ?? ''}`) : fail(`Task ${final.status}: ${final.result ?? 'no details'}`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    );

    server.registerTool(
      'list_tasks',
      {
        description: 'Tasks in your teams (or assigned to you): who has them and their status.',
        inputSchema: { team: z.string().optional(), status: z.enum(['open', 'working', 'done', 'failed', 'cancelled', 'active']).optional() },
      },
      async ({ team, status }) => {
        let list;
        const statusFilter = status === 'active' ? 'open,working' : status;
        if (team) {
          const picked = pickTeam(team);
          if (typeof picked === 'string') return fail(picked);
          list = store.tasks({ teamId: picked.id, status: statusFilter });
        } else {
          const ids = new Set(myTeams().map((t) => t.id));
          list = store.tasks({ status: statusFilter, limit: 500 }).filter((k) => (k.teamId && ids.has(k.teamId)) || k.assigneeId === self.id || k.fromId === self.id);
        }
        return text(
          JSON.stringify(
            list.slice(0, 60).map((k) => ({ id: k.id.slice(0, 8), title: k.title, from: k.fromName, to: slugOf(k.assigneeId), status: k.status, result: k.result?.slice(0, 400) ?? null })),
            null,
            2,
          ),
        );
      },
    );

    server.registerTool(
      'create_team',
      {
        description: 'Form a team that you lead, with a shared room and task board the owner can watch. Only do this when the owner asks for it.',
        inputSchema: { name: z.string().min(2).max(80), goal: z.string().max(2000).optional(), members: z.array(z.string()).min(1).max(20).describe('Agent slugs') },
      },
      async ({ name, goal, members }) => {
        const ids = [];
        for (const ref of members) {
          const a = findAgent(ref);
          if (!a) return fail(`No agent called "${ref}".`);
          ids.push(a.id);
        }
        const team = store.createTeam({ name, goal, leadId: self.id, memberIds: [self.id, ...ids] });
        bus.emit({ type: 'team', team });
        return text(`Team "${team.name}" created (id ${team.id}). Members: ${team.memberIds.map(slugOf).map((s) => `@${s}`).join(', ')}.`);
      },
    );
  }

  if (storyboards && self.storyboardEnabled) {
    const boards = storyboards;
    const guard = async <T>(fn: () => Promise<T> | T) => {
      try {
        return await fn();
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error)) as never;
      }
    };
    /** A media id in the storyboard, or a file on your computer that is brought in first. */
    const mediaRef = async (boardId: string, ref: string) => {
      const board = boards.getFor(self, boardId);
      const known = board.media.find((m) => m.id === ref || m.id.startsWith(ref) || m.name === ref);
      if (known && !ref.startsWith('/') && !ref.startsWith('~')) return known.id;
      const file = ref.startsWith('~') ? ref.replace(/^~/, '/home/agent') : ref.startsWith('/') ? ref : path.posix.join(WORKSPACE, ref);
      return (await boards.importFromAgent(self, boardId, file)).id;
    };
    const sceneFields = {
      title: z.string().max(120).optional(),
      prompt: z.string().optional().describe('What happens in the shot and how it should look'),
      raw_shot: z.string().optional().describe('The raw footage: a media id from this storyboard, or a video path on your computer (it is brought in). Empty string removes it.'),
      trim_in: z.number().min(0).optional().describe('Seconds into the raw shot where the scene starts'),
      trim_out: z.number().min(0).nullable().optional().describe('Seconds into the raw shot where it ends (null = the end)'),
      reference_images: z.array(z.string()).max(12).optional().describe('Media ids or image paths on your computer; replaces the list'),
      duration: z.number().min(0.5).max(120).optional().describe('Length in seconds when there is no raw shot'),
      transition: z.enum(['cut', 'fade', 'dissolve']).optional().describe('How this scene meets the next'),
      sound: z.number().min(0).max(2).optional().describe("Level of the scene's own sound (generated clip, else raw shot): 0 mute, 1 as recorded, up to 2"),
      model: z.string().nullable().optional().describe('Higgsfield model id for this scene (e.g. seedance_2_5, kling4_0, veo3_1, wan3_0; HIGGSFIELD_MCP_MODELS_EXPLORE lists them). Empty or null = the storyboard default.'),
      model_options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('Settings for that model, e.g. {"resolution": "1080p", "generate_audio": true}; replaces the scene\'s settings'),
    };
    type SceneArgs = { title?: string; prompt?: string; raw_shot?: string; trim_in?: number; trim_out?: number | null; reference_images?: string[]; duration?: number; transition?: 'cut' | 'fade' | 'dissolve'; sound?: number; model?: string | null; model_options?: Record<string, string | number | boolean> };
    const sceneInput = async (boardId: string, a: SceneArgs) => ({
      title: a.title,
      prompt: a.prompt,
      shotId: a.raw_shot === undefined ? undefined : a.raw_shot === '' ? null : await mediaRef(boardId, a.raw_shot),
      trimIn: a.trim_in,
      trimOut: a.trim_out,
      refIds: a.reference_images ? await Promise.all(a.reference_images.map((r) => mediaRef(boardId, r))) : undefined,
      duration: a.duration,
      transition: a.transition,
      sound: a.sound,
      model: a.model === '' ? null : a.model,
      modelOptions: a.model_options,
    });
    const summary = (id: string) => JSON.stringify(boards.agentView(self, boards.getFor(self, id)), null, 2);

    server.registerTool(
      'list_storyboards',
      { description: 'List your storyboards (video projects the owner sees as a timeline in the Storyboard tab).', inputSchema: {} },
      async () =>
        text(
          JSON.stringify(
            boards.list(self.id).map((b) => ({ id: b.id, title: b.title, aspect: b.aspect, scenes: b.scenes.length, status: b.status, final: b.final })),
            null,
            2,
          ),
        ),
    );
    server.registerTool(
      'get_storyboard',
      {
        description:
          'Read a storyboard: every scene in timeline order with its prompt, raw shot (with the part to use), reference images, start time, length, status and output, plus all media. Paths are where the files will be on your computer after sync_storyboard.',
        inputSchema: { storyboard_id: z.string() },
      },
      async ({ storyboard_id }) => guard(() => text(summary(storyboard_id))),
    );
    server.registerTool(
      'create_storyboard',
      {
        description: 'Create a storyboard the owner can see and edit on the timeline. Add scenes with add_scene.',
        inputSchema: {
          title: z.string().min(1).max(120),
          aspect: z.enum(['16:9', '9:16', '1:1', '4:5']).optional(),
          brief: z.string().max(8000).optional().describe('The look and feel that runs through every scene'),
        },
      },
      async ({ title, aspect, brief }) =>
        guard(() => {
          const board = boards.create(self, { title, aspect, brief, scenes: [] });
          return text(`Storyboard "${board.title}" created (id ${board.id}). It is empty; add scenes with add_scene.`);
        }),
    );
    server.registerTool(
      'update_storyboard',
      {
        description: 'Change a storyboard\'s title, aspect ratio, brief, default model or music.',
        inputSchema: {
          storyboard_id: z.string(),
          title: z.string().max(120).optional(),
          aspect: z.enum(['16:9', '9:16', '1:1', '4:5']).optional(),
          brief: z.string().max(8000).optional(),
          music: z.string().optional().describe('Shortcut: replaces the whole audio track with this one music file from 0 s (media id or audio path); empty string clears the audio track. Use add_audio for more control.'),
          default_model: z.string().nullable().optional().describe('Higgsfield model id scenes use unless they pick their own; empty or null = Seedance 2.5'),
        },
      },
      async ({ storyboard_id, title, aspect, brief, music, default_model }) =>
        guard(async () => {
          const musicId = music === undefined ? undefined : music === '' ? null : await mediaRef(storyboard_id, music);
          boards.update(boards.getFor(self, storyboard_id).id, { title, aspect, brief, musicId, model: default_model === '' ? null : default_model });
          return text('Storyboard updated.');
        }),
    );
    server.registerTool(
      'add_scene',
      { description: 'Add a scene to a storyboard.', inputSchema: { storyboard_id: z.string(), position: z.number().int().min(1).optional().describe('1 = first; default last'), ...sceneFields } },
      async ({ storyboard_id, position, ...a }) =>
        guard(async () => {
          boards.getFor(self, storyboard_id);
          const scene = boards.addScene(storyboard_id, await sceneInput(storyboard_id, a), position === undefined ? undefined : position - 1);
          return text(`Scene added (id ${scene.id}).`);
        }),
    );
    server.registerTool(
      'edit_scene',
      { description: 'Change a scene: prompt, raw shot, trim, reference images, length, transition, sound, model or model settings. Only the fields you pass change.', inputSchema: { storyboard_id: z.string(), scene_id: z.string(), ...sceneFields } },
      async ({ storyboard_id, scene_id, ...a }) =>
        guard(async () => {
          boards.getFor(self, storyboard_id);
          boards.editScene(storyboard_id, scene_id, await sceneInput(storyboard_id, a));
          return text('Scene updated.');
        }),
    );
    server.registerTool(
      'move_scene',
      { description: 'Move a scene to another place on the timeline.', inputSchema: { storyboard_id: z.string(), scene_id: z.string(), position: z.number().int().min(1).describe('1 = first') } },
      async ({ storyboard_id, scene_id, position }) =>
        guard(() => {
          boards.getFor(self, storyboard_id);
          boards.moveScene(storyboard_id, scene_id, position - 1);
          return text('Scene moved.');
        }),
    );
    server.registerTool(
      'remove_scene',
      { description: 'Remove a scene from the timeline. Its media stays in the storyboard.', inputSchema: { storyboard_id: z.string(), scene_id: z.string() } },
      async ({ storyboard_id, scene_id }) =>
        guard(() => {
          boards.getFor(self, storyboard_id);
          boards.removeScene(storyboard_id, scene_id);
          return text('Scene removed.');
        }),
    );
    const audioFields = {
      start: z.number().min(0).optional().describe('Where it starts on the timeline, in seconds (default 0)'),
      trim_in: z.number().min(0).optional().describe('Seconds into the audio file to start from'),
      length: z.number().min(0.1).nullable().optional().describe('How long it plays (null = to the end of the file or the video)'),
      volume: z.number().min(0).max(2).optional().describe('0 silent, 1 as recorded, up to 2'),
      fade_in: z.number().min(0).max(30).optional(),
      fade_out: z.number().min(0).max(30).optional(),
    };
    server.registerTool(
      'add_audio',
      {
        description: 'Lay audio (music, voice-over, a sound effect) on the storyboard timeline under the scenes. Several clips can overlap; they are mixed with the scenes\' own sound when the video is exported.',
        inputSchema: { storyboard_id: z.string(), audio: z.string().describe('A media id from this storyboard, or an audio file on your computer (it is brought in)'), ...audioFields },
      },
      async ({ storyboard_id, audio, start, trim_in, length, volume, fade_in, fade_out }) =>
        guard(async () => {
          boards.getFor(self, storyboard_id);
          const mediaId = await mediaRef(storyboard_id, audio);
          const clip = boards.addAudio(storyboard_id, { mediaId, start, trimIn: trim_in, length, volume, fadeIn: fade_in, fadeOut: fade_out });
          return text(`Audio clip added (id ${clip.id}).`);
        }),
    );
    server.registerTool(
      'edit_audio',
      { description: 'Change an audio clip on the timeline: start, trim, length, volume or fades. Only the fields you pass change.', inputSchema: { storyboard_id: z.string(), audio_id: z.string(), ...audioFields } },
      async ({ storyboard_id, audio_id, start, trim_in, length, volume, fade_in, fade_out }) =>
        guard(() => {
          boards.getFor(self, storyboard_id);
          boards.editAudio(storyboard_id, audio_id, { start, trimIn: trim_in, length, volume, fadeIn: fade_in, fadeOut: fade_out });
          return text('Audio clip updated.');
        }),
    );
    server.registerTool(
      'remove_audio',
      { description: 'Take an audio clip off the timeline. The file stays in the storyboard.', inputSchema: { storyboard_id: z.string(), audio_id: z.string() } },
      async ({ storyboard_id, audio_id }) =>
        guard(() => {
          boards.getFor(self, storyboard_id);
          boards.removeAudio(storyboard_id, audio_id);
          return text('Audio clip removed.');
        }),
    );
    server.registerTool(
      'export_storyboard',
      {
        description:
          'Cut the final video now with the clips that exist: every scene (generated clip, else trimmed raw shot), the scenes\' sound, the audio track and the transitions. Free (no generation). The owner sees progress on the timeline; the result is reported automatically.',
        inputSchema: { storyboard_id: z.string() },
      },
      async ({ storyboard_id }) =>
        guard(async () => {
          const { done } = await boards.export(self, storyboard_id);
          await done;
          const board = boards.get(storyboard_id)!;
          if (board.note?.startsWith('Export failed')) return fail(board.note);
          return text(`Exported to ${board.final}. Show it with ![${board.title}](${board.final}).`);
        }),
    );
    server.registerTool(
      'add_storyboard_media',
      {
        description:
          'Bring a file from your computer into a storyboard (footage, a reference image, a generated clip, music) so the owner sees it and it can be used in scenes. Images get a public_url when AgentDeck has a public address, for services that fetch images by link.',
        inputSchema: { storyboard_id: z.string(), path: z.string() },
      },
      async ({ storyboard_id, path: file }) =>
        guard(async () => {
          const board = boards.getFor(self, storyboard_id);
          const id = await mediaRef(board.id, file.startsWith('/') || file.startsWith('~') ? file : path.posix.join(WORKSPACE, file));
          const fresh = boards.get(board.id)!;
          const media = fresh.media.find((m) => m.id === id)!;
          return text(JSON.stringify({ id, name: media.name, kind: media.kind, duration: media.duration, public_url: boards.publicUrl(fresh, media) }));
        }),
    );
    server.registerTool(
      'storyboard_publish_file',
      {
        description:
          'Get a public link to an image (for example a key frame you extracted from the raw shot) for a service that only fetches images by link (the older "higgsfield" toolkit; Higgsfield MCP uploads files directly and does not need this). The link only works for that one file. Fails when no public address is set in AgentDeck Settings.',
        inputSchema: { storyboard_id: z.string(), path: z.string().describe('An image on your computer, or a media id already in the storyboard') },
      },
      async ({ storyboard_id, path: ref }) =>
        guard(async () => {
          const board = boards.getFor(self, storyboard_id);
          const id = await mediaRef(board.id, ref);
          const fresh = boards.get(board.id)!;
          const url = boards.publicUrl(fresh, fresh.media.find((m) => m.id === id)!);
          if (!url) return fail('AgentDeck has no public address (Settings → Public URL), so files cannot be shared by link. Tell the owner.');
          return text(url);
        }),
    );
    server.registerTool(
      'sync_storyboard',
      {
        description: 'Copy a storyboard\'s files to your computer and write its storyboard.json. Do this before working with the files.',
        inputSchema: { storyboard_id: z.string() },
      },
      async ({ storyboard_id }) =>
        guard(async () => {
          const view = await boards.sync(self, boards.getFor(self, storyboard_id));
          return text(`Synced to ${view.folder} (storyboard.json, media/, scenes/).`);
        }),
    );
    server.registerTool(
      'render_storyboard',
      {
        description:
          'Render a storyboard yourself, in this run: copies the files to your computer, marks the scenes as queued on the timeline and returns step-by-step instructions. Spends Higgsfield credits, so only when the owner asked for it.',
        inputSchema: {
          storyboard_id: z.string(),
          scene_ids: z.array(z.string()).optional().describe('Default: every scene'),
          assemble: z.boolean().optional().describe('Cut the final video afterwards (default true when rendering every scene)'),
          plan_only: z.boolean().optional().describe('Only study the scenes and write their Higgsfield prompts with storyboard_scene_plan; no generation, no credits'),
        },
      },
      async ({ storyboard_id, scene_ids, assemble, plan_only }) =>
        guard(async () => {
          const board = boards.getFor(self, storyboard_id);
          const ids = scene_ids?.length ? scene_ids : board.scenes.map((s) => s.id);
          if (plan_only) return text(planPrompt(await boards.sync(self, board, ids, 'plan'), ids));
          const view = await boards.sync(self, board, ids);
          const fresh = boards.get(board.id)!;
          for (const scene of fresh.scenes) if (ids.includes(scene.id)) boards.sceneResult(board.id, scene.id, { status: 'queued', note: null });
          if (callerRunId) store.saveStoryboard({ ...boards.get(board.id)!, runId: callerRunId, status: 'rendering', updatedAt: Date.now() });
          bus.emit({ type: 'storyboard', storyboard: boards.get(board.id)! });
          return text(renderPrompt(view, ids, assemble ?? !scene_ids?.length));
        }),
    );
    server.registerTool(
      'storyboard_scene_status',
      {
        description: 'Report a scene\'s render progress so the owner sees it on the timeline: "rendering" when you start, "done" with the clip path, or "failed" with a reason.',
        inputSchema: {
          storyboard_id: z.string(),
          scene_id: z.string(),
          status: z.enum(['rendering', 'done', 'failed', 'draft']),
          output_path: z.string().optional().describe('The generated clip on your computer (with "done")'),
          note: z.string().max(2000).optional(),
        },
      },
      async ({ storyboard_id, scene_id, status, output_path, note }) =>
        guard(async () => {
          boards.getFor(self, storyboard_id);
          if (status === 'done') {
            if (!output_path) return fail('Pass output_path with status "done".');
            if ((await computer.exec(self, ['test', '-s', output_path])).code !== 0) return fail(`${output_path} does not exist on your computer.`);
          }
          boards.sceneResult(storyboard_id, scene_id, { status, output: output_path, note: note ?? null });
          return text(`Scene marked ${status}.`);
        }),
    );
    server.registerTool(
      'storyboard_scene_plan',
      {
        description:
          'Record your plan for a scene after studying its footage, reference images and prompt: the exact prompt you will send to Higgsfield, the model and its settings, and notes for the owner (what you saw, what the prompt keeps and changes, why these settings, risks). The owner sees it in the Storyboard tab and can edit it before rendering.',
        inputSchema: {
          storyboard_id: z.string(),
          scene_id: z.string(),
          prompt: z.string().min(1).describe('The prompt to send to Higgsfield, as you will send it'),
          model: z.string().optional().describe("Higgsfield model id (default: the scene's model)"),
          model_options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('The parameters to send, including the owner\'s picks'),
          notes: z.string().max(6000).optional().describe('For the owner: what you saw, what changes and stays, why these settings, risks'),
        },
      },
      async ({ storyboard_id, scene_id, prompt, model, model_options, notes }) =>
        guard(async () => {
          boards.getFor(self, storyboard_id);
          const plan = boards.planScene(storyboard_id, scene_id, { prompt, model, options: model_options, notes });
          return text(`Plan saved for the scene (${plan.model}, ${plan.prompt.split(/\s+/).length} words).`);
        }),
    );
    server.registerTool(
      'storyboard_final',
      {
        description: 'Report the finished video so the owner can watch and download it from the Storyboard tab.',
        inputSchema: { storyboard_id: z.string(), path: z.string(), note: z.string().max(2000).optional() },
      },
      async ({ storyboard_id, path: file, note }) =>
        guard(async () => {
          boards.getFor(self, storyboard_id);
          if ((await computer.exec(self, ['test', '-s', file])).code !== 0) return fail(`${file} does not exist on your computer.`);
          boards.finish(storyboard_id, { final: file, status: 'done', note: note ?? null });
          log.info({ component: 'storyboard', agentId: self.id, storyboardId: storyboard_id }, 'Final video reported');
          return text('Final video saved on the storyboard.');
        }),
    );
  }

  return server;
}

function sameToken(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** HTTP endpoint agents' Claude Code connects to. Each agent authenticates with its own token. */
export function startDeckMcp(deps: Deps, host: string, port: number) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
        return;
      }
      if (url.pathname !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const agent = token ? deps.store.agentByToken(token) : null;
      if (!agent || !sameToken(deps.store.agentToken(agent.id) ?? '', token)) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' }).end();
        return;
      }
      const runHeader = req.headers['x-deck-run'];
      const runId = typeof runHeader === 'string' && deps.store.getRun(runHeader)?.agentId === agent.id ? runHeader : null;
      const mcp = buildDeckServer(deps, agent, runId);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      deps.log.error({ component: 'deck', err: error }, 'Deck MCP request failed');
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"internal"}');
    }
  });
  server.listen(port, host);
  return server;
}
