import { chunkText, errorText, isImageName, mimeFor, type ChannelFile, type Connector, type ConnectorHost, type Inbound } from './types.ts';

const MAX_DOWNLOAD = 20 * 1024 * 1024;

interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}
interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: { id: number; type: string; title?: string; first_name?: string; last_name?: string; username?: string };
  text?: string;
  caption?: string;
  photo?: { file_id: string; file_size?: number }[];
  document?: { file_id: string; file_name?: string; file_size?: number; mime_type?: string };
  voice?: { file_id: string; file_size?: number; mime_type?: string };
  audio?: { file_id: string; file_name?: string; file_size?: number; mime_type?: string };
  video?: { file_id: string; file_name?: string; file_size?: number; mime_type?: string };
  reply_to_message?: { from?: TgUser };
  entities?: { type: string; offset: number; length: number }[];
}
interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

/**
 * Telegram bot over the Bot API. A long poll (getUpdates with a 50 s timeout) returns the moment
 * a message arrives, so there is no polling delay and no public URL is needed.
 */
export class TelegramConnector implements Connector {
  private abort: AbortController | null = null;
  private running = false;
  private me: TgUser | null = null;
  private loop: Promise<void> | null = null;

  constructor(
    private host: ConnectorHost,
    private apiBase = 'https://api.telegram.org',
  ) {}

  private get token() {
    return this.host.record().config.botToken ?? '';
  }

  private async call<T>(method: string, body?: Record<string, unknown> | FormData, signal?: AbortSignal): Promise<T> {
    const init: RequestInit = { method: 'POST', signal: signal ?? AbortSignal.timeout(30_000) };
    if (body instanceof FormData) init.body = body;
    else if (body) {
      init.body = JSON.stringify(body);
      init.headers = { 'Content-Type': 'application/json' };
    }
    const response = await this.host.fetch(`${this.apiBase}/bot${this.token}/${method}`, init);
    const data = (await response.json().catch(() => null)) as { ok: boolean; result: T; description?: string; error_code?: number } | null;
    if (!data?.ok) {
      const error = new Error(data?.description ?? `Telegram ${method} failed (${response.status})`) as Error & { code?: number };
      error.code = data?.error_code ?? response.status;
      throw error;
    }
    return data.result;
  }

  async start() {
    if (!this.token) {
      this.host.setState('error', 'Add the bot token from @BotFather.');
      return;
    }
    this.host.setState('starting', 'Connecting to Telegram');
    try {
      this.me = await this.call<TgUser>('getMe');
      // A webhook set by another tool blocks getUpdates; long polling replaces it.
      await this.call('deleteWebhook', { drop_pending_updates: false });
    } catch (error) {
      const code = (error as { code?: number }).code;
      this.host.setState('error', code === 401 || code === 404 ? 'Telegram rejected the bot token. Copy it again from @BotFather.' : errorText(error));
      return;
    }
    this.host.setState('connected', 'Listening for messages', { account: `@${this.me.username}` });
    this.running = true;
    this.loop = this.poll();
  }

  async stop() {
    this.running = false;
    this.abort?.abort();
    await this.loop?.catch(() => undefined);
    this.loop = null;
  }

  private async poll() {
    let failures = 0;
    while (this.running) {
      this.abort = new AbortController();
      const offset = Number(this.host.record().cursor.offset ?? 0) || undefined;
      try {
        const timer = setTimeout(() => this.abort?.abort(), 65_000);
        const updates = await this.call<TgUpdate[]>(
          'getUpdates',
          { offset, timeout: 50, allowed_updates: ['message'] },
          this.abort.signal,
        ).finally(() => clearTimeout(timer));
        if (failures) this.host.setState('connected', 'Listening for messages', { account: `@${this.me?.username}` });
        failures = 0;
        for (const update of updates) {
          this.host.saveCursor({ offset: update.update_id + 1 });
          if (update.message) await this.handle(update.message).catch((error) => this.host.log.error({ err: error }, 'Telegram message failed'));
        }
      } catch (error) {
        if (!this.running) return;
        failures++;
        const code = (error as { code?: number }).code;
        const detail =
          code === 409
            ? 'Another program is reading this bot\'s messages (for example a Telegram bridge or a webhook). Use a bot only AgentDeck reads, or stop the other program.'
            : `Reconnecting to Telegram: ${errorText(error)}`;
        this.host.setState(code === 409 || failures > 3 ? 'error' : 'starting', detail);
        await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** Math.min(failures, 5))));
      }
    }
  }

  private async handle(m: TgMessage) {
    if (!m.from || m.from.is_bot) return;
    const isGroup = m.chat.type !== 'private';
    const text = m.text ?? m.caption ?? '';
    if (isGroup && !this.addressed(m, text)) return;
    const files: ChannelFile[] = [];
    const wanted: { id: string; name: string; size?: number; mime?: string }[] = [];
    if (m.photo?.length) {
      const best = m.photo[m.photo.length - 1];
      wanted.push({ id: best.file_id, name: `photo-${m.message_id}.jpg`, size: best.file_size, mime: 'image/jpeg' });
    }
    for (const f of [m.document, m.audio, m.video])
      if (f) wanted.push({ id: f.file_id, name: f.file_name ?? `file-${m.message_id}`, size: f.file_size, mime: f.mime_type });
    if (m.voice) wanted.push({ id: m.voice.file_id, name: `voice-${m.message_id}.ogg`, size: m.voice.file_size, mime: m.voice.mime_type });
    const notes: string[] = [];
    for (const w of wanted) {
      if ((w.size ?? 0) > MAX_DOWNLOAD) {
        notes.push(`(${w.name} was too large for a bot to download, over 20 MB)`);
        continue;
      }
      try {
        const info = await this.call<{ file_path: string }>('getFile', { file_id: w.id });
        const response = await this.host.fetch(`${this.apiBase}/file/bot${this.token}/${info.file_path}`, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Error(`download failed (${response.status})`);
        files.push({ name: w.name, data: Buffer.from(await response.arrayBuffer()), mime: w.mime });
      } catch (error) {
        notes.push(`(${w.name} could not be downloaded: ${errorText(error)})`);
      }
    }
    const name = [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || m.from.username || String(m.from.id);
    const inbound: Inbound = {
      conversationId: String(m.chat.id),
      conversationName: isGroup ? (m.chat.title ?? 'group') : name,
      senderIds: [String(m.from.id), ...(m.from.username ? [`@${m.from.username}`] : [])],
      senderName: name,
      text: [text, ...notes].filter(Boolean).join('\n'),
      files,
      isGroup,
    };
    await this.host.receive(inbound);
  }

  /** In groups the bot only answers when mentioned or replied to. */
  private addressed(m: TgMessage, text: string) {
    if (m.reply_to_message?.from?.id === this.me?.id) return true;
    const username = this.me?.username?.toLowerCase();
    return !!username && text.toLowerCase().includes(`@${username}`);
  }

  async typing(conversationId: string) {
    await this.call('sendChatAction', { chat_id: conversationId, action: 'typing' }).catch(() => undefined);
  }

  async send(conversationId: string, text: string, files: ChannelFile[]) {
    for (const piece of chunkText(text, 4000)) await this.call('sendMessage', { chat_id: conversationId, text: piece });
    // Voice notes and files follow the text.
    for (const file of files) {
      const form = new FormData();
      if (file.voice) {
        form.set('chat_id', conversationId);
        form.set('voice', new Blob([new Uint8Array(file.data)], { type: 'audio/ogg' }), file.name);
        await this.call('sendVoice', form, AbortSignal.timeout(120_000));
        continue;
      }
      const photo = isImageName(file.name) && file.data.length < 10 * 1024 * 1024;
      // mp4 plays inline in Telegram; bots may upload up to 50 MB.
      const video = !photo && /\.mp4$/i.test(file.name) && file.data.length < 50 * 1024 * 1024;
      const [field, method] = photo ? ['photo', 'sendPhoto'] : video ? ['video', 'sendVideo'] : ['document', 'sendDocument'];
      form.set('chat_id', conversationId);
      if (video) form.set('supports_streaming', 'true');
      form.set(field, new Blob([new Uint8Array(file.data)], { type: file.mime ?? mimeFor(file.name) }), file.name);
      await this.call(method, form, AbortSignal.timeout(300_000));
    }
  }
}
