import { afterEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { FakeVoice, harness, type Harness } from './helpers/harness.ts';
import { WhatsAppCalls, callsEnabled, describeCall, setCallsEnabled } from '../src/server/calls.ts';
import type { Computer } from '../src/server/computer.ts';
import type { Agent } from '../src/shared/types.ts';

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
});

/** A computer whose call driver answers as told; it records every command. */
function fakeComputer(answer: Record<string, unknown>) {
  const files = new Map<string, Buffer>();
  const commands: string[][] = [];
  const computer = {
    ensureRunning: async () => ({ container: 'running', health: 'healthy', desktopPort: 1, startedAt: null, error: null }),
    writeFile: async (_a: Agent, file: string, data: Buffer | string) => void files.set(file, Buffer.from(data)),
    readFile: async (_a: Agent, file: string) => files.get(file) ?? Buffer.from('RIFF-heard'),
    exec: async (_a: Agent, argv: string[]) => {
      commands.push(argv);
      const stdout = argv[0] === 'deck-wacall' ? JSON.stringify(argv[1] === 'status' ? { linked: true, state: 'linked' } : answer) : '';
      return { stdout: Buffer.from(stdout), stderr: '', code: 0 };
    },
  } as unknown as Computer;
  return { computer, files, commands };
}

describe('WhatsApp calls', () => {
  it('speaks the message in the agent\'s voice, then hears and writes down the answer', async () => {
    h = harness();
    const agent = h.platform.store.createAgent({ name: 'Caller' });
    h.platform.store.createChannel({ agentId: agent.id, kind: 'whatsapp', name: 'WA', config: { voiceId: 'bm_george' }, allowFrom: [], allowAll: false, autoReply: true, createdBy: 'owner' });
    const voice = new FakeVoice();
    voice.heard = 'Yes, three pm works for me.';
    const fake = fakeComputer({ ok: true, answered: true, recordedSeconds: 6, heardVoice: true });
    const calls = new WhatsAppCalls({ store: h.platform.store, computer: fake.computer, voice, log: pino({ level: 'silent' }) });
    const result = await calls.call(agent, { to: '+31 6 1234 5678', message: 'Hi, this is Rami\'s assistant. Can you meet at three pm?' });
    expect(result).toMatchObject({ answered: true, transcript: 'Yes, three pm works for me.' });
    expect(voice.said[0]).toMatchObject({ language: 'en', voice: 'bm_george' });
    const call = fake.commands.find((c) => c[0] === 'deck-wacall')!;
    expect(call.slice(0, 3)).toEqual(['deck-wacall', 'call', '31612345678']);
    expect(result.recording).toMatch(/outbox\/calls\/call-31612345678-.*\.mp3$/);
    expect(describeCall('+31612345678', result)).toContain('They said: "Yes, three pm works for me."');
  });

  it('reports a call nobody answered, and refuses numbers that are not numbers', async () => {
    h = harness();
    const agent = h.platform.store.createAgent({ name: 'Caller' });
    const calls = new WhatsAppCalls({ store: h.platform.store, computer: fakeComputer({ ok: true, answered: false, ringSeconds: 45 }).computer, voice: new FakeVoice(), log: pino({ level: 'silent' }) });
    const result = await calls.call(agent, { to: '+31612345678', message: 'Hello there' });
    expect(describeCall('+31612345678', result)).toBe('Called +31612345678 on WhatsApp: no answer after 45 s.');
    await expect(calls.call(agent, { to: 'mom', message: 'Hello' })).rejects.toThrow(/international format/);
    const failing = new WhatsAppCalls({ store: h.platform.store, computer: fakeComputer({ ok: false, error: 'WhatsApp Web is not linked on this computer.' }).computer, voice: new FakeVoice(), log: pino({ level: 'silent' }) });
    await expect(failing.call(agent, { to: '+31612345678', message: 'Hello' })).rejects.toThrow(/not linked/);
  });

  it('is off until the owner turns it on for an agent', () => {
    h = harness();
    const agent = h.platform.store.createAgent({ name: 'Caller' });
    expect(callsEnabled(h.platform.store, agent)).toBe(false);
    setCallsEnabled(h.platform.store, agent, true);
    expect(callsEnabled(h.platform.store, agent)).toBe(true);
  });
});
