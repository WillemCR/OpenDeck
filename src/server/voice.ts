import os from 'node:os';
import type { Logger } from 'pino';
import type { Docker } from './docker.ts';

/**
 * Speech to text and text to speech for chat channels. Runs on this server in a container of its
 * own (faster-whisper and Piper), so voice notes never leave it and use nobody's ChatGPT quota.
 */
export interface Voice {
  /** Text and language (ISO 639-1, e.g. "en", "ar", "nl") of a voice note. */
  transcribe(audio: Buffer): Promise<{ text: string; language: string; duration: number }>;
  /** A voice note (Ogg/Opus) speaking the text in that language, with the chosen voice where it speaks it. */
  speak(text: string, language: string, voice?: string): Promise<Buffer>;
  /** The voices people can choose for an agent. */
  voices(): Promise<VoiceOption[]>;
  /** A short spoken sample of one voice, as MP3 for the browser. */
  sample(voice: string): Promise<Buffer>;
  /** Live calls: a fast transcription of one utterance (16-bit WAV or any audio). */
  hear(audio: Buffer, language?: string): Promise<{ text: string; language: string }>;
  /** Live calls: raw 24 kHz 16-bit mono speech, ready for the call's microphone. */
  speakPcm(text: string, language: string, voice?: string): Promise<Buffer>;
}

export interface VoiceOption {
  id: string;
  name: string;
  description: string;
  gender: string;
  language: string;
}

export const DEFAULT_VOICE = 'af_heart';

export const VOICE_IMAGE = 'opendeck-voice:latest';
/** Up to four cores: enough for live calls to answer within a few seconds. */
const VOICE_CPUS = Math.max(1, Math.min(4, os.cpus().length));
const CONTAINER = 'opendeck-voice';

export class DockerVoice implements Voice {
  private ready: Promise<number> | null = null;

  constructor(
    private docker: Docker,
    private options: { log: Logger; image?: string; fetchImpl?: typeof fetch },
  ) {}

  /** Starts the voice container when needed and returns its loopback port. */
  private port(): Promise<number> {
    this.ready ??= (async () => {
      const image = this.options.image ?? VOICE_IMAGE;
      let info = await this.docker.inspect(CONTAINER);
      if (!info) {
        if (!(await this.docker.imageExists(image))) throw new Error('Voice messages are not set up on this server yet (the voice image is missing).');
        await this.docker.check(
          ['run', '-d', '--name', CONTAINER, '--label', 'opendeck.managed=1', '--restart', 'unless-stopped', '--memory', '2g', '--cpus', String(VOICE_CPUS), '-e', `THREADS=${VOICE_CPUS}`, '-p', '127.0.0.1::8080', image],
          { timeoutMs: 120_000 },
        );
        this.options.log.info({ component: 'voice' }, 'Voice service started');
      } else if (info.state !== 'running') await this.docker.check(['start', CONTAINER], { timeoutMs: 60_000 });
      for (let i = 0; i < 60; i++) {
        info = await this.docker.inspect(CONTAINER);
        const port = info?.ports['8080'];
        if (port) {
          const ok = await (this.options.fetchImpl ?? fetch)(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) })
            .then((r) => r.ok)
            .catch(() => false);
          if (ok) return port;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new Error('The voice service did not start.');
    })().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  private async post(path: string, body: Buffer | string, type: string, timeoutMs: number) {
    const port = await this.port();
    const response = await (this.options.fetchImpl ?? fetch)(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': type },
      body: typeof body === 'string' ? body : new Uint8Array(body),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((error) => {
      // A restarted container gets a new port; look it up again next time.
      this.ready = null;
      throw error;
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Voice service ${response.status}: ${detail.slice(0, 300)}`);
    }
    return response;
  }

  async transcribe(audio: Buffer) {
    const response = await this.post('/stt', audio, 'application/octet-stream', 180_000);
    const data = (await response.json()) as { text?: string; language?: string; duration?: number };
    return { text: String(data.text ?? '').trim(), language: String(data.language ?? 'en'), duration: Number(data.duration ?? 0) };
  }

  async speak(text: string, language: string, voice = DEFAULT_VOICE) {
    const response = await this.post('/tts', JSON.stringify({ text, language, voice }), 'application/json', 180_000);
    return Buffer.from(await response.arrayBuffer());
  }

  async hear(audio: Buffer, language?: string) {
    const response = await this.post(`/stt?model=live${language ? `&language=${encodeURIComponent(language)}` : ''}`, audio, 'application/octet-stream', 60_000);
    const data = (await response.json()) as { text?: string; language?: string };
    return { text: String(data.text ?? '').trim(), language: String(data.language ?? language ?? 'en') };
  }

  async speakPcm(text: string, language: string, voice = DEFAULT_VOICE) {
    const response = await this.post('/tts', JSON.stringify({ text, language, voice, format: 'pcm' }), 'application/json', 60_000);
    return Buffer.from(await response.arrayBuffer());
  }

  private catalog: VoiceOption[] | null = null;
  async voices() {
    if (this.catalog) return this.catalog;
    const port = await this.port();
    const response = await (this.options.fetchImpl ?? fetch)(`http://127.0.0.1:${port}/voices`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Voice service ${response.status}`);
    this.catalog = ((await response.json()) as { voices: VoiceOption[] }).voices;
    return this.catalog;
  }

  private samples = new Map<string, Buffer>();
  async sample(voice: string) {
    const hit = this.samples.get(voice);
    if (hit) return hit;
    if (!(await this.voices()).some((v) => v.id === voice)) throw new Error('Unknown voice.');
    const response = await this.post('/tts', JSON.stringify({ sample: true, voice, format: 'mp3' }), 'application/json', 120_000);
    const audio = Buffer.from(await response.arrayBuffer());
    this.samples.set(voice, audio);
    return audio;
  }
}

/** True for a file a chat app sent as a voice note or audio clip. */
export const isAudioFile = (name: string, mime?: string) => /^audio\//i.test(mime ?? '') || /\.(ogg|oga|opus|m4a|mp3|wav|aac|amr)$/i.test(name);

/**
 * Turns a written reply into something worth saying out loud: no markdown, links or image tags.
 * Returns '' when nothing speakable is left.
 */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[*_`#>|~]+/g, ' ')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}
