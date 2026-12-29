import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Logger } from 'pino';
import type { Computer } from './computer.ts';
import type { Voice } from './voice.ts';
import { claudeBrain, type Brain, type BrainFactory, type Spawn } from './call-brain.ts';
import type { Agent } from '../shared/types.ts';

/**
 * A live WhatsApp conversation, run as a local pipeline:
 *   their voice (WhatsApp Web → virtual speaker) → voice activity detection → Whisper (fast model)
 *   → Claude (a persistent Haiku session on the owner's subscription, streamed sentence by sentence)
 *   → Kokoro → the call's virtual microphone.
 * The other person can interrupt: their voice stops the agent's speech.
 */

export interface Turn {
  who: 'agent' | 'them';
  text: string;
  at: number;
  interrupted?: boolean;
}

export interface ConversationResult {
  answered: boolean;
  turns: Turn[];
  summary: string;
  endedBy: 'us' | 'them' | 'time' | 'silence' | 'error' | null;
  seconds: number;
  error?: string;
}

export interface LiveCall {
  id: string;
  agentId: string;
  to: string;
  state: 'dialing' | 'connected' | 'ended';
  turns: Turn[];
  startedAt: number;
  connectedAt?: number;
  summary?: string;
}

export interface ConversationInput {
  to: string;
  goal: string;
  context?: string;
  language?: string;
  voice?: string;
  maxMinutes?: number;
  agentName: string;
  ownerName?: string;
}

/** Tuning for 16 kHz, 16-bit mono from the call speaker, in 20 ms frames. */
const FRAME = 640;
const SPEECH_START_FRAMES = 4; // 80 ms of voice starts an utterance
const END_SILENCE_MS = 750; // this much quiet ends it: long enough not to cut a sentence at a breath
const EARLY_MS = 440; // after this much quiet, start transcribing in case they are done
const FILLER_AFTER_MS = 1100; // no answer started by now: say a short "Mm-hm" so the line is not silent
const FILLERS: Record<string, string[]> = {
  en: ['Mm-hm.', 'Okay.', 'Right.', 'Sure.'],
  ar: ['تمام.', 'حسناً.', 'نعم.'],
  nl: ['Oké.', 'Ja.', 'Goed.'],
  de: ['Okay.', 'Ja.', 'Gut.'],
  fr: ['D\'accord.', 'Oui.', 'Très bien.'],
  es: ['Vale.', 'Sí.', 'Claro.'],
  it: ['Va bene.', 'Sì.', 'Certo.'],
  pt: ['Certo.', 'Sim.', 'Tá bom.'],
};
const BARGE_IN_MS = 650; // their voice this long while the agent talks interrupts it (short reactions like "mm" or "ok" do not)
const MIN_UTTERANCE_MS = 300;
const SILENCE_HANGUP_MS = 25_000;
const END_TOKEN = '[END CALL]';

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English', ar: 'Arabic', nl: 'Dutch', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese', hi: 'Hindi', ja: 'Japanese', zh: 'Chinese', tr: 'Turkish',
};
export const languageName = (code: string) => LANGUAGE_NAMES[code] ?? code;

export function callPrompt(input: ConversationInput): string {
  const language = input.language ?? 'en';
  return [
    `You are ${input.agentName}, an AI assistant${input.ownerName ? ` working for ${input.ownerName}` : ''}, on a live WhatsApp voice call that you placed.`,
    `Your goal for this call: ${input.goal}`,
    input.context ? `What you know for this call: ${input.context}` : '',
    'How to talk:',
    '- Everything you write is spoken aloud immediately. Speak like a person on the phone: one or two short sentences per turn, then let them answer.',
    '- No markdown, lists, emoji, links or stage directions. Spell out numbers and times the way you would say them.',
    '- Start by greeting them and saying who you are and who you are calling for, then get to the point.',
    `- Speak ${languageName(language)} for the whole call, even if a transcript of their words looks like another language: speech recognition sometimes mishears short phrases. Only switch if they clearly ask you to speak another language; then start that reply with [lang:xx] (the two-letter code, for example [lang:ar]) and keep speaking that language.`,
    '- If they ask whether you are an AI, say yes, honestly.',
    '- Stay within your goal. Never agree to payments, contracts, sharing private information or commitments beyond the goal; say you will check and get back to them.',
    '- If you did not catch what they said, ask them to repeat it.',
    `- When the goal is reached, or they want to end the call, say a short goodbye and finish that reply with ${END_TOKEN}.`,
    '- Lines in square brackets from the system (like [call connected]) are not spoken by them.',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Splits streamed text into sentences as soon as each one is complete. */
export class SentenceSplitter {
  private buffer = '';
  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    const re = /[^.!?…؟]*[.!?…؟]+["')\]]?(\s+|$)/y;
    let match: RegExpExecArray | null;
    let consumed = 0;
    re.lastIndex = 0;
    while ((match = re.exec(this.buffer)) && match[0].length) {
      // Only cut where the sentence end is followed by space (or more text will tell).
      if (!/\s$/.test(match[0]) && re.lastIndex === this.buffer.length) break;
      out.push(match[0].trim());
      consumed = re.lastIndex;
    }
    this.buffer = this.buffer.slice(consumed);
    // A long first clause is spoken at its comma, so the agent starts talking sooner.
    if (!out.length && !this.spoke) {
      const clause = /^(.{25,}?[,;:—])\s+/.exec(this.buffer);
      if (clause && clause[1].split(/\s+/).length >= 6) {
        out.push(clause[1].trim());
        this.buffer = this.buffer.slice(clause[0].length);
      }
    }
    if (out.length) this.spoke = true;
    return out.filter(Boolean);
  }
  private spoke = false;
  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest ? [rest] : [];
  }
}

const rms = (buf: Buffer) => {
  let sum = 0;
  const n = Math.floor(buf.length / 2);
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / Math.max(1, n));
};

export function wav(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Energy-based voice activity detection with an adaptive noise floor. Feeds 20 ms frames,
 * calls back when someone starts talking and with each finished utterance.
 */
export class Listener {
  private noise = 200;
  private voiced = 0;
  private quietMs = 0;
  private speaking = false;
  private speechMs = 0;
  private utterance: Buffer[] = [];
  private preroll: Buffer[] = [];
  private rest = Buffer.alloc(0);
  private paused = false;
  lastVoiceAt = 0;

  constructor(
    private on: {
      start(): void;
      /** While they keep talking: milliseconds of speech so far. */
      talking(ms: number): void;
      /** A short pause: they may be done; transcription can start early. */
      pause?(pcm: Buffer): void;
      /** They are done. `same` means nothing was said since the last pause. */
      end(pcm: Buffer, same: boolean): void;
    },
  ) {}

  feed(chunk: Buffer) {
    let data = Buffer.concat([this.rest, chunk]);
    while (data.length >= FRAME) {
      this.frame(data.subarray(0, FRAME));
      data = data.subarray(FRAME);
    }
    this.rest = Buffer.from(data);
  }

  private frame(frame: Buffer) {
    const level = rms(frame);
    const threshold = Math.max(450, this.noise * 3);
    const voice = level > threshold;
    if (!voice && !this.speaking) this.noise = this.noise * 0.98 + level * 0.02;
    if (!this.speaking) {
      this.preroll.push(frame);
      if (this.preroll.length > 10) this.preroll.shift();
      this.voiced = voice ? this.voiced + 1 : 0;
      if (this.voiced >= SPEECH_START_FRAMES) {
        this.speaking = true;
        this.quietMs = 0;
        this.speechMs = this.voiced * 20;
        this.utterance = [...this.preroll];
        this.preroll = [];
        this.lastVoiceAt = Date.now();
        this.on.start();
      }
      return;
    }
    this.utterance.push(frame);
    if (voice) {
      this.quietMs = 0;
      this.paused = false;
      this.speechMs += 20;
      this.lastVoiceAt = Date.now();
      this.on.talking(this.speechMs);
    } else {
      this.quietMs += 20;
      if (this.quietMs === EARLY_MS - (EARLY_MS % 20) && this.speechMs >= MIN_UTTERANCE_MS) {
        this.paused = true;
        this.on.pause?.(Buffer.concat(this.utterance));
      }
      if (this.quietMs >= END_SILENCE_MS) {
        const pcm = Buffer.concat(this.utterance);
        this.speaking = false;
        this.voiced = 0;
        this.utterance = [];
        if (this.speechMs >= MIN_UTTERANCE_MS) this.on.end(pcm, this.paused);
        this.paused = false;
      }
    }
  }
}


export class Conversation {
  readonly live: LiveCall;
  private ended = false;
  private brain!: Brain;
  /** Resolves when they pick up: the greeting is written and synthesized while it rings, then waits for this. */
  private connected: Promise<void>;
  private markConnected!: () => void;
  private endedPromise: Promise<void>;
  private markEnded!: () => void;
  private mic: { child: ChildProcessWithoutNullStreams; stop: () => Promise<void> } | null = null;
  private speakingUntil = 0;
  private speechQueue: Promise<void> = Promise.resolve();
  private generation = 0;
  private interruptedNote = false;
  private hangupAfterSpeech = false;
  private replyText = '';
  private replyStarted = 0;
  private lastActivity = Date.now();
  private language: string;
  private summaryWaiter: ((text: string) => void) | null = null;
  /** Generations with speech already queued or played, so a filler never lands after the answer. */
  private answeredGen = -1;
  private fillerCache = new Map<string, Promise<Buffer | null>>();
  private lastFiller = '';

  private fillerAudio(text: string) {
    const key = `${this.language}:${text}`;
    if (!this.fillerCache.has(key))
      this.fillerCache.set(key, this.deps.voice.speakPcm(text, this.language, this.input.voice).catch(() => null));
    return this.fillerCache.get(key)!;
  }

  /** Prepares this language's short acknowledgements so they play instantly when needed. */
  private warmFillers() {
    for (const text of FILLERS[this.language] ?? FILLERS.en) void this.fillerAudio(text);
  }

  /** The answer is taking a while: a short "Mm-hm" so they know they were heard. */
  private filler(generation: number) {
    if (this.ended || !this.mic || generation !== this.generation || this.answeredGen >= generation) return;
    const options = (FILLERS[this.language] ?? FILLERS.en).filter((f) => f !== this.lastFiller);
    const text = options[Math.floor(Math.random() * options.length)];
    this.lastFiller = text;
    this.speechQueue = this.speechQueue.then(async () => {
      const pcm = await this.fillerAudio(text);
      if (!pcm || generation !== this.generation || this.answeredGen >= generation || this.ended || !this.mic) return;
      this.speakingUntil = Math.max(this.speakingUntil, Date.now()) + (pcm.length / 48_000) * 1000;
      this.mic.child.stdin.write(pcm);
    });
  }

  constructor(
    private agent: Agent,
    private input: ConversationInput,
    private deps: { voice: Voice; log: Logger; spawn: Spawn; claudeToken?: string; brain?: BrainFactory },
  ) {
    this.language = input.language ?? 'en';
    this.connected = new Promise((resolve) => (this.markConnected = resolve));
    this.endedPromise = new Promise((resolve) => (this.markEnded = resolve));
    this.live = { id: randomUUID(), agentId: agent.id, to: input.to, state: 'dialing', turns: [], startedAt: Date.now() };
  }

  private turn(who: Turn['who'], text: string, interrupted = false) {
    if (!text.trim()) return;
    this.live.turns.push({ who, text: text.trim(), at: Date.now(), ...(interrupted ? { interrupted } : {}) });
    this.lastActivity = Date.now();
  }

  /** The model that writes the agent's side of the conversation, kept running for the whole call. */
  private startBrain() {
    const factory = this.deps.brain ?? claudeBrain(this.deps.spawn, this.deps.claudeToken ?? '', this.deps.log);
    let splitter = new SentenceSplitter();
    let generation = this.generation;
    this.brain = factory(callPrompt(this.input), {
      start: () => {
        splitter = new SentenceSplitter();
        generation = this.generation;
        this.replyText = '';
        this.replyStarted = Date.now();
      },
      delta: (text) => {
        // A reply to a turn that was interrupted is no longer wanted.
        if (generation !== this.generation) return;
        this.replyText += text;
        if (this.summaryWaiter) return;
        for (const sentence of splitter.push(text)) this.say(sentence, generation);
      },
      done: (text) => {
        if (this.summaryWaiter) {
          const resolve = this.summaryWaiter;
          this.summaryWaiter = null;
          resolve((this.replyText || text).trim());
          return;
        }
        if (generation !== this.generation) return;
        for (const sentence of splitter.flush()) this.say(sentence, generation);
        const reply = this.replyText || text;
        this.turn('agent', reply.replace(END_TOKEN, '').replace(/\[lang:[a-z]{2}\]\s*/gi, '').trim());
        if (reply.includes(END_TOKEN)) this.hangupAfterSpeech = true;
        this.deps.log.info({ component: 'call', firstWordsMs: this.replyStarted ? Date.now() - this.replyStarted : null }, 'Call reply written');
      },
    });
  }

  private tell(text: string) {
    if (this.ended && !this.summaryWaiter) return;
    this.brain.send(text);
  }

  /** Queues one sentence: synthesized while the previous one plays, then streamed into the call. */
  private say(sentence: string, generation: number) {
    const tag = /^\s*\[lang:([a-z]{2})\]\s*/i.exec(sentence);
    if (tag) {
      // The only way the call changes language: the assistant switching because they asked.
      this.language = tag[1].toLowerCase();
      this.deps.log.info({ component: 'call', language: this.language }, 'Call switched language on request');
      this.warmFillers();
    }
    const clean = (tag ? sentence.slice(tag[0].length) : sentence).replace(END_TOKEN, '').trim();
    if (!clean) return;
    this.answeredGen = Math.max(this.answeredGen, generation);
    const audio = this.deps.voice.speakPcm(clean, this.language, this.input.voice).catch((error) => {
      this.deps.log.warn({ component: 'call', err: error }, 'Could not speak a sentence');
      return null;
    });
    this.speechQueue = this.speechQueue.then(async () => {
      const pcm = await audio;
      // The greeting is ready while it still rings; it plays the moment they pick up.
      await Promise.race([this.connected, this.endedPromise]);
      if (!pcm || generation !== this.generation || this.ended || !this.mic) return;
      const seconds = pcm.length / 48_000;
      const now = Date.now();
      this.speakingUntil = Math.max(this.speakingUntil, now) + seconds * 1000;
      this.mic.child.stdin.write(pcm);
      this.lastActivity = Date.now();
      // Wait until this sentence has (nearly) played before queueing the next one, so an
      // interruption has little audio left to cut.
      await new Promise((r) => setTimeout(r, Math.max(0, this.speakingUntil - Date.now() - 250)));
    });
  }

  private startMic() {
    this.mic = this.deps.spawn(['pacat', '-d', 'agent_voice', '--raw', '--format=s16le', '--rate=24000', '--channels=1', '--latency-msec=60']);
    this.mic.child.stdin.on('error', () => undefined);
  }

  /** Their voice cut in: stop talking right away and let them speak. */
  private interrupt() {
    if (Date.now() > this.speakingUntil) return;
    this.generation++;
    this.speakingUntil = 0;
    this.interruptedNote = true;
    const old = this.mic;
    this.startMic();
    void old?.stop();
    const last = this.live.turns.at(-1);
    if (last?.who === 'agent') last.interrupted = true;
    this.deps.log.info({ component: 'call' }, 'Interrupted by the other side');
  }

  private hangupNow: () => void = () => undefined;
  /** Ends the call now (the owner pressed Hang up). */
  hangup() {
    this.hangupNow();
  }

  /** Runs the call to its end. */
  async run(dial: (onEvent: (e: Record<string, unknown>) => void) => { hangup: () => void; done: Promise<void> }): Promise<ConversationResult> {
    const started = Date.now();
    let endedBy: ConversationResult['endedBy'] = null;
    let error: string | undefined;
    let answered = false;
    let speaker: { child: ChildProcessWithoutNullStreams; stop: () => Promise<void> } | null = null;
    let timers: NodeJS.Timeout[] = [];
    const maxMs = Math.min(Math.max(this.input.maxMinutes ?? 5, 1), 20) * 60_000;
    let hangupCall: (() => void) | null = null;
    this.hangupNow = () => {
      endedBy ??= 'us';
      hangupCall?.();
    };
    this.startBrain();
    // Write the greeting while it rings, so it plays the moment they answer.
    this.tell('[call ringing] They have not picked up yet. Write your greeting now: it plays the moment they answer.');
    const finished = new Promise<void>((resolve) => {
      const call = dial((event) => {
        if (event.event === 'connected') this.live.connectedAt = Date.now();
        if (event.event === 'connected') {
          answered = true;
          this.live.state = 'connected';
          this.startMic();
          speaker = this.deps.spawn(['parec', '-d', 'call_out.monitor', '--raw', '--format=s16le', '--rate=16000', '--channels=1', '--latency-msec=40']);
          const listener = new Listener({
            start: () => undefined,
            talking: (ms) => {
              if (ms >= BARGE_IN_MS) this.interrupt();
            },
            pause: (pcm) => {
              this.early = this.transcribe(pcm);
            },
            end: (pcm, same) => {
              const early = same ? this.early : null;
              this.early = null;
              void this.heard(early ?? this.transcribe(pcm));
            },
          });
          speaker.child.stdout.on('data', (b: Buffer) => listener.feed(b));
          this.lastActivity = Date.now();
          this.markConnected();
          this.warmFillers();
          timers.push(
            setInterval(() => {
              if (this.hangupAfterSpeech && Date.now() > this.speakingUntil + 400) {
                endedBy = 'us';
                call.hangup();
              } else if (Date.now() - this.lastActivity > SILENCE_HANGUP_MS && Date.now() > this.speakingUntil) {
                endedBy = 'silence';
                call.hangup();
              } else if (Date.now() - started > maxMs) {
                endedBy = 'time';
                call.hangup();
              }
            }, 300),
          );
          timers.push(setTimeout(() => this.tell('[system] About thirty seconds left on this call: wrap up and say goodbye.'), Math.max(0, maxMs - 30_000)));
        } else if (event.event === 'ended') {
          endedBy ??= (event.by as ConversationResult['endedBy']) ?? 'them';
          resolve();
        } else if (event.event === 'unanswered') {
          resolve();
        } else if (event.event === 'error') {
          endedBy = 'error';
          error = String(event.error ?? 'The call failed.');
          resolve();
        }
      });
      hangupCall = () => call.hangup();
      void call.done.then(() => resolve());
    });
    await finished;
    this.ended = true;
    this.markEnded();
    // A greeting written for a call nobody answered was never said.
    if (!answered) this.live.turns = [];
    this.live.state = 'ended';
    for (const t of timers) clearTimeout(t);
    timers = [];
    await Promise.all([this.mic?.stop(), (speaker as { stop: () => Promise<void> } | null)?.stop()]);
    let summary = '';
    if (answered && this.live.turns.length) {
      summary = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve(''), 20_000);
        this.summaryWaiter = (text) => {
          clearTimeout(timer);
          resolve(text);
        };
        this.brain.send('[call ended] Not spoken. In two or three plain sentences for your owner: what was agreed or learned, and anything they need to follow up on.');
      });
    }
    await this.brain.close();
    return { answered, turns: this.live.turns, summary, endedBy, seconds: Math.round((Date.now() - started) / 1000), ...(error ? { error } : {}) };
  }

  private early: Promise<{ text: string; language: string }> | null = null;
  private transcribe(pcm: Buffer) {
    // Always the call's language: letting Whisper guess per sentence makes short phrases come out
    // as Turkish or Dutch, and the call would drift into that language and voice.
    const p = this.deps.voice.hear(wav(pcm, 16_000), this.language);
    p.catch(() => undefined);
    return p;
  }

  /** One finished utterance from them: write it down and pass it to the conversation. */
  private async heard(transcription: Promise<{ text: string; language: string }>) {
    if (this.ended) return;
    try {
      const { text, language } = await transcription;
      if (this.ended) return;
      if (!text || /^[\s.,!?…-]*$/.test(text)) return;
      void language;
      this.turn('them', text);
      this.generation++;
      const prefix = this.interruptedNote ? '(They interrupted you; you stopped talking.) ' : '';
      this.interruptedNote = false;
      this.tell(prefix + text);
      const generation = this.generation;
      setTimeout(() => this.filler(generation), FILLER_AFTER_MS);
    } catch (error) {
      this.deps.log.warn({ component: 'call', err: error }, 'Could not transcribe their words');
    }
  }
}

/** The conversation as text, for the agent and the chat. */
export function transcriptText(turns: Turn[], agentName: string): string {
  return turns.map((t) => `${t.who === 'agent' ? agentName : 'Them'}: ${t.text}${t.interrupted ? ' (interrupted)' : ''}`).join('\n');
}
