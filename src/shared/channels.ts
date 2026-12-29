/**
 * Channels are inbound triggers: AgentDeck keeps a live connection to a messaging app or mailbox
 * and starts the agent the moment a message arrives, then sends the agent's reply back.
 */
export type ChannelKind = 'telegram' | 'whatsapp' | 'email' | 'messenger' | 'instagram' | 'webhook';

export type ChannelState = 'starting' | 'connected' | 'needs_login' | 'error' | 'stopped';

export interface PendingSender {
  /** What goes into the allow list to let this sender through. */
  id: string;
  name: string;
  preview: string;
  at: number;
}

/** Chat apps whose voice notes are transcribed and that can get spoken replies. */
export const VOICE_KINDS = ['whatsapp', 'telegram'] as const;
/** off: always text. mirror: a voice note answers a voice note. always: every reply is spoken. */
export type VoiceMode = 'off' | 'mirror' | 'always';
export const VOICE_MODES: VoiceMode[] = ['off', 'mirror', 'always'];
export const voiceMode = (config: Record<string, string>): VoiceMode => (VOICE_MODES as string[]).includes(config.voice) ? (config.voice as VoiceMode) : 'mirror';

export interface Channel {
  id: string;
  agentId: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  /** Send the agent's final message back to the sender automatically. */
  autoReply: boolean;
  /** Accept messages from anyone. Off by default: only senders in allowFrom reach the agent. */
  allowAll: boolean;
  allowFrom: string[];
  /** Senders who wrote but are not allowed yet, newest first. */
  pending: PendingSender[];
  /** Settings for the connection. Secret fields are masked in everything the API returns. */
  config: Record<string, string>;
  state: ChannelState;
  detail: string | null;
  /** WhatsApp sign-in QR code as a data URL, while it is waiting to be scanned. */
  qr: string | null;
  /** The connected account: bot username, phone number, mailbox. */
  account: string | null;
  /** For webhook-based channels: the path external services post to. */
  hookPath: string | null;
  lastMessageAt: number | null;
  createdBy: string;
  createdAt: number;
}

export interface ChannelField {
  key: string;
  label: string;
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
}

export interface ChannelKindInfo {
  kind: ChannelKind;
  label: string;
  /** How messages arrive, in a few words. */
  transport: string;
  setup: string;
  fields: ChannelField[];
  /** What to put in the allow list for this kind. */
  senderHint: string;
}

export const CHANNEL_KINDS: ChannelKindInfo[] = [
  {
    kind: 'telegram',
    label: 'Telegram',
    transport: 'Bot API, live long-poll (instant)',
    setup: 'Create a bot with @BotFather in Telegram (/newbot) and paste its token. Use a bot no other program reads, or the two will fight over its messages.',
    fields: [{ key: 'botToken', label: 'Bot token', secret: true, required: true, placeholder: '123456789:ABC…' }],
    senderHint: 'Telegram user id (a number) or @username',
  },
  {
    kind: 'whatsapp',
    label: 'WhatsApp',
    transport: 'Linked device, live connection (instant)',
    setup:
      'Links like WhatsApp Web: after you create it, scan the QR code with WhatsApp → Settings → Linked devices. A second number for the agent works best. On your own number, write to the agent in "Message yourself".',
    fields: [],
    senderHint: 'Phone number with country code, e.g. +97455512345',
  },
  {
    kind: 'email',
    label: 'Email',
    transport: 'IMAP IDLE push (instant), replies over SMTP',
    setup:
      'Use a mailbox the agent may read. For Gmail turn on 2-step verification and create an app password (myaccount.google.com/apppasswords); the servers are filled in for Gmail and Outlook.',
    fields: [
      { key: 'address', label: 'Email address', required: true, placeholder: 'agent@example.com' },
      { key: 'password', label: 'Password or app password', secret: true, required: true },
      { key: 'imapHost', label: 'IMAP server', placeholder: 'imap.gmail.com (automatic for Gmail/Outlook)' },
      { key: 'imapPort', label: 'IMAP port', placeholder: '993' },
      { key: 'smtpHost', label: 'SMTP server', placeholder: 'smtp.gmail.com (automatic for Gmail/Outlook)' },
      { key: 'smtpPort', label: 'SMTP port', placeholder: '465' },
    ],
    senderHint: 'Email address, or @domain.com for a whole domain',
  },
  {
    kind: 'messenger',
    label: 'Facebook Messenger',
    transport: 'Meta webhook (instant, needs a public URL)',
    setup:
      'In a Meta app with Messenger, subscribe the webhook to "messages" with the callback URL and verify token shown after you create the channel. AgentDeck must be reachable from the internet (set the public URL in Settings, e.g. a Cloudflare tunnel).',
    fields: [
      { key: 'pageAccessToken', label: 'Page access token', secret: true, required: true },
      { key: 'appSecret', label: 'App secret (checks Meta signed the webhook)', secret: true, required: true },
    ],
    senderHint: 'Page-scoped sender id (shown when they first write)',
  },
  {
    kind: 'instagram',
    label: 'Instagram DMs',
    transport: 'Meta webhook (instant, needs a public URL)',
    setup:
      'Instagram professional account linked to a Facebook Page. In the Meta app, subscribe the Instagram webhook to "messages" with the callback URL and verify token shown after you create the channel. AgentDeck must be reachable from the internet.',
    fields: [
      { key: 'pageAccessToken', label: 'Page access token', secret: true, required: true },
      { key: 'appSecret', label: 'App secret (checks Meta signed the webhook)', secret: true, required: true },
    ],
    senderHint: 'Instagram-scoped sender id (shown when they first write)',
  },
  {
    kind: 'webhook',
    label: 'Webhook',
    transport: 'HTTP POST to AgentDeck (instant)',
    setup:
      'Anything that can call a URL can wake the agent: n8n, Zapier, Make, Twilio SMS, GitHub, forms. POST JSON {"text": "...", "from": "...", "conversation": "..."} with the key. Add ?wait=1 to get the reply in the response, or set a reply URL.',
    fields: [{ key: 'replyUrl', label: 'Reply URL (optional, the agent\'s reply is POSTed here as JSON)', placeholder: 'https://…' }],
    senderHint: 'The "from" value callers send',
  },
];

export const channelKind = (kind: ChannelKind) => CHANNEL_KINDS.find((k) => k.kind === kind)!;

/** Normalizes a sender reference for comparison: phone numbers to digits, everything else lowercased. */
export function senderKey(value: string): string {
  const v = value.trim().toLowerCase();
  if (/^\+?[\d\s().-]{6,}$/.test(v)) return v.replace(/\D/g, '');
  return v.replace(/^@(?=[a-z0-9_]+$)/, '@');
}

/** True when one of the sender's ids or aliases is on the allow list. "@domain.com" allows a whole email domain. */
export function senderAllowed(allowFrom: string[], ids: string[]): boolean {
  const keys = ids.filter(Boolean).map(senderKey);
  return allowFrom.some((entry) => {
    const e = senderKey(entry);
    if (!e) return false;
    if (e.startsWith('@') && e.includes('.')) return keys.some((k) => k.includes('@') && k.endsWith(e));
    return keys.includes(e) || keys.includes(`@${e}`) || keys.some((k) => k === e.replace(/^@/, ''));
  });
}
