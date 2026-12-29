import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import pino from 'pino';
import { chunkText, errorText, isImageName, mimeFor, type ChannelFile, type Connector, type ConnectorHost } from './types.ts';

type Baileys = typeof import('baileys');
type Socket = ReturnType<Baileys['makeWASocket']>;
type WAMessage = Parameters<Baileys['downloadMediaMessage']>[0];

const digits = (jid?: string | null) => (jid ? jid.split('@')[0].split(':')[0] : '');
const isPhoneJid = (jid?: string | null) => !!jid && jid.endsWith('@s.whatsapp.net');

/** Text and media of a WhatsApp message, looking inside the wrappers WhatsApp puts around them. */
export function unwrapWhatsApp(message: Record<string, unknown> | null | undefined): {
  text: string;
  media: { kind: 'image' | 'video' | 'audio' | 'document' | 'sticker'; name: string; mime?: string } | null;
  mentioned: string[];
} {
  let m = (message ?? {}) as Record<string, any>;
  for (const wrapper of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage', 'editedMessage'])
    if (m[wrapper]?.message) m = m[wrapper].message;
  const text: string =
    m.conversation ?? m.extendedTextMessage?.text ?? m.imageMessage?.caption ?? m.videoMessage?.caption ?? m.documentMessage?.caption ?? '';
  const mentioned: string[] = m.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
  let media: ReturnType<typeof unwrapWhatsApp>['media'] = null;
  if (m.imageMessage) media = { kind: 'image', name: 'photo.jpg', mime: m.imageMessage.mimetype };
  else if (m.videoMessage) media = { kind: 'video', name: 'video.mp4', mime: m.videoMessage.mimetype };
  else if (m.audioMessage) media = { kind: 'audio', name: m.audioMessage.ptt ? 'voice.ogg' : 'audio.ogg', mime: m.audioMessage.mimetype };
  else if (m.documentMessage) media = { kind: 'document', name: m.documentMessage.fileName ?? 'document', mime: m.documentMessage.mimetype };
  else if (m.stickerMessage) media = { kind: 'sticker', name: 'sticker.webp', mime: 'image/webp' };
  return { text, media, mentioned };
}

/**
 * WhatsApp as a linked device (like WhatsApp Web), through Baileys. Messages arrive over the
 * open WebSocket the moment they are sent. Sign-in keys stay in AgentDeck's data folder.
 */
export class WhatsAppConnector implements Connector {
  private sock: Socket | null = null;
  private stopped = false;
  private retry = 0;
  private sent = new Set<string>();
  private startedAt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(private host: ConnectorHost) {}

  private get authDir() {
    return path.join(this.host.dir, 'whatsapp-auth');
  }

  async start() {
    this.stopped = false;
    await this.connect();
  }

  private async connect() {
    if (this.stopped) return;
    const baileys: Baileys = await import('baileys');
    const { makeWASocket, useMultiFileAuthState, makeCacheableSignalKeyStore, DisconnectReason, fetchLatestWaWebVersion, fetchLatestBaileysVersion, Browsers } = baileys;
    this.host.setState('starting', 'Connecting to WhatsApp');
    fs.mkdirSync(this.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const quiet = pino({ level: 'silent' });
    // WhatsApp refuses clients that report an old version (error 405 "Connection Failure", before any
    // QR code). Ask WhatsApp Web for its current version first; Baileys' own list can be missing or stale.
    let version: [number, number, number] | undefined;
    for (const lookup of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
      try {
        const found = await lookup({});
        if (found.isLatest) {
          version = found.version;
          break;
        }
      } catch {
        /* try the next source; the bundled version is the last resort */
      }
    }
    const sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, quiet) },
      logger: quiet,
      browser: Browsers.macOS('AgentDeck'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      ...(version ? { version } : {}),
    });
    this.sock = sock;
    this.startedAt = Math.floor(Date.now() / 1000);
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async (update) => {
      if (this.sock !== sock) return;
      if (update.qr) {
        const qr = await QRCode.toDataURL(update.qr, { margin: 1, width: 320 });
        this.host.setState('needs_login', 'Scan the QR code with WhatsApp → Settings → Linked devices → Link a device.', { qr });
      }
      if (update.connection === 'open') {
        this.retry = 0;
        const phone = digits(sock.user?.id);
        this.host.setState('connected', 'Listening for messages', { qr: null, account: phone ? `+${phone}` : (sock.user?.name ?? 'WhatsApp') });
      }
      if (update.connection === 'close') {
        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        this.sock = null;
        if (this.stopped) return;
        if (code === DisconnectReason.loggedOut) {
          fs.rmSync(this.authDir, { recursive: true, force: true });
          this.host.setState('needs_login', 'WhatsApp signed this device out. Scan the new QR code to link it again.', { qr: null, account: null });
          this.schedule(1000);
          return;
        }
        this.retry++;
        const restart = code === DisconnectReason.restartRequired;
        this.host.setState('starting', restart ? 'Finishing the link' : `Reconnecting to WhatsApp (${errorText(update.lastDisconnect?.error ?? 'closed')})`);
        this.schedule(restart ? 200 : Math.min(60_000, 1000 * 2 ** Math.min(this.retry, 6)));
      }
    });
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const message of messages) await this.handle(sock, baileys, message).catch((error) => this.host.log.error({ err: error }, 'WhatsApp message failed'));
    });
  }

  private schedule(ms: number) {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect().catch((error) => this.host.setState('error', errorText(error))), ms);
  }

  private async handle(sock: Socket, baileys: Baileys, m: WAMessage) {
    const key = m.key;
    const jid = key.remoteJid ?? '';
    if (!m.message || !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return;
    if (key.id && this.sent.has(key.id)) return;
    if (Number(m.messageTimestamp ?? 0) && Number(m.messageTimestamp) < this.startedAt - 60) return;
    const own = [sock.user?.id, (sock.user as { lid?: string } | undefined)?.lid].map(digits).filter(Boolean);
    const alt = (key as { remoteJidAlt?: string }).remoteJidAlt;
    const isGroup = jid.endsWith('@g.us');
    const selfChat = !isGroup && [jid, alt].some((j) => own.includes(digits(j)));
    // Messages you send from your phone to other people are not for the agent; "Message yourself" is.
    if (key.fromMe && !selfChat) return;
    const { text, media, mentioned } = unwrapWhatsApp(m.message as Record<string, unknown>);
    if (isGroup && !mentioned.some((j) => own.includes(digits(j)))) return;
    if (!text && !media) return;

    const participant = isGroup ? (key as { participantAlt?: string }).participantAlt ?? key.participant ?? '' : '';
    const raw = isGroup ? participant : isPhoneJid(alt) ? alt! : jid;
    // Newer WhatsApp hides numbers behind private ids (@lid); look the phone number up so allow lists by number work.
    let phone = isPhoneJid(raw) ? raw : '';
    if (!phone && raw.endsWith('@lid'))
      phone = (await (sock.signalRepository as { lidMapping?: { getPNForLID(lid: string): Promise<string | null> } }).lidMapping?.getPNForLID(raw).catch(() => null)) ?? '';
    const senderIds = [...new Set([phone, raw, isGroup ? key.participant : jid, alt].filter(Boolean).map((j) => (isPhoneJid(j!) ? `+${digits(j)}` : digits(j))))];
    const files: ChannelFile[] = [];
    if (media) {
      try {
        const data = (await baileys.downloadMediaMessage(m, 'buffer', {})) as Buffer;
        files.push({ name: `${key.id ?? Date.now()}-${media.name}`, data, mime: media.mime });
      } catch (error) {
        this.host.log.warn({ err: error }, 'WhatsApp media download failed');
      }
    }
    await sock.readMessages([key]).catch(() => undefined);
    await this.host.receive({
      conversationId: jid,
      conversationName: isGroup ? 'WhatsApp group' : m.pushName || senderIds[0] || jid,
      senderIds: selfChat ? ['owner'] : senderIds,
      senderName: selfChat ? 'You (Message yourself)' : m.pushName || senderIds[0] || 'unknown',
      text: text || `(sent a ${media?.kind})`,
      files,
      isGroup,
      fromOwner: selfChat,
    });
  }

  async typing(conversationId: string) {
    await this.sock?.sendPresenceUpdate('composing', conversationId).catch(() => undefined);
  }

  async send(conversationId: string, text: string, files: ChannelFile[]) {
    const sock = this.sock;
    if (!sock) throw new Error('WhatsApp is not connected.');
    const remember = (r: { key?: { id?: string | null } } | undefined) => {
      if (r?.key?.id) this.sent.add(r.key.id);
      if (this.sent.size > 2000) this.sent = new Set([...this.sent].slice(-1000));
    };
    for (const piece of chunkText(text, 3500)) remember(await sock.sendMessage(conversationId, { text: piece }));
    for (const file of files) {
      const mimetype = file.mime ?? mimeFor(file.name);
      remember(
        await sock.sendMessage(
          conversationId,
          file.voice
            ? { audio: file.data, ptt: true, mimetype: 'audio/ogg; codecs=opus' }
            : isImageName(file.name)
            ? { image: file.data, mimetype }
            : /\.mp4$/i.test(file.name)
              ? { video: file.data, mimetype: 'video/mp4' }
              : { document: file.data, fileName: file.name, mimetype },
        ),
      );
    }
    await sock.sendPresenceUpdate('paused', conversationId).catch(() => undefined);
  }

  async stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const sock = this.sock;
    this.sock = null;
    sock?.end(undefined);
  }

  async logout() {
    const sock = this.sock;
    this.stopped = true;
    this.sock = null;
    await sock?.logout().catch(() => undefined);
    sock?.end(undefined);
    fs.rmSync(this.authDir, { recursive: true, force: true });
  }
}
