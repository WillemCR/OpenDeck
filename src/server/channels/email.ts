import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { simpleParser, type ParsedMail } from 'mailparser';
import { errorText, mimeFor, type ChannelFile, type Connector, type ConnectorHost, type Inbound } from './types.ts';

const PRESETS: Record<string, { imap: string; smtp: string }> = {
  'gmail.com': { imap: 'imap.gmail.com', smtp: 'smtp.gmail.com' },
  'googlemail.com': { imap: 'imap.gmail.com', smtp: 'smtp.gmail.com' },
  'outlook.com': { imap: 'outlook.office365.com', smtp: 'smtp-mail.outlook.com' },
  'hotmail.com': { imap: 'outlook.office365.com', smtp: 'smtp-mail.outlook.com' },
  'live.com': { imap: 'outlook.office365.com', smtp: 'smtp-mail.outlook.com' },
  'icloud.com': { imap: 'imap.mail.me.com', smtp: 'smtp.mail.me.com' },
  'me.com': { imap: 'imap.mail.me.com', smtp: 'smtp.mail.me.com' },
  'yahoo.com': { imap: 'imap.mail.yahoo.com', smtp: 'smtp.mail.yahoo.com' },
};

export function mailServers(config: Record<string, string>) {
  const domain = (config.address ?? '').split('@')[1]?.toLowerCase() ?? '';
  const preset = PRESETS[domain];
  const smtpPort = Number(config.smtpPort) || 465;
  return {
    imapHost: config.imapHost || preset?.imap || `imap.${domain}`,
    imapPort: Number(config.imapPort) || 993,
    smtpHost: config.smtpHost || preset?.smtp || `smtp.${domain}`,
    smtpPort,
    smtpSecure: smtpPort === 465,
  };
}

/** Automated mail (bounces, newsletters, auto-replies) never wakes the agent, so two robots cannot loop. */
export function isAutomated(mail: Pick<ParsedMail, 'headers' | 'from'>): boolean {
  const h = mail.headers;
  const auto = String(h.get('auto-submitted') ?? 'no').toLowerCase();
  const precedence = String(h.get('precedence') ?? '').toLowerCase();
  const from = mail.from?.value[0]?.address?.toLowerCase() ?? '';
  return (
    auto !== 'no' ||
    ['bulk', 'junk', 'list', 'auto_reply'].includes(precedence) ||
    h.has('list-id') ||
    h.has('x-autoreply') ||
    h.has('x-autorespond') ||
    /^(no-?reply|mailer-daemon|postmaster|bounce)/.test(from)
  );
}

/**
 * A mailbox over IMAP. ImapFlow keeps an IDLE session open, so the server pushes new mail the
 * moment it lands; replies go out over SMTP in the same email thread.
 */
export class EmailConnector implements Connector {
  private client: ImapFlow | null = null;
  private stopped = false;
  private retry = 0;
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<void> = Promise.resolve();

  constructor(private host: ConnectorHost) {}

  private get config() {
    return this.host.record().config;
  }

  async start() {
    this.stopped = false;
    await this.connect();
  }

  private async connect() {
    if (this.stopped) return;
    const { address, password } = this.config;
    if (!address || !password) {
      this.host.setState('error', 'Add the email address and password (an app password for Gmail).');
      return;
    }
    const servers = mailServers(this.config);
    this.host.setState('starting', `Connecting to ${servers.imapHost}`);
    const client = new ImapFlow({
      host: servers.imapHost,
      port: servers.imapPort,
      secure: servers.imapPort === 993,
      auth: { user: address, pass: password },
      logger: false,
      maxIdleTime: 5 * 60_000,
    });
    this.client = client;
    client.on('error', (error: Error) => this.host.log.warn({ err: error }, 'IMAP error'));
    client.on('close', () => {
      if (this.client !== client || this.stopped) return;
      this.client = null;
      this.retry++;
      this.host.setState('starting', 'Reconnecting to the mailbox');
      this.timer = setTimeout(() => void this.connect(), Math.min(60_000, 2000 * 2 ** Math.min(this.retry, 5)));
    });
    client.on('exists', () => {
      this.busy = this.busy.then(() => this.fetchNew(client)).catch((error) => this.host.log.error({ err: error }, 'Reading new mail failed'));
    });
    try {
      await client.connect();
      const box = await client.mailboxOpen('INBOX');
      // Start from now: mail already in the inbox when the channel is created is not answered.
      if (this.host.record().cursor.lastUid === undefined) this.host.saveCursor({ lastUid: Number(box.uidNext) - 1 });
      this.retry = 0;
      this.host.setState('connected', 'Waiting for new mail (IMAP IDLE)', { account: address });
      await this.fetchNew(client);
    } catch (error) {
      const text = errorText(error);
      const auth = /auth|credential|password|login/i.test(text) || (error as { authenticationFailed?: boolean }).authenticationFailed;
      this.client = null;
      client.close();
      this.host.setState(
        'error',
        auth ? 'The mail server rejected the login. For Gmail use an app password (myaccount.google.com/apppasswords).' : `Could not connect: ${text}`,
      );
      if (!auth && !this.stopped) this.timer = setTimeout(() => void this.connect(), 30_000);
    }
  }

  private async fetchNew(client: ImapFlow) {
    const lastUid = Number(this.host.record().cursor.lastUid ?? 0);
    const found: { uid: number; source: Buffer }[] = [];
    for await (const message of client.fetch({ uid: `${lastUid + 1}:*` }, { uid: true, source: true }, { uid: true })) {
      if (message.uid > lastUid && message.source) found.push({ uid: message.uid, source: message.source });
    }
    for (const { uid, source } of found.sort((a, b) => a.uid - b.uid)) {
      this.host.saveCursor({ lastUid: uid });
      const mail = await simpleParser(source);
      const from = mail.from?.value[0];
      const address = from?.address?.toLowerCase();
      if (!address || address === this.config.address?.toLowerCase() || isAutomated(mail)) continue;
      const files: ChannelFile[] = mail.attachments
        .filter((a) => a.size < 25 * 1024 * 1024)
        .map((a, i) => ({ name: a.filename ?? `attachment-${i + 1}`, data: a.content, mime: a.contentType }));
      const body = (mail.text ?? '').trim() || (mail.html ? String(mail.html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '');
      const inbound: Inbound = {
        conversationId: address,
        conversationName: from?.name || address,
        senderIds: [address],
        senderName: from?.name || address,
        text: `Subject: ${mail.subject ?? '(no subject)'}\n\n${body.slice(0, 20_000)}`,
        files,
        replyContext: {
          subject: mail.subject ?? '',
          messageId: mail.messageId ?? '',
          references: [mail.references].flat().filter(Boolean).join(' '),
        },
      };
      await this.host.receive(inbound);
    }
  }

  async send(conversationId: string, text: string, files: ChannelFile[], context?: Record<string, string>) {
    const { address, password } = this.config;
    const servers = mailServers(this.config);
    const transport = nodemailer.createTransport({
      host: servers.smtpHost,
      port: servers.smtpPort,
      secure: servers.smtpSecure,
      auth: { user: address, pass: password },
    });
    const subject = context?.subject ? (/^re:/i.test(context.subject) ? context.subject : `Re: ${context.subject}`) : 'Message from your agent';
    await transport.sendMail({
      from: address,
      to: conversationId,
      subject,
      text,
      ...(context?.messageId
        ? { inReplyTo: context.messageId, references: [context.references, context.messageId].filter(Boolean).join(' ') }
        : {}),
      headers: { 'Auto-Submitted': 'auto-replied' },
      attachments: files.map((f) => ({ filename: f.name, content: f.data, contentType: f.mime ?? mimeFor(f.name) })),
    });
    transport.close();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const client = this.client;
    this.client = null;
    await client?.logout().catch(() => client?.close());
  }
}
