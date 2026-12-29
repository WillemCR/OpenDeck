import { createHmac, timingSafeEqual } from 'node:crypto';
import { chunkText, errorText, isImageName, mimeFor, type ChannelFile, type Connector, type ConnectorHost } from './types.ts';

const GRAPH = 'https://graph.facebook.com/v21.0';

interface MetaEvent {
  sender?: { id: string };
  recipient?: { id: string };
  message?: { mid?: string; text?: string; is_echo?: boolean; attachments?: { type: string; payload?: { url?: string } }[] };
}

export function validMetaSignature(appSecret: string, body: string, header: string | null) {
  if (!header?.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', appSecret).update(body).digest('hex')}`);
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Facebook Messenger and Instagram DMs. Meta pushes each message to AgentDeck's webhook the moment
 * it is sent; replies go out through the Send API with the page access token.
 */
export class MetaConnector implements Connector {
  constructor(
    private host: ConnectorHost,
    private platform: 'messenger' | 'instagram',
    private graph = GRAPH,
  ) {}

  private get config() {
    return this.host.record().config;
  }

  async start() {
    const { pageAccessToken, appSecret } = this.config;
    if (!pageAccessToken || !appSecret) {
      this.host.setState('error', 'Add the page access token and app secret.');
      return;
    }
    try {
      const response = await this.host.fetch(`${this.graph}/me?fields=id,name&access_token=${encodeURIComponent(pageAccessToken)}`, {
        signal: AbortSignal.timeout(20_000),
      });
      const data = (await response.json()) as { name?: string; error?: { message: string } };
      if (!response.ok) throw new Error(data.error?.message ?? `Meta returned ${response.status}`);
      this.host.setState('connected', 'Waiting for Meta to deliver messages to the webhook', { account: data.name ?? null });
    } catch (error) {
      this.host.setState('error', `Meta rejected the page token: ${errorText(error)}`);
    }
  }

  async stop() {}

  async webhook(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const record = this.host.record();
    if (request.method === 'GET') {
      // Meta's one-time check when you save the callback URL.
      const ok = url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === record.hookKey;
      return ok ? new Response(url.searchParams.get('hub.challenge') ?? '') : new Response('Wrong verify token', { status: 403 });
    }
    const body = await request.text();
    if (!validMetaSignature(record.config.appSecret ?? '', body, request.headers.get('x-hub-signature-256')))
      return new Response('Bad signature', { status: 401 });
    let payload: { entry?: { messaging?: MetaEvent[] }[] };
    try {
      payload = JSON.parse(body);
    } catch {
      return new Response('Bad JSON', { status: 400 });
    }
    const events = (payload.entry ?? []).flatMap((e) => e.messaging ?? []);
    // Meta wants a fast 200; the agent works after the response.
    void (async () => {
      for (const event of events) {
        const message = event.message;
        if (!message || message.is_echo || !event.sender?.id) continue;
        const files: ChannelFile[] = [];
        for (const [i, attachment] of (message.attachments ?? []).entries()) {
          if (!attachment.payload?.url) continue;
          try {
            const response = await this.host.fetch(attachment.payload.url, { signal: AbortSignal.timeout(60_000) });
            const mime = response.headers.get('content-type') ?? undefined;
            const ext = mime?.includes('png') ? 'png' : mime?.includes('jpeg') ? 'jpg' : mime?.includes('mp4') ? 'mp4' : 'bin';
            files.push({ name: `${attachment.type}-${i + 1}.${ext}`, data: Buffer.from(await response.arrayBuffer()), mime });
          } catch (error) {
            this.host.log.warn({ err: error }, 'Meta attachment download failed');
          }
        }
        await this.host
          .receive({
            conversationId: event.sender.id,
            conversationName: event.sender.id,
            senderIds: [event.sender.id],
            senderName: `${this.platform === 'instagram' ? 'Instagram' : 'Messenger'} user ${event.sender.id}`,
            text: message.text ?? (files.length ? '(sent an attachment)' : ''),
            files,
          })
          .catch((error) => this.host.log.error({ err: error }, 'Meta message failed'));
      }
    })();
    return new Response('EVENT_RECEIVED');
  }

  private async post(body: Record<string, unknown> | FormData) {
    const token = encodeURIComponent(this.config.pageAccessToken ?? '');
    const init: RequestInit = { method: 'POST', signal: AbortSignal.timeout(60_000) };
    if (body instanceof FormData) init.body = body;
    else {
      init.body = JSON.stringify(body);
      init.headers = { 'Content-Type': 'application/json' };
    }
    const response = await this.host.fetch(`${this.graph}/me/messages?access_token=${token}`, init);
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: { message: string } };
      throw new Error(data.error?.message ?? `Meta Send API returned ${response.status}`);
    }
  }

  async typing(conversationId: string) {
    if (this.platform === 'messenger') await this.post({ recipient: { id: conversationId }, sender_action: 'typing_on' }).catch(() => undefined);
  }

  async send(conversationId: string, text: string, files: ChannelFile[]) {
    for (const piece of chunkText(text, 1900)) await this.post({ recipient: { id: conversationId }, messaging_type: 'RESPONSE', message: { text: piece } });
    for (const file of files) {
      const form = new FormData();
      form.set('recipient', JSON.stringify({ id: conversationId }));
      form.set('messaging_type', 'RESPONSE');
      form.set('message', JSON.stringify({ attachment: { type: isImageName(file.name) ? 'image' : 'file', payload: { is_reusable: false } } }));
      form.set('filedata', new Blob([new Uint8Array(file.data)], { type: file.mime ?? mimeFor(file.name) }), file.name);
      await this.post(form);
    }
  }
}
