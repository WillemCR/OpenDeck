import type { Logger } from 'pino';
import type { ChannelRecord } from '../db.ts';
import type { ChannelState } from '../../shared/channels.ts';

export interface ChannelFile {
  name: string;
  data: Buffer;
  mime?: string;
  /** Send as a voice note (Ogg/Opus), not as a file. */
  voice?: boolean;
}

/** One message that arrived on a channel. */
export interface Inbound {
  /** Where replies go: chat id, phone JID, email address. */
  conversationId: string;
  conversationName: string;
  /** Every id the sender is known by; any of them can be on the allow list. */
  senderIds: string[];
  senderName: string;
  text: string;
  files: ChannelFile[];
  isGroup?: boolean;
  /** The owner writing to themselves (WhatsApp "Message yourself"); always allowed. */
  fromOwner?: boolean;
  /** Connector data needed to reply in context (email subject and message id). */
  replyContext?: Record<string, string>;
}

export interface ConnectorHost {
  record(): ChannelRecord;
  log: Logger;
  /** Folder for this channel's own files (WhatsApp sign-in keys). */
  dir: string;
  receive(message: Inbound): Promise<void>;
  setState(state: ChannelState, detail?: string | null, extra?: { qr?: string | null; account?: string | null }): void;
  saveCursor(patch: Record<string, unknown>): void;
  fetch: typeof fetch;
}

export interface Connector {
  start(): Promise<void>;
  stop(): Promise<void>;
  send(conversationId: string, text: string, files: ChannelFile[], replyContext?: Record<string, string>): Promise<void>;
  /** Shows "typing…" in the conversation while the agent works, where the app supports it. */
  typing?(conversationId: string): Promise<void>;
  /** For webhook channels: handles a request to /hooks/<channel id>. */
  webhook?(request: Request): Promise<Response>;
  /** Forget the sign-in (WhatsApp) so the next start asks for a new one. */
  logout?(): Promise<void>;
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Splits long text into pieces a chat app accepts, preferring paragraph and line breaks. */
export function chunkText(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export const isImageName = (name: string) => /\.(png|jpe?g|gif|webp)$/i.test(name);

export function mimeFor(name: string): string {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    pdf: 'application/pdf',
    mp4: 'video/mp4',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    zip: 'application/zip',
  };
  return map[ext] ?? 'application/octet-stream';
}
