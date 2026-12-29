import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import pino from 'pino';
import { Bus } from '../../src/server/bus.ts';
import { createPlatform, type Platform } from '../../src/server/platform.ts';
import type { ConnectorFactory } from '../../src/server/channels/manager.ts';
import { loadConfig } from '../../src/server/config.ts';
import { agentPath, parseFind, type Computer, type ComputerStatus, type ExecOptions } from '../../src/server/computer.ts';
import type { ExecResult } from '../../src/server/docker.ts';
import type { Agent, BusEvent, ImageGenStatus } from '../../src/shared/types.ts';
import type { GenerateRequest, ImageGen } from '../../src/server/imagegen.ts';
import type { DeviceLoginRunner } from '../../src/server/accounts.ts';
import type { Voice } from '../../src/server/voice.ts';
import { createApi } from '../../src/server/api.ts';

/** A Codex auth.json for a ChatGPT account, with an unsigned identity token (tests only). */
export function fakeAuth(subject: string, email = `${subject}@example.com`, plan = 'plus') {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const idToken = `${part({ alg: 'none' })}.${part({ sub: `auth0|${subject}`, email, name: subject, 'https://api.openai.com/auth': { chatgpt_user_id: `user-${subject}`, chatgpt_account_id: `acct-${subject}`, chatgpt_plan_type: plan } })}.sig`;
  return JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: idToken, access_token: `access-${subject}`, refresh_token: `refresh-${subject}`, account_id: `acct-${subject}` }, last_refresh: new Date().toISOString() });
}

/** Speech without models: a fixed transcript, and "audio" that is the text it was asked to say. */
export class FakeVoice implements Voice {
  heard = 'what time is it';
  language = 'en';
  said: Array<{ text: string; language: string; voice?: string }> = [];
  async transcribe() {
    return { text: this.heard, language: this.language, duration: 2 };
  }
  async speak(text: string, language: string, voice?: string) {
    this.said.push({ text, language, voice });
    return Buffer.from(`OggS:${text}`);
  }
  async voices() {
    return [{ id: 'af_heart', name: 'Heart', description: 'Warm', gender: 'female', language: 'en' }, { id: 'bm_george', name: 'George', description: 'British', gender: 'male', language: 'en' }];
  }
  async sample(voice: string) {
    return Buffer.from(`ID3:${voice}`);
  }
  heardQueue: string[] = [];
  async hear(_audio?: Buffer, _language?: string) {
    return { text: this.heardQueue.shift() ?? '', language: this.language };
  }
  async speakPcm(text: string, language: string, voice?: string) {
    this.said.push({ text, language, voice });
    // 0.2 s of 24 kHz 16-bit silence per word, so playback takes time like real speech.
    return Buffer.alloc(9600 * Math.max(1, text.split(/\s+/).length));
  }
}

/** Device code sign-ins that finish when a test says so. */
export class FakeLogins implements DeviceLoginRunner {
  next: string | Error = fakeAuth('owner');
  finish = new Map<string, () => void>();
  async start(id: string) {
    const result = this.next;
    let resolve!: (v: string) => void;
    let reject!: (e: Error) => void;
    const done = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    done.catch(() => undefined);
    this.finish.set(id, () => (result instanceof Error ? reject(result) : resolve(result)));
    return { url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', done, cancel: () => reject(new Error('cancelled')) };
  }
}

const sessions = new WeakMap<Platform, string>();
/** The API as the harness owner sees it: every request carries their session cookie. */
export function testApi(platform: Platform, token = sessions.get(platform)) {
  const app = createApi(platform);
  const request = app.request.bind(app);
  app.request = ((input: string | Request | URL, init: RequestInit = {}, ...rest: unknown[]) => {
    const headers = new Headers(init.headers);
    if (token && !headers.has('cookie')) headers.set('cookie', `opendeck_session=${token}`);
    return (request as (...a: unknown[]) => unknown)(input, { ...init, headers }, ...rest);
  }) as typeof app.request;
  return app;
}

/** Image generation without Docker or ChatGPT: returns a fixed PNG and records requests. */
export class FakeImageGen implements ImageGen {
  signedIn = true;
  requests: GenerateRequest[] = [];
  async status(): Promise<ImageGenStatus> {
    return { available: true, signedIn: this.signedIn, account: this.signedIn ? 'owner@example.com' : undefined, busy: 0 };
  }
  async startLogin() {
    return { ...(await this.status()), login: { url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', expiresAt: Date.now() + 60_000 } };
  }
  cancelLogin() {}
  async signOut() {
    this.signedIn = false;
    return this.status();
  }
  async generate(request: GenerateRequest) {
    if (!this.signedIn) throw new Error('Image generation is not set up.');
    this.requests.push(request);
    return { data: Buffer.from('89504e470d0a1a0a', 'hex'), ext: 'png', seconds: 1 };
  }
}

export const FAKE_CODEX = path.resolve('tests/helpers/fake-codex.mjs');

/** Runs "the agent's computer" as a folder on this machine, so tests need no Docker. */
export class LocalComputer implements Computer {
  running = new Set<string>();
  children = new Map<string, ChildProcessWithoutNullStreams>();
  failStart = false;
  constructor(readonly root: string) {}

  local(agent: Agent, file: string) {
    return path.join(this.root, agent.id, agentPath(file));
  }
  async ensureRunning(agent: Agent): Promise<ComputerStatus> {
    if (this.failStart) throw new Error('docker daemon unavailable');
    this.running.add(agent.id);
    fs.mkdirSync(this.local(agent, '/home/agent/workspace'), { recursive: true });
    return this.status(agent);
  }
  async stop(agent: Agent) {
    this.running.delete(agent.id);
  }
  async remove(agent: Agent) {
    this.running.delete(agent.id);
  }
  async status(agent: Agent): Promise<ComputerStatus> {
    const on = this.running.has(agent.id);
    return { container: on ? 'running' : 'missing', health: on ? 'healthy' : 'none', desktopPort: on ? 6080 : null, startedAt: null, error: null };
  }
  async exec(agent: Agent, argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    const cwd = this.local(agent, '/home/agent/workspace');
    fs.mkdirSync(cwd, { recursive: true });
    // Rewrite container paths to this agent's folder.
    const mapped = argv.map((a) => (a.startsWith('/home/agent') ? this.local(agent, a) : a));
    return new Promise((resolve) => {
      const child = execFile(mapped[0], mapped.slice(1), { cwd, encoding: 'buffer', env: { ...process.env, ...options.env } }, (error, stdout, stderr) =>
        resolve({ stdout, stderr: stderr.toString(), code: error ? 1 : 0 }),
      );
      if (options.input !== undefined) child.stdin?.end(options.input);
    });
  }
  spawnRun(agent: Agent, runId: string, argv: string[], env: Record<string, string>) {
    const cwd = this.local(agent, '/home/agent/workspace');
    fs.mkdirSync(cwd, { recursive: true });
    const mappedEnv = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.startsWith('/home/agent') ? this.local(agent, v) : v]));
    const mappedArgs = argv.slice(1).map((a) => (a.startsWith('/home/agent') ? this.local(agent, a) : a));
    const child = spawn(process.execPath, [FAKE_CODEX, ...mappedArgs], { cwd, env: { ...process.env, ...mappedEnv } });
    this.children.set(runId, child);
    child.on('close', () => this.children.delete(runId));
    return child;
  }
  async cancelRun(_agent: Agent, runId: string) {
    this.children.get(runId)?.kill('SIGTERM');
  }
  async writeFile(agent: Agent, file: string, data: Buffer | string) {
    const target = this.local(agent, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  async readFile(agent: Agent, file: string) {
    return fs.readFileSync(this.local(agent, file));
  }
  async list(agent: Agent, dir: string) {
    const target = this.local(agent, dir);
    const lines = fs.readdirSync(target, { withFileTypes: true }).map((d) => {
      const stat = fs.statSync(path.join(target, d.name));
      return `${d.isDirectory() ? 'd' : 'f'}\t${stat.size}\t${stat.mtimeMs / 1000}\t${d.name}`;
    });
    return parseFind(lines.join('\n'), agentPath(dir));
  }
  async logs() {
    return 'container log line';
  }
}

export interface Harness {
  platform: Platform;
  /** The first account (an admin), who owns the default workspace. */
  ownerId: string;
  session: string;
  logins: FakeLogins;
  computer: LocalComputer;
  events: BusEvent[];
  dir: string;
  cleanup(): void;
}

export function harness(options: { token?: string | null; fetchImpl?: typeof fetch; imageGen?: ImageGen; connectors?: ConnectorFactory; voice?: Voice } = {}): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-test-'));
  const bus = new Bus();
  const events: BusEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const log = pino({ level: 'silent' });
  const config = { ...loadConfig({}), dataDir: dir };
  const computer = new LocalComputer(path.join(dir, 'computers'));
  const logins = new FakeLogins();
  const platform = createPlatform(config, log, bus, { computer, codexBin: 'codex', logins, voice: options.voice ?? new FakeVoice(), imageGen: options.imageGen ?? new FakeImageGen(), connectors: options.connectors, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
  platform.logFile = path.join(dir, 'test.log');
  const owner = platform.accounts.upsertFromAuth(fakeAuth('owner'));
  if (options.token === null) platform.store.db.prepare('UPDATE users SET codex_auth = NULL WHERE id = ?').run(owner.id);
  const session = platform.accounts.createSession(owner.id);
  sessions.set(platform, session);
  return {
    platform,
    ownerId: owner.id,
    session,
    logins,
    computer,
    events,
    dir,
    cleanup() {
      platform.scheduler.stop();
      void platform.channels.stopAll();
      platform.teams.stop();
      platform.store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function until<T>(fn: () => T | undefined | null | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}
