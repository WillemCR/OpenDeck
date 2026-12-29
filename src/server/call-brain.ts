import readline from 'node:readline';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Logger } from 'pino';

/**
 * What writes the agent's side of a live call: a model kept running for the whole call, fed each
 * thing the other person says, streaming its reply back so speech can start on the first sentence.
 * AgentDeck uses Claude on the owner's subscription; OpenDeck uses Codex on the person's ChatGPT plan.
 */
export interface BrainEvents {
  /** A reply began. */
  start(): void;
  /** More of the reply. */
  delta(text: string): void;
  /** The reply is complete. */
  done(text: string): void;
}

export interface Brain {
  send(text: string): void;
  close(): Promise<void>;
}

export type BrainFactory = (instructions: string, events: BrainEvents) => Brain;

export type Spawn = (argv: string[], env?: Record<string, string>) => { child: ChildProcessWithoutNullStreams; stop: () => Promise<void> };

/** Claude Code in stream-json mode (Haiku): about half a second to the first words. */
export function claudeBrain(spawn: Spawn, token: string, log: Logger, model = 'haiku'): BrainFactory {
  return (instructions, events) => {
    const proc = spawn(
      ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--model', model, '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--system-prompt', instructions],
      { CLAUDE_CODE_OAUTH_TOKEN: token, DISABLE_AUTOUPDATER: '1', IS_SANDBOX: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    );
    proc.child.stdin.on('error', () => undefined);
    proc.child.stderr.on('data', (b: Buffer) => log.debug({ component: 'call', err: b.toString().slice(0, 300) }, 'call brain stderr'));
    let text = '';
    readline.createInterface({ input: proc.child.stdout }).on('line', (line) => {
      let d: Record<string, any>;
      try {
        d = JSON.parse(line);
      } catch {
        return;
      }
      if (d.type === 'stream_event' && d.event?.type === 'message_start') {
        text = '';
        events.start();
      } else if (d.type === 'stream_event' && d.event?.delta?.type === 'text_delta') {
        text += String(d.event.delta.text);
        events.delta(String(d.event.delta.text));
      } else if (d.type === 'result') events.done(text || String(d.result ?? ''));
    });
    return {
      send: (message) => proc.child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: message } })}\n`),
      close: async () => {
        proc.child.stdin.end();
        await proc.stop();
      },
    };
  };
}

/**
 * Codex app-server (JSON-RPC over stdio), signed in with the person's ChatGPT plan: one thread for
 * the call, one turn per thing they say. Turns run one at a time; what arrives meanwhile waits.
 */
export function codexBrain(spawn: Spawn, log: Logger, options: { model?: string; cwd?: string } = {}): BrainFactory {
  return (instructions, events) => {
    const proc = spawn(['codex', 'app-server']);
    proc.child.stdin.on('error', () => undefined);
    proc.child.stderr.on('data', (b: Buffer) => log.debug({ component: 'call', err: b.toString().slice(0, 300) }, 'call brain stderr'));
    let nextId = 0;
    const pending = new Map<number, (result: any) => void>();
    const request = (method: string, params: unknown) =>
      new Promise<any>((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
        proc.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    let threadId: string | null = null;
    let busy = false;
    let text = '';
    const queue: string[] = [];
    const pump = () => {
      if (busy || !threadId || !queue.length) return;
      busy = true;
      text = '';
      const message = queue.shift()!;
      void request('turn/start', { threadId, input: [{ type: 'text', text: message, text_elements: [] }], effort: 'low' }).then((r) => {
        if (r?.message || r?.code) {
          log.warn({ component: 'call', err: r }, 'Codex refused a call turn');
          busy = false;
          events.done('');
          pump();
        }
      });
    };
    readline.createInterface({ input: proc.child.stdout }).on('line', (line) => {
      let m: Record<string, any>;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.id !== undefined && pending.has(m.id)) {
        const resolve = pending.get(m.id)!;
        pending.delete(m.id);
        resolve(m.result ?? m.error);
        return;
      }
      if (m.method === 'turn/started') events.start();
      else if (m.method === 'item/agentMessage/delta') {
        text += String(m.params?.delta ?? '');
        events.delta(String(m.params?.delta ?? ''));
      } else if (m.method === 'turn/completed') {
        busy = false;
        events.done(text);
        pump();
      }
    });
    void (async () => {
      await request('initialize', { clientInfo: { name: 'deck-call', version: '1.0.0' }, capabilities: null });
      proc.child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
      const started = await request('thread/start', {
        ...(options.model ? { model: options.model } : {}),
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: true,
        cwd: options.cwd ?? '/tmp',
        developerInstructions: instructions,
      });
      threadId = started?.thread?.id ?? null;
      if (!threadId) log.warn({ component: 'call', err: started }, 'Codex did not start a thread for the call');
      pump();
    })();
    return {
      send: (message) => {
        queue.push(message);
        pump();
      },
      close: async () => {
        proc.child.stdin.end();
        await proc.stop();
      },
    };
  };
}
