import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import pino from 'pino';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Conversation, Listener, SentenceSplitter, callPrompt, transcriptText } from '../src/server/conversation.ts';
import { FakeVoice } from './helpers/harness.ts';
import { codexBrain } from '../src/server/call-brain.ts';
import type { Agent } from '../src/shared/types.ts';

/** A process stand-in: what is written to stdin is handed to `onInput`; `emit` writes stdout lines. */
function fakeProcess(onInput?: (line: string, emit: (o: unknown) => void) => void) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: () => child.emit('close', 0) }) as unknown as ChildProcessWithoutNullStreams;
  const written: Buffer[] = [];
  const emit = (o: unknown) => stdout.write(`${JSON.stringify(o)}\n`);
  let rest = '';
  stdin.on('data', (b: Buffer) => {
    written.push(b);
    if (!onInput) return;
    rest += b.toString();
    let i;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i);
      rest = rest.slice(i + 1);
      onInput(line, emit);
    }
  });
  return { child, written, emit, stop: async () => void child.emit('close', 0) };
}

/** Claude stand-in: answers each message with streamed text. */
function fakeBrain(reply: (msg: string, n: number) => string) {
  let n = 0;
  const seen: string[] = [];
  const proc = fakeProcess((line, emit) => {
    const msg = JSON.parse(line).message.content as string;
    seen.push(msg);
    const text = reply(msg, ++n);
    setTimeout(() => {
      emit({ type: 'stream_event', event: { type: 'message_start' } });
      for (const piece of text.match(/.{1,12}/gs) ?? []) emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: piece } } });
      emit({ type: 'result', result: text });
    }, 5);
  });
  return { ...proc, seen };
}

const tone = (ms: number, level: number) => {
  const buf = Buffer.alloc(32 * ms);
  for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(Math.round(Math.sin(i / 5) * level), i * 2);
  return buf;
};

describe('live call pieces', () => {
  it('cuts streamed text into sentences as soon as each ends', () => {
    const s = new SentenceSplitter();
    expect(s.push('Hi Sara, this is Caller. ')).toEqual(['Hi Sara, this is Caller.']);
    expect(s.push('Does Thursday at three')).toEqual([]);
    expect(s.push(' work? Great')).toEqual(['Does Thursday at three work?']);
    expect(s.flush()).toEqual(['Great']);
    expect(new SentenceSplitter().push('مرحبا؟ نعم ')).toEqual(['مرحبا؟']);
  });

  it('hears an utterance after a short silence, and ignores noise and clicks', () => {
    const heard: number[] = [];
    let talking = 0;
    const l = new Listener({ start: () => undefined, talking: (ms) => (talking = ms), end: (pcm) => heard.push(pcm.length) });
    l.feed(tone(500, 60)); // background noise
    l.feed(tone(40, 8000)); // a click, too short to be speech
    l.feed(tone(800, 60));
    expect(heard).toEqual([]);
    l.feed(tone(1200, 6000)); // someone talks for 1.2 s
    expect(talking).toBeGreaterThan(1000);
    l.feed(tone(900, 60)); // then is quiet
    expect(heard.length).toBe(1);
    expect(heard[0] / 32).toBeGreaterThan(1200);
  });

  it('tells the voice assistant its goal and limits', () => {
    const prompt = callPrompt({ to: '+31612345678', goal: 'Confirm Thursday 3 pm', context: 'Sara, dentist', agentName: 'Caller', ownerName: 'Rami' });
    expect(prompt).toContain('working for Rami');
    expect(prompt).toContain('Confirm Thursday 3 pm');
    expect(prompt).toContain('[END CALL]');
    expect(prompt).toMatch(/AI, say yes/);
  });
});

describe('a live conversation', () => {
  it('greets, listens, answers, and hangs up when the goal is reached', async () => {
    const voice = new FakeVoice();
    voice.heardQueue = ['Yes, Thursday at three works for me.'];
    const brain = fakeBrain((msg, n) => (n === 1 ? 'Hi Sara, this is Caller for Rami. Does Thursday at three work for you?' : n === 2 ? 'Great, see you Thursday. Goodbye! [END CALL]' : 'Thursday 3 pm is confirmed with Sara.'));
    const mic = fakeProcess();
    const speaker = fakeProcess();
    const procs: Record<string, ReturnType<typeof fakeProcess>> = {};
    const spawn = (argv: string[]) => {
      const p = argv[0] === 'claude' ? brain : argv[0] === 'pacat' ? mic : speaker;
      procs[argv[0]] = p;
      return { child: p.child, stop: p.stop };
    };
    const agent = { id: 'a1', name: 'Caller' } as Agent;
    const convo = new Conversation(agent, { to: '+31612345678', goal: 'Confirm Thursday 3 pm', agentName: 'Caller' }, { voice, log: pino({ level: 'silent' }), spawn, claudeToken: 't' });
    let hungUp = false;
    const result = await convo.run((onEvent) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));
      setTimeout(() => {
        onEvent({ event: 'connected' });
        // After the greeting has played (13 words of 0.2 s), Sara answers.
        setTimeout(() => {
          (speaker.child.stdout as PassThrough).write(tone(1000, 6000));
          (speaker.child.stdout as PassThrough).write(tone(900, 50));
        }, 3300);
      }, 10);
      return {
        hangup: () => {
          hungUp = true;
          onEvent({ event: 'ended', by: 'us' });
          resolveDone();
        },
        done,
      };
    });
    expect(hungUp).toBe(true);
    expect(result).toMatchObject({ answered: true, endedBy: 'us', summary: 'Thursday 3 pm is confirmed with Sara.' });
    expect(result.turns.map((t) => t.who)).toEqual(['agent', 'them', 'agent']);
    expect(result.turns[2].text).toBe('Great, see you Thursday. Goodbye!');
    expect(brain.seen[0]).toMatch(/call ringing/);
    expect(brain.seen[1]).toBe('Yes, Thursday at three works for me.');
    // Spoken sentence by sentence, in the chosen voice, into the call microphone.
    const fillers = ['Mm-hm.', 'Okay.', 'Right.', 'Sure.'];
    expect(voice.said.map((s) => s.text).filter((t) => !fillers.includes(t))).toEqual(['Hi Sara, this is Caller for Rami.', 'Does Thursday at three work for you?', 'Great, see you Thursday.', 'Goodbye!']);
    expect(Buffer.concat(mic.written).length).toBeGreaterThan(0);
    expect(transcriptText(result.turns, 'Caller')).toContain('Them: Yes, Thursday at three works for me.');
  }, 20_000);
});

describe('being interrupted', () => {
  it('stops talking the moment they speak over it, and tells the assistant', async () => {
    const voice = new FakeVoice();
    voice.heardQueue = ['Sorry, who is this?'];
    const brain = fakeBrain((msg, n) => (n === 1 ? 'Hi Sara, this is Caller calling for Rami about your appointment on Thursday afternoon at the clinic.' : n === 2 ? 'This is Caller, Rami\'s assistant. Goodbye! [END CALL]' : 'She asked who was calling.'));
    const mics: ReturnType<typeof fakeProcess>[] = [];
    const speaker = fakeProcess();
    const spawn = (argv: string[]) => {
      if (argv[0] === 'claude') return { child: brain.child, stop: brain.stop };
      if (argv[0] === 'pacat') {
        const p = fakeProcess();
        mics.push(p);
        return { child: p.child, stop: p.stop };
      }
      return { child: speaker.child, stop: speaker.stop };
    };
    const convo = new Conversation({ id: 'a1', name: 'Caller' } as Agent, { to: '+31612345678', goal: 'Confirm', agentName: 'Caller' }, { voice, log: pino({ level: 'silent' }), spawn, claudeToken: 't' });
    const result = await convo.run((onEvent) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));
      setTimeout(() => {
        onEvent({ event: 'connected' });
        // Sara talks over the greeting.
        setTimeout(() => {
          (speaker.child.stdout as PassThrough).write(tone(800, 6000));
          (speaker.child.stdout as PassThrough).write(tone(900, 50));
        }, 400);
      }, 10);
      return { hangup: () => (onEvent({ event: 'ended', by: 'us' }), resolveDone()), done };
    });
    expect(mics.length).toBe(2); // the first microphone stream was cut off and replaced
    expect(brain.seen[1]).toBe('(They interrupted you; you stopped talking.) Sorry, who is this?');
    expect(result.turns[0]).toMatchObject({ who: 'agent', interrupted: true });
    expect(result.turns.find((t) => t.who === 'them')?.text).toBe('Sorry, who is this?');
    expect(result.endedBy).toBe('us');
  }, 20_000);
});

describe('the call language', () => {
  async function talk(heard: string[], replies: (msg: string, n: number) => string) {
    const voice = new FakeVoice();
    const hints: Array<string | undefined> = [];
    voice.hear = async (_audio: Buffer, language?: string) => {
      hints.push(language);
      // Whisper misreads a short English phrase as Dutch.
      return { text: heard.shift() ?? '', language: 'nl' };
    };
    const brain = fakeBrain(replies);
    const speaker = fakeProcess();
    const spawn = (argv: string[]) => {
      if (argv[0] === 'claude') return { child: brain.child, stop: brain.stop };
      if (argv[0] === 'pacat') {
        const p = fakeProcess();
        return { child: p.child, stop: p.stop };
      }
      return { child: speaker.child, stop: speaker.stop };
    };
    const convo = new Conversation({ id: 'a1', name: 'Caller' } as Agent, { to: '+31612345678', goal: 'Chat', agentName: 'Caller' }, { voice, log: pino({ level: 'silent' }), spawn, claudeToken: 't' });
    const result = await convo.run((onEvent) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));
      setTimeout(() => {
        onEvent({ event: 'connected' });
        setTimeout(() => {
          (speaker.child.stdout as PassThrough).write(tone(800, 6000));
          (speaker.child.stdout as PassThrough).write(tone(900, 50));
        }, 1500);
      }, 10);
      return { hangup: () => (onEvent({ event: 'ended', by: 'us' }), resolveDone()), done };
    });
    return { voice, hints, result, brain };
  }

  it('stays in English with the same voice when speech recognition guesses another language', async () => {
    const { voice, hints, result } = await talk(['Smart.'], (msg, n) => (n === 1 ? 'Hi.' : n === 2 ? 'Thanks. Goodbye! [END CALL]' : 'Short test call.'));
    expect(hints).toEqual(['en']);
    expect(voice.said.every((s) => s.language === 'en')).toBe(true);
    expect(result.turns.map((t) => t.text)).toEqual(['Hi.', 'Smart.', 'Thanks. Goodbye!']);
  }, 20_000);

  it('switches only when the assistant does so on request, and never speaks the tag', async () => {
    const { voice, result, brain } = await talk(['Can we speak Arabic?'], (msg, n) => (n === 1 ? 'Hi.' : n === 2 ? '[lang:ar] مرحبا، بالتأكيد. مع السلامة! [END CALL]' : 'Switched to Arabic on request.'));
    expect(brain.seen[1]).toBe('Can we speak Arabic?');
    expect(voice.said.at(-1)).toMatchObject({ language: 'ar' });
    expect(voice.said.some((s) => s.text.includes('[lang'))).toBe(false);
    expect(result.turns.at(-1)?.text).toBe('مرحبا، بالتأكيد. مع السلامة!');
  }, 20_000);
});

describe('acknowledging while thinking', () => {
  it('says a short "Mm-hm" only when the answer is slow to start', async () => {
    const voice = new FakeVoice();
    voice.heardQueue = ['Can you tell me about Friday?'];
    const written: number[] = [];
    let n = 0;
    // The second reply takes 2 s to start, like a slow answer.
    const brain = fakeProcess((line, emit) => {
      n++;
      const text = n === 1 ? 'Hi.' : n === 2 ? 'Friday at ten is free. Goodbye! [END CALL]' : 'Asked about Friday.';
      setTimeout(() => {
        emit({ type: 'stream_event', event: { type: 'message_start' } });
        emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text } } });
        emit({ type: 'result', result: text });
      }, n === 2 ? 2000 : 5);
    });
    const speaker = fakeProcess();
    const spawn = (argv: string[]) => {
      if (argv[0] === 'claude') return { child: brain.child, stop: brain.stop };
      if (argv[0] === 'pacat') {
        const p = fakeProcess();
        p.child.stdin.on('data', (b: Buffer) => written.push(b.length));
        return { child: p.child, stop: p.stop };
      }
      return { child: speaker.child, stop: speaker.stop };
    };
    const convo = new Conversation({ id: 'a1', name: 'Caller' } as Agent, { to: '+31612345678', goal: 'Chat', agentName: 'Caller' }, { voice, log: pino({ level: 'silent' }), spawn, claudeToken: 't' });
    const said: string[] = [];
    const speak = voice.speakPcm.bind(voice);
    let callsAfterHeard = -1;
    voice.speakPcm = async (text: string, language: string, v?: string) => {
      said.push(text);
      return speak(text, language, v);
    };
    await convo.run((onEvent) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));
      setTimeout(() => {
        onEvent({ event: 'connected' });
        setTimeout(() => {
          callsAfterHeard = written.length;
          (speaker.child.stdout as PassThrough).write(tone(800, 6000));
          (speaker.child.stdout as PassThrough).write(tone(900, 50));
        }, 1000);
      }, 10);
      return { hangup: () => (onEvent({ event: 'ended', by: 'us' }), resolveDone()), done };
    });
    // After their question: a filler was played into the call before the slow answer.
    expect(written.length - callsAfterHeard).toBeGreaterThanOrEqual(2);
    expect(said).toContain('Friday at ten is free.');
  }, 20_000);
});

describe('Codex as the voice on the call', () => {
  it('runs the conversation through codex app-server, one turn per thing they say', async () => {
    const voice = new FakeVoice();
    voice.heardQueue = ['Yes, Thursday works.'];
    const requests: Array<{ method: string; params: any }> = [];
    let turns = 0;
    const codex = fakeProcess((line, emit) => {
      const m = JSON.parse(line);
      requests.push(m);
      if (m.method === 'initialize') emit({ id: m.id, result: { userAgent: 'codex' } });
      if (m.method === 'thread/start') emit({ id: m.id, result: { thread: { id: 'th-1' } } });
      if (m.method === 'turn/start') {
        emit({ id: m.id, result: { turn: { id: `t-${++turns}` } } });
        const text = turns === 1 ? 'Hi Sara, this is Caller. Does Thursday work?' : turns === 2 ? 'Great, see you then. Bye! [END CALL]' : 'Thursday is confirmed.';
        setTimeout(() => {
          emit({ method: 'turn/started', params: { threadId: 'th-1' } });
          for (const piece of text.match(/.{1,10}/gs) ?? []) emit({ method: 'item/agentMessage/delta', params: { threadId: 'th-1', delta: piece } });
          emit({ method: 'turn/completed', params: { threadId: 'th-1', turn: {} } });
        }, 5);
      }
    });
    const speaker = fakeProcess();
    const spawn = (argv: string[]) => {
      if (argv[0] === 'codex') return { child: codex.child, stop: codex.stop };
      if (argv[0] === 'pacat') {
        const p = fakeProcess();
        return { child: p.child, stop: p.stop };
      }
      return { child: speaker.child, stop: speaker.stop };
    };
    const log = pino({ level: 'silent' });
    const convo = new Conversation({ id: 'a1', name: 'Caller' } as Agent, { to: '+31612345678', goal: 'Confirm Thursday', agentName: 'Caller' }, { voice, log, spawn, brain: codexBrain(spawn, log, { model: 'gpt-6.2-sol' }) });
    const result = await convo.run((onEvent) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));
      // Rings for a moment: the greeting is ready before they answer.
      setTimeout(() => {
        onEvent({ event: 'connected' });
        setTimeout(() => {
          (speaker.child.stdout as PassThrough).write(tone(800, 6000));
          (speaker.child.stdout as PassThrough).write(tone(900, 50));
        }, 2500);
      }, 300);
      return { hangup: () => (onEvent({ event: 'ended', by: 'us' }), resolveDone()), done };
    });
    const thread = requests.find((r) => r.method === 'thread/start')!;
    expect(thread.params).toMatchObject({ model: 'gpt-6.2-sol', approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true });
    expect(thread.params.developerInstructions).toContain('Confirm Thursday');
    const sent = requests.filter((r) => r.method === 'turn/start').map((r) => r.params.input[0].text);
    expect(sent[0]).toMatch(/call ringing/);
    expect(sent[1]).toBe('Yes, Thursday works.');
    expect(result).toMatchObject({ answered: true, endedBy: 'us', summary: 'Thursday is confirmed.' });
    expect(result.turns.map((t) => t.text)).toEqual(['Hi Sara, this is Caller. Does Thursday work?', 'Yes, Thursday works.', 'Great, see you then. Bye!']);
  }, 20_000);
});
