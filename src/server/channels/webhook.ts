import { timingSafeEqual } from 'node:crypto';
import { errorText, type ChannelFile, type Connector, type ConnectorHost } from './types.ts';

const same = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** What the agent replied to one webhook call, for callers that wait (?wait=1). */
export type ReplyWaiter = (conversationId: string) => Promise<{ text: string; files: string[] } | null>;

/**
 * A plain HTTPS trigger: anything that can POST (n8n, Zapier, Make, Twilio, GitHub, a form) wakes
 * the agent. Authenticated with the channel key in the X-AgentDeck-Key header or ?key=.
 */
export class WebhookConnector implements Connector {
  waitForReply: ReplyWaiter | null = null;

  constructor(private host: ConnectorHost) {}

  async start() {
    this.host.setState('connected', 'Waiting for POST requests', { account: null });
  }
  async stop() {}

  async webhook(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const record = this.host.record();
    const key = request.headers.get('x-agentdeck-key') ?? url.searchParams.get('key') ?? '';
    if (!same(key, record.hookKey)) return Response.json({ error: 'Wrong or missing key.' }, { status: 401 });
    if (request.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });

    const type = request.headers.get('content-type') ?? '';
    let fields: Record<string, unknown> = {};
    try {
      if (type.includes('application/json')) fields = (await request.json()) as Record<string, unknown>;
      else if (type.includes('form')) fields = Object.fromEntries((await request.formData()).entries());
      else fields = { text: await request.text() };
    } catch (error) {
      return Response.json({ error: `Could not read the body: ${errorText(error)}` }, { status: 400 });
    }
    // Twilio sends Body/From; most tools send text/message.
    const pick = (...names: string[]) => names.map((n) => fields[n]).find((v) => typeof v === 'string' && v.trim()) as string | undefined;
    const text = pick('text', 'message', 'Body', 'body', 'content') ?? (Object.keys(fields).length ? JSON.stringify(fields, null, 2).slice(0, 20_000) : '');
    if (!text) return Response.json({ error: 'Send a "text" field.' }, { status: 400 });
    const from = pick('from', 'From', 'sender', 'user') ?? 'webhook';
    const conversation = pick('conversation', 'thread', 'chat') ?? from;
    const files: ChannelFile[] = [];

    const wait = url.searchParams.get('wait') === '1';
    const reply = wait && this.waitForReply ? this.waitForReply(conversation) : null;
    await this.host.receive({ conversationId: conversation, conversationName: conversation, senderIds: [from], senderName: from, text, files });
    if (!reply) return Response.json({ ok: true, queued: true }, { status: 202 });
    const result = await reply;
    return Response.json({ ok: true, reply: result?.text ?? null, files: result?.files ?? [] });
  }

  async send(conversationId: string, text: string, files: ChannelFile[]) {
    const replyUrl = this.host.record().config.replyUrl;
    if (!replyUrl) return;
    const response = await this.host.fetch(replyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversation: conversationId,
        text,
        files: files.map((f) => ({ name: f.name, mime: f.mime, base64: f.data.toString('base64') })),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Reply URL returned ${response.status}`);
  }
}
