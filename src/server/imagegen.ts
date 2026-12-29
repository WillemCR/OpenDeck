import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Logger } from 'pino';
import type { Docker } from './docker.ts';
import type { ImageGenStatus } from '../shared/types.ts';

export type Aspect = 'square' | 'portrait' | 'landscape';

export interface GenerateRequest {
  prompt: string;
  aspect?: Aspect;
  /** Images the result should be based on (edit, restyle, keep a character or product). */
  references?: { name: string; data: Buffer }[];
}

export interface GeneratedImage {
  data: Buffer;
  ext: string;
  seconds: number;
}

/** Image generation on the owner's ChatGPT plan. */
export interface ImageGen {
  status(): Promise<ImageGenStatus>;
  startLogin(): Promise<ImageGenStatus>;
  cancelLogin(): void;
  signOut(): Promise<ImageGenStatus>;
  generate(request: GenerateRequest): Promise<GeneratedImage>;
}

export class ImageGenError extends Error {}

const CONTAINER = 'opendeck-imagegen';
const VOLUME = 'opendeck-imagegen-home';
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const GENERATE_TIMEOUT_MS = 6 * 60_000;
const MAX_PARALLEL = 2;
const ASPECTS: Record<Aspect, string> = {
  square: 'square (1:1)',
  portrait: 'portrait (2:3, taller than wide)',
  landscape: 'landscape (3:2, wider than tall)',
};

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const tail = (s: string, lines = 4) => stripAnsi(s).trim().split('\n').filter(Boolean).slice(-lines).join(' ').slice(0, 500);

/** Builds the instruction Codex gets. The owner's or agent's wording stays a quoted request. */
export function codexPrompt(request: GenerateRequest): string {
  return [
    `Use your image generation tool to create exactly one ${request.aspect ? ASPECTS[request.aspect] + ' ' : ''}image for the request below.`,
    request.references?.length
      ? `The attached image${request.references.length > 1 ? 's are' : ' is'} the reference: follow it as the request says (edit it, keep its subject, or match its style).`
      : '',
    'Do not run shell commands and do not write any files; the generated image is collected automatically. When the image is done, reply with one short sentence describing it.',
    '',
    'Image request:',
    request.prompt.trim(),
  ]
    .filter((line, i) => line || i > 2)
    .join('\n');
}

/** Pulls the outcome out of `codex exec --json` output. */
export function parseCodexEvents(jsonl: string): { threadId: string | null; error: string | null; message: string | null } {
  let threadId: string | null = null;
  let error: string | null = null;
  let message: string | null = null;
  for (const line of jsonl.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let event: Record<string, any>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') threadId = event.thread_id;
    if (event.type === 'error' || event.type === 'turn.failed') error = String(event.message ?? event.error?.message ?? 'Codex failed.');
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') message = event.item.text;
  }
  return { threadId, error, message };
}

function friendlyError(raw: string): string {
  if (/usage limit|rate limit|429/i.test(raw)) return `Your ChatGPT plan's image limit was reached for now. Try again later. (${raw})`;
  if (/401|unauthori[sz]ed|not logged in|login/i.test(raw)) return 'The ChatGPT sign-in for image generation expired. Sign in again in AgentDeck → Settings → Image generation.';
  return raw;
}

/**
 * Runs the Codex CLI, signed in with ChatGPT, in one dedicated container. Codex uses the owner's
 * ChatGPT plan for image generation. Keeping a single copy of the login avoids two programs
 * renewing the same refresh token, which would end the session.
 */
export class CodexImageGen implements ImageGen {
  private login: { child: ChildProcessWithoutNullStreams; url: string; code: string; expiresAt: number } | null = null;
  private lastError: string | undefined;
  private cached: { at: number; status: ImageGenStatus } | null = null;
  private running = 0;
  private waiting: Array<() => void> = [];
  private ready: Promise<void> | null = null;

  constructor(
    private docker: Docker,
    private options: { image: string; log: Logger },
  ) {}

  /** Creates or starts the container, and recreates it once if its image lacks Codex. */
  private ensure(): Promise<void> {
    this.ready ??= (async () => {
      const create = async () => {
        await this.docker.run(['rm', '-f', CONTAINER], { timeoutMs: 30_000 });
        await this.docker.check(
          ['run', '-d', '--name', CONTAINER, '--restart', 'unless-stopped', '--memory', '1g', '--no-healthcheck', '-v', `${VOLUME}:/home/agent`, '--entrypoint', 'sleep', this.options.image, 'infinity'],
          { timeoutMs: 120_000 },
        );
        this.options.log.info({ component: 'imagegen' }, 'Image generation computer created');
      };
      const info = await this.docker.inspect(CONTAINER);
      if (!info) await create();
      else if (info.state !== 'running') await this.docker.check(['start', CONTAINER], { timeoutMs: 60_000 });
      if ((await this.exec(['codex', '--version'], { timeoutMs: 30_000 })).code !== 0) {
        await create();
        if ((await this.exec(['codex', '--version'], { timeoutMs: 30_000 })).code !== 0)
          throw new ImageGenError('Codex is missing from the agent image. Rebuild it: Settings → Agent image → Rebuild.');
      }
    })().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  private exec(argv: string[], options: { input?: Buffer | string; timeoutMs?: number } = {}) {
    return this.docker.run(['exec', '-i', '-u', 'agent', '-w', '/home/agent', CONTAINER, ...argv], { timeoutMs: options.timeoutMs ?? 60_000, input: options.input });
  }

  async status(): Promise<ImageGenStatus> {
    const login = () => (this.login ? { url: this.login.url, code: this.login.code, expiresAt: this.login.expiresAt } : undefined);
    if (this.cached && Date.now() - this.cached.at < 30_000 && !this.login)
      return { ...this.cached.status, busy: this.running, error: this.cached.status.error ?? this.lastError, login: undefined };
    let status: ImageGenStatus;
    try {
      await this.ensure();
      const r = await this.exec(['codex', 'login', 'status'], { timeoutMs: 30_000 });
      const out = stripAnsi(`${r.stdout.toString('utf8')}\n${r.stderr}`);
      const signedIn = r.code === 0 && /logged in/i.test(out) && !/not logged in/i.test(out);
      status = { available: true, signedIn, account: signedIn ? await this.account() : undefined, busy: this.running };
    } catch (error) {
      status = { available: false, signedIn: false, busy: this.running, error: error instanceof Error ? error.message : String(error) };
    }
    this.cached = { at: Date.now(), status };
    return { ...status, login: login(), error: status.error ?? this.lastError };
  }

  /** The signed-in email, read from the identity token. Tokens never leave this function. */
  private async account(): Promise<string | undefined> {
    const r = await this.exec(['cat', '.codex/auth.json'], { timeoutMs: 15_000 }).catch(() => null);
    if (!r || r.code !== 0) return undefined;
    try {
      const auth = JSON.parse(r.stdout.toString('utf8')) as { tokens?: { id_token?: string } };
      const payload = auth.tokens?.id_token?.split('.')[1];
      if (!payload) return undefined;
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: string };
      return typeof claims.email === 'string' ? claims.email : undefined;
    } catch {
      return undefined;
    }
  }

  async startLogin(): Promise<ImageGenStatus> {
    await this.ensure();
    this.cancelLogin();
    this.lastError = undefined;
    const child = this.docker.spawn(['exec', '-i', '-u', 'agent', '-w', '/home/agent', CONTAINER, 'codex', 'login', '--device-auth']);
    child.stdin.end();
    let output = '';
    const found = await new Promise<{ url: string; code: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ImageGenError(`ChatGPT sign-in did not start: ${tail(output) || 'no response from Codex'}`)), 30_000);
      const onData = (chunk: Buffer) => {
        output += chunk.toString('utf8');
        const clean = stripAnsi(output);
        const url = /https:\/\/auth\.openai\.com\/\S*device\S*/.exec(clean)?.[0];
        const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(clean)?.[0];
        if (url && code) {
          clearTimeout(timer);
          resolve({ url, code });
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('close', () => {
        clearTimeout(timer);
        reject(new ImageGenError(`ChatGPT sign-in did not start: ${tail(output) || 'Codex exited'}`));
      });
    }).catch((error) => {
      child.kill('SIGTERM');
      this.lastError = error.message;
      throw error;
    });
    const login = { child, ...found, expiresAt: Date.now() + LOGIN_TIMEOUT_MS };
    this.login = login;
    const timer = setTimeout(() => {
      if (this.login === login) {
        this.lastError = 'The sign-in code expired. Start again.';
        this.cancelLogin();
      }
    }, LOGIN_TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (this.login !== login) return;
      this.login = null;
      this.cached = null;
      if (code === 0) {
        this.lastError = undefined;
        this.options.log.info({ component: 'imagegen' }, 'Signed in with ChatGPT for image generation');
      } else {
        this.lastError = `ChatGPT sign-in did not complete: ${tail(output.split(found.code).pop() ?? '') || `Codex exited with ${code}`}. If it mentions device code sign-in, turn on "Device code authorization for Codex" in ChatGPT → Settings → Security, then try again.`;
        this.options.log.warn({ component: 'imagegen', code }, 'ChatGPT sign-in for image generation failed');
      }
    });
    this.cached = null;
    return this.status();
  }

  cancelLogin() {
    const login = this.login;
    this.login = null;
    this.cached = null;
    if (login) {
      login.child.kill('SIGTERM');
      void this.exec(['pkill', '-f', 'codex login']).catch(() => undefined);
    }
  }

  async signOut(): Promise<ImageGenStatus> {
    this.cancelLogin();
    await this.ensure();
    await this.exec(['codex', 'logout'], { timeoutMs: 30_000 });
    this.cached = null;
    this.lastError = undefined;
    this.options.log.info({ component: 'imagegen' }, 'Signed out of ChatGPT for image generation');
    return this.status();
  }

  private async slot() {
    if (this.running >= MAX_PARALLEL) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.running++;
  }

  private release() {
    this.running--;
    this.waiting.shift()?.();
  }

  async generate(request: GenerateRequest): Promise<GeneratedImage> {
    await this.ensure();
    const status = await this.status();
    if (!status.signedIn) throw new ImageGenError('Image generation is not set up: the owner needs to sign in with ChatGPT in AgentDeck → Settings → Image generation.');
    await this.slot();
    const started = Date.now();
    const id = randomUUID();
    const dir = `/tmp/imagegen/${id}`;
    let threadId: string | null = null;
    try {
      await this.exec(['mkdir', '-p', dir]);
      const imageArgs: string[] = [];
      for (const [i, ref] of (request.references ?? []).entries()) {
        const ext = (/\.([a-z0-9]{1,5})$/i.exec(ref.name)?.[1] ?? 'png').toLowerCase();
        const file = `${dir}/reference-${i + 1}.${ext}`;
        await this.exec(['sh', '-c', 'cat > "$1"', 'sh', file], { input: ref.data, timeoutMs: 60_000 });
        imageArgs.push('--image', file);
      }
      const argv = ['codex', 'exec', ...imageArgs, '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--json', '-C', dir, '-'];
      const result = await this.exec(argv, { input: codexPrompt(request), timeoutMs: GENERATE_TIMEOUT_MS }).catch((error) => {
        throw new ImageGenError(/timed out/.test(String(error)) ? 'Image generation took longer than 6 minutes and was stopped.' : String(error));
      });
      const parsed = parseCodexEvents(result.stdout.toString('utf8'));
      threadId = parsed.threadId;
      if (!threadId) throw new ImageGenError(friendlyError(parsed.error ?? (tail(result.stderr) || `Codex exited with ${result.code}`)));
      const folder = `.codex/generated_images/${threadId}`;
      const listing = await this.exec(['sh', '-c', 'ls -t -- "$1" 2>/dev/null | grep -iE "\\.(png|jpe?g|webp)$" | head -1', 'sh', folder]);
      const name = listing.stdout.toString('utf8').trim();
      if (!name) throw new ImageGenError(friendlyError(parsed.error ?? (parsed.message ? `No image was made. Codex said: ${parsed.message}` : 'No image was made.')));
      const file = await this.exec(['cat', `${folder}/${name}`], { timeoutMs: 60_000 });
      if (file.code !== 0 || !file.stdout.length) throw new ImageGenError('The generated image could not be read.');
      const seconds = Math.round((Date.now() - started) / 1000);
      this.options.log.info({ component: 'imagegen', seconds, bytes: file.stdout.length }, 'Image generated');
      return { data: file.stdout, ext: (/\.([a-z]+)$/i.exec(name)?.[1] ?? 'png').toLowerCase().replace('jpeg', 'jpg'), seconds };
    } catch (error) {
      this.options.log.warn({ component: 'imagegen', err: error }, 'Image generation failed');
      throw error;
    } finally {
      this.release();
      void this.exec(['pkill', '-f', dir]).catch(() => undefined);
      void this.exec(['rm', '-rf', '--', dir, ...(threadId ? [`.codex/generated_images/${threadId}`] : [])]).catch(() => undefined);
    }
  }
}
