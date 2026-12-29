import path from 'node:path';
import readline from 'node:readline';
import type { Logger } from 'pino';
import type { Store } from './db.ts';
import type { Computer } from './computer.ts';
import { WORKSPACE } from './computer.ts';
import type { Voice } from './voice.ts';
import type { Agent } from '../shared/types.ts';
import type { Settings } from './settings.ts';
import { codexBrain } from './call-brain.ts';
import { Conversation, transcriptText, type ConversationResult, type LiveCall } from './conversation.ts';

/**
 * WhatsApp voice calls placed from WhatsApp Web on the agent's own computer. The agent's message
 * is spoken with its chat voice into a virtual microphone; the other side is recorded and
 * written down. Step one of calling: say something, hear the answer, hang up.
 */

export interface CallResult {
  answered: boolean;
  /** What the other person said, transcribed. */
  transcript: string;
  /** The recording, on the agent's computer. */
  recording: string | null;
  ringSeconds?: number;
  recordedSeconds?: number;
}

export interface CallLinkState {
  linked: boolean;
  /** "qr" while waiting for a scan, "linking" while the QR is on the agent's desktop. */
  state: string;
  error?: string;
}

const parseLast = (stdout: string) => {
  const line = stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  if (!line) throw new Error(`The call driver gave no answer: ${stdout.trim().slice(-300) || 'no output'}`);
  return JSON.parse(line) as Record<string, unknown>;
};

/** Whether the owner turned on WhatsApp calls for this agent (its whatsapp_call tool). */
export const callsEnabled = (store: Store, agent: Agent) => store.setting(`wa_calls:${agent.id}`) === '1';
export const setCallsEnabled = (store: Store, agent: Agent, on: boolean) => store.setSetting(`wa_calls:${agent.id}`, on ? '1' : null);
/** The voice the agent speaks with on calls. */
export const callVoice = (store: Store, agent: Agent) => store.setting(`wa_calls_voice:${agent.id}`);
export const setCallVoice = (store: Store, agent: Agent, voice: string | null) => store.setSetting(`wa_calls_voice:${agent.id}`, voice);

export class WhatsAppCalls {
  private busy = new Set<string>();
  private linking = new Map<string, CallLinkState>();

  constructor(
    private deps: {
      store: Store;
      computer: Computer;
      voice: Voice;
      log: Logger;
      settings?: Settings;
      /** The agent owner's Codex sign-in (auth.json). */
      codexAuth?: (agent: Agent) => string | null;
    },
  ) {}

  private lives = new Map<string, LiveCall>();
  private current = new Map<string, Conversation>();

  /** Hangs up the conversation in progress on this agent's computer. */
  hangup(agent: Agent): boolean {
    const conversation = this.current.get(this.key(agent));
    conversation?.hangup();
    return !!conversation;
  }

  /** The conversation in progress (or just finished) on this agent's computer, for the dashboard. */
  live(agent: Agent): LiveCall | null {
    return this.lives.get(this.key(agent)) ?? null;
  }

  /**
   * A real two-way conversation: the agent talks and listens until the goal is reached, the other
   * side hangs up, or time runs out. Runs on the owner's Claude subscription (Haiku, streamed).
   */
  async converse(agent: Agent, input: { to: string; goal: string; context?: string; language?: string; maxMinutes?: number; ownerName?: string }): Promise<ConversationResult & { transcript: string }> {
    const { computer, voice, log } = this.deps;
    const key = this.key(agent);
    if (this.busy.has(key)) throw new Error('Another call is already in progress on this computer. Wait for it to finish.');
    if (this.linking.has(key)) throw new Error('WhatsApp Web is waiting for its QR code to be scanned.');
    const digits = input.to.replace(/[^\d]/g, '');
    if (digits.length < 7 || digits.length > 15) throw new Error('Give the number in international format, e.g. +31612345678.');
    // The call thinks with Codex, on the agent owner's own ChatGPT plan.
    const auth = this.deps.codexAuth?.(agent);
    if (!auth) throw new Error('This account has no OpenAI sign-in. Sign out of OpenDeck and continue with OpenAI again.');
    this.busy.add(key);
    try {
      await computer.ensureRunning(agent);
      await computer.writeFile(agent, '/home/agent/.codex/auth.json', auth);
      await computer.exec(agent, ['chmod', '600', '/home/agent/.codex/auth.json']).catch(() => undefined);
      let n = 0;
      const prefix = `call-${Date.now().toString(36)}`;
      const spawn = (argv: string[], env: Record<string, string> = {}) => {
        const runId = `${prefix}-${++n}`;
        const child = computer.spawnRun(agent, runId, argv, env);
        child.on('error', () => undefined);
        return {
          child,
          stop: async () => {
            await computer.cancelRun(agent, runId).catch(() => undefined);
            child.kill('SIGTERM');
          },
        };
      };
      const conversation = new Conversation(
        agent,
        { ...input, to: `+${digits}`, voice: this.voiceOf(agent), agentName: agent.name, maxMinutes: input.maxMinutes ?? 5 },
        { voice, log, spawn, brain: codexBrain(spawn, log, { model: process.env.CALL_MODEL || undefined, cwd: '/home/agent/workspace' }) },
      );
      this.lives.set(key, conversation.live);
      this.current.set(key, conversation);
      log.info({ component: 'calls', agentId: agent.id }, `Starting a WhatsApp conversation with +${digits}`);
      const result = await conversation.run((onEvent) => {
        const dialer = spawn(['deck-wacall', 'connect', digits, '--max', String((input.maxMinutes ?? 5) * 60 + 30), '--ring', '45']);
        const lines = readline.createInterface({ input: dialer.child.stdout });
        lines.on('line', (line) => {
          try {
            onEvent(JSON.parse(line));
          } catch {
            /* not an event */
          }
        });
        const done = new Promise<void>((resolve) => dialer.child.on('close', () => resolve()));
        return {
          hangup: () => {
            dialer.child.stdin.write('hangup\n');
          },
          done,
        };
      });
      conversation.live.summary = result.summary;
      log.info({ component: 'calls', agentId: agent.id, answered: result.answered, seconds: result.seconds, endedBy: result.endedBy, turns: result.turns.length }, `WhatsApp conversation with +${digits} finished`);
      return { ...result, transcript: transcriptText(result.turns, agent.name) };
    } finally {
      this.busy.delete(key);
      this.current.delete(key);
    }
  }

  /** One WhatsApp Web per computer: agents sharing a computer share it. */
  private key(agent: Agent) {
    return agent.ownComputer ? agent.id : `ws:${agent.workspaceId}`;
  }

  async status(agent: Agent): Promise<CallLinkState> {
    const pending = this.linking.get(this.key(agent));
    if (pending) return pending;
    if (this.busy.has(this.key(agent))) return { linked: true, state: 'in-call' };
    await this.deps.computer.ensureRunning(agent);
    const r = await this.deps.computer.exec(agent, ['deck-wacall', 'status'], { timeoutMs: 120_000 });
    if (!r.stdout.toString('utf8').trim() && /not found|no such file|executable file/i.test(`${r.stderr}`))
      return { linked: false, state: 'outdated', error: 'This computer was made before calling existed. Recreate it under Setup (its files and logins are kept), then link WhatsApp.' };
    const data = parseLast(r.stdout.toString('utf8'));
    return { linked: !!data.linked, state: String(data.state ?? 'unknown'), ...(data.error ? { error: String(data.error) } : {}) };
  }

  /** Opens WhatsApp Web on the agent's desktop; the owner scans the QR code in the Desktop tab. */
  async login(agent: Agent): Promise<CallLinkState> {
    const key = this.key(agent);
    if (this.linking.has(key)) return this.linking.get(key)!;
    if (this.busy.has(key)) throw new Error('A call is in progress on this computer.');
    await this.deps.computer.ensureRunning(agent);
    const state: CallLinkState = { linked: false, state: 'linking' };
    this.linking.set(key, state);
    void this.deps.computer
      .exec(agent, ['deck-wacall', 'login', '--wait', '300'], { timeoutMs: 420_000 })
      .then((r) => {
        const data = parseLast(r.stdout.toString('utf8'));
        this.deps.log.info({ component: 'calls', agentId: agent.id, linked: data.linked }, data.linked ? 'WhatsApp Web linked for calls' : 'WhatsApp Web link not finished');
      })
      .catch((error) => this.deps.log.warn({ component: 'calls', agentId: agent.id, err: error }, 'WhatsApp Web link failed'))
      .finally(() => this.linking.delete(key));
    return state;
  }

  /** The voice the agent speaks with on its WhatsApp channel, if it has one. */
  private voiceOf(agent: Agent): string | undefined {
    const chosen = callVoice(this.deps.store, agent);
    if (chosen) return chosen;
    const channel = this.deps.store.channels(agent.id).find((c) => c.kind === 'whatsapp' && c.config.voiceId);
    return channel?.config.voiceId;
  }

  async call(agent: Agent, input: { to: string; message: string; language?: string; listenSeconds?: number }): Promise<CallResult> {
    const { computer, voice, log } = this.deps;
    const key = this.key(agent);
    if (this.busy.has(key)) throw new Error('Another call is already in progress on this computer. Wait for it to finish.');
    if (this.linking.has(key)) throw new Error('WhatsApp Web is waiting for its QR code to be scanned.');
    const digits = input.to.replace(/[^\d]/g, '');
    if (digits.length < 7 || digits.length > 15) throw new Error('Give the number in international format, e.g. +31612345678.');
    const message = input.message.trim();
    if (!message) throw new Error('Say what the call should say.');
    this.busy.add(key);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const tmp = `/home/agent/.deck/calls/${stamp}`;
    const outbox = agent.ownComputer ? `${WORKSPACE}/outbox/calls` : `${WORKSPACE}/${agent.slug}/outbox/calls`;
    try {
      await computer.ensureRunning(agent);
      const language = input.language || (/[؀-ۿ]/.test(message) ? 'ar' : 'en');
      const spoken = await voice.speak(message, language, this.voiceOf(agent));
      await computer.writeFile(agent, `${tmp}/say.ogg`, spoken);
      const convert = await computer.exec(agent, ['ffmpeg', '-loglevel', 'error', '-y', '-i', `${tmp}/say.ogg`, '-ar', '48000', '-ac', '1', `${tmp}/say.wav`], { timeoutMs: 60_000 });
      if (convert.code !== 0) throw new Error(`Could not prepare the message audio: ${convert.stderr.slice(-200)}`);
      const listen = Math.min(Math.max(Math.round(input.listenSeconds ?? 30), 5), 120);
      log.info({ component: 'calls', agentId: agent.id }, `Placing a WhatsApp call to +${digits}`);
      const r = await computer.exec(agent, ['deck-wacall', 'call', digits, `${tmp}/say.wav`, `${tmp}/heard.wav`, '--listen', String(listen), '--ring', '45'], {
        timeoutMs: (45 + listen + 180) * 1000,
      });
      const data = parseLast(r.stdout.toString('utf8'));
      if (!data.ok) throw new Error(String(data.error ?? 'The call failed.'));
      if (!data.answered) {
        log.info({ component: 'calls', agentId: agent.id }, `WhatsApp call to +${digits} was not answered`);
        return { answered: false, transcript: '', recording: null, ringSeconds: Number(data.ringSeconds ?? 0) };
      }
      const recording = `${outbox}/call-${digits}-${stamp}.mp3`;
      await computer.exec(agent, ['mkdir', '-p', outbox]);
      await computer.exec(agent, ['ffmpeg', '-loglevel', 'error', '-y', '-i', `${tmp}/heard.wav`, '-ac', '1', '-b:a', '48k', recording], { timeoutMs: 120_000 });
      let transcript = '';
      try {
        const heard = await computer.readFile(agent, `${tmp}/heard.wav`);
        transcript = data.heardVoice ? (await voice.transcribe(heard)).text : '';
      } catch (error) {
        transcript = `(The answer could not be transcribed: ${error instanceof Error ? error.message : String(error)})`;
      }
      log.info({ component: 'calls', agentId: agent.id, seconds: data.recordedSeconds }, `WhatsApp call to +${digits} answered`);
      return { answered: true, transcript, recording, recordedSeconds: Number(data.recordedSeconds ?? 0) };
    } finally {
      this.busy.delete(key);
      void computer.exec(agent, ['rm', '-rf', '--', tmp]).catch(() => undefined);
    }
  }
}

/** Short report of a call, for the agent and the chat. */
export function describeCall(to: string, result: CallResult): string {
  if (!result.answered) return `Called ${to} on WhatsApp: no answer${result.ringSeconds ? ` after ${result.ringSeconds} s` : ''}.`;
  return [
    `Called ${to} on WhatsApp and delivered the message.`,
    result.transcript ? `They said: "${result.transcript}"` : 'They did not say anything that could be heard.',
    result.recording ? `Recording: ${result.recording} (${path.posix.basename(result.recording)})` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Report of a conversation for the agent and the chat. */
export function describeConversation(to: string, result: ConversationResult & { transcript: string }): string {
  if (result.error) return `The call to ${to} failed: ${result.error}`;
  if (!result.answered) return `Called ${to} on WhatsApp: no answer.`;
  const ended = { us: 'you ended it', them: 'they hung up', time: 'the time limit ended it', silence: 'it went silent', error: 'it failed', null: 'it ended' }[String(result.endedBy) as 'us'];
  return [`Talked with ${to} on WhatsApp for ${result.seconds} s (${ended}).`, result.summary ? `Summary: ${result.summary}` : '', '', 'Transcript:', result.transcript || '(nothing was said)']
    .filter((line, i) => line !== '' || i === 2)
    .join('\n');
}
