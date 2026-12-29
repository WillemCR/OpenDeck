import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Logger } from 'pino';
import type { Store } from './db.ts';
import type { Docker } from './docker.ts';
import { DEFAULT_WORKSPACE } from '../shared/types.ts';
import type { User } from '../shared/types.ts';

/**
 * People who sign in to OpenDeck. Everyone continues with OpenAI: Codex's device code sign-in
 * gives OpenDeck the person's ChatGPT tokens (auth.json), which identify them and run their agents
 * on their own ChatGPT plan. Tokens are encrypted at rest and only ever written into that person's
 * own agent computers.
 */

const SESSION_DAYS = 30;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const MAX_PENDING_LOGINS = 12;
const LOGIN_CONTAINER = 'opendeck-login';
export const SESSION_COOKIE = 'opendeck_session';

export type SignupMode = 'open' | 'approval' | 'closed';

export interface LoginStart {
  id: string;
  url: string;
  code: string;
  expiresAt: number;
}

export interface LoginState {
  state: 'pending' | 'done' | 'failed' | 'expired';
  error?: string;
  url?: string;
  code?: string;
  expiresAt?: number;
}

/** One device code sign-in in progress. Resolves with the auth.json Codex wrote. */
export interface DeviceLogin {
  url: string;
  code: string;
  done: Promise<string>;
  cancel(): void;
}

export interface DeviceLoginRunner {
  start(id: string): Promise<DeviceLogin>;
}

interface Pending {
  id: string;
  login: DeviceLogin;
  expiresAt: number;
  state: LoginState['state'];
  error?: string;
  /** Handed to the browser once, then forgotten. */
  sessionToken?: string;
  timer: NodeJS.Timeout;
}

interface Claims {
  subject: string;
  email: string;
  name: string;
  plan: string;
  accountId: string;
}

type Row = Record<string, unknown>;

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const tail = (s: string, lines = 4) => stripAnsi(s).trim().split('\n').filter(Boolean).slice(-lines).join(' ').slice(0, 500);
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Reads who signed in from Codex's auth.json identity token. Never returns the tokens. */
export function claimsFromAuth(authJson: string): Claims {
  const auth = JSON.parse(authJson) as { tokens?: { id_token?: string; account_id?: string } };
  const payload = auth.tokens?.id_token?.split('.')[1];
  if (!payload) throw new Error('The OpenAI sign-in returned no identity.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  const openai = (claims['https://api.openai.com/auth'] ?? {}) as Record<string, unknown>;
  const subject = String(openai.chatgpt_user_id ?? openai.user_id ?? claims.sub ?? '');
  if (!subject) throw new Error('The OpenAI sign-in returned no account id.');
  return {
    subject,
    email: typeof claims.email === 'string' ? claims.email : '',
    name: typeof claims.name === 'string' ? claims.name : '',
    plan: String(openai.chatgpt_plan_type ?? ''),
    accountId: String(openai.chatgpt_account_id ?? auth.tokens?.account_id ?? ''),
  };
}

function toUser(r: Row): User {
  return {
    id: String(r.id),
    email: String(r.email),
    name: String(r.name),
    plan: String(r.plan),
    role: r.role === 'admin' ? 'admin' : 'user',
    status: (['active', 'pending', 'disabled'].includes(String(r.status)) ? r.status : 'pending') as User['status'],
    createdAt: Number(r.created_at),
    lastSeenAt: Number(r.last_seen_at),
  };
}

export class Accounts {
  private key: Buffer;
  private pending = new Map<string, Pending>();

  constructor(
    private deps: {
      store: Store;
      dataDir: string;
      log: Logger;
      logins: DeviceLoginRunner;
    },
  ) {
    const db = deps.store.db;
    db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'pending',
  codex_auth TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);`);
    const cols = db.prepare('PRAGMA table_info(workspaces)').all() as Row[];
    if (!cols.some((c) => c.name === 'owner_id')) db.exec('ALTER TABLE workspaces ADD COLUMN owner_id TEXT');
    const userCols = db.prepare('PRAGMA table_info(users)').all() as Row[];
    if (!userCols.some((c) => c.name === 'composio_key')) db.exec('ALTER TABLE users ADD COLUMN composio_key TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS workspaces_owner ON workspaces(owner_id)');
    this.key = this.loadKey();
  }

  // ---------- encryption at rest ----------
  private loadKey(): Buffer {
    // On a server the key comes from the environment (a root-only file), not from the data folder.
    const fromEnv = process.env.OPENDECK_SECRET_KEY;
    if (fromEnv) {
      const key = Buffer.from(fromEnv, 'base64');
      if (key.length !== 32) throw new Error('OPENDECK_SECRET_KEY must be 32 bytes, base64 encoded.');
      return key;
    }
    const file = path.join(this.deps.dataDir, 'secret.key');
    try {
      const existing = fs.readFileSync(file);
      if (existing.length === 32) return existing;
    } catch {
      /* create below */
    }
    fs.mkdirSync(this.deps.dataDir, { recursive: true });
    const key = randomBytes(32);
    fs.writeFileSync(file, key, { mode: 0o600 });
    return key;
  }
  private encrypt(text: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
  }
  private decrypt(value: string): string | null {
    const [v, iv, tag, data] = value.split(':');
    if (v !== 'v1' || !iv || !tag || !data) return null;
    try {
      const authTag = Buffer.from(tag, 'base64');
      if (authTag.length !== 16) return null;
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'), { authTagLength: 16 });
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  private get db() {
    return this.deps.store.db;
  }
  private row(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).get(...(params as never[])) as Row | undefined;
  }
  private rows(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).all(...(params as never[])) as Row[];
  }
  private exec(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).run(...(params as never[]));
  }

  // ---------- platform policy ----------
  signupMode(): SignupMode {
    const v = this.deps.store.setting('signup_mode');
    return v === 'open' || v === 'closed' ? v : 'approval';
  }
  agentLimit(): number {
    return Math.max(0, Number(this.deps.store.setting('agents_per_user') ?? 3) || 0);
  }
  setPolicy(patch: { signupMode?: SignupMode; agentLimit?: number }) {
    if (patch.signupMode) this.deps.store.setSetting('signup_mode', patch.signupMode);
    if (patch.agentLimit !== undefined) this.deps.store.setSetting('agents_per_user', String(Math.min(Math.max(Math.round(patch.agentLimit), 0), 100)));
  }

  // ---------- users ----------
  users(): User[] {
    return this.rows('SELECT * FROM users ORDER BY created_at').map(toUser);
  }
  user(id: string): User | null {
    const r = this.row('SELECT * FROM users WHERE id = ?', id);
    return r ? toUser(r) : null;
  }
  update(id: string, patch: { role?: User['role']; status?: User['status'] }) {
    const user = this.user(id);
    if (!user) throw new Error('User not found.');
    const role = patch.role ?? user.role;
    const status = patch.status ?? user.status;
    if (user.role === 'admin' && (role !== 'admin' || status !== 'active') && this.users().filter((u) => u.role === 'admin' && u.status === 'active').length <= 1)
      throw new Error('OpenDeck needs at least one active admin.');
    this.exec('UPDATE users SET role = ?, status = ? WHERE id = ?', role, status, id);
    if (status !== 'active') this.exec('DELETE FROM sessions WHERE user_id = ?', id);
    return this.user(id)!;
  }
  /** Removes a person's account and sign-in. Their workspaces must already be gone. */
  removeUser(id: string) {
    this.update(id, { status: 'disabled' });
    this.exec('DELETE FROM sessions WHERE user_id = ?', id);
    this.exec('DELETE FROM users WHERE id = ?', id);
  }

  /** The person's ChatGPT sign-in (auth.json), decrypted. */
  codexAuth(userId: string): string | null {
    const r = this.row('SELECT codex_auth FROM users WHERE id = ?', userId);
    return typeof r?.codex_auth === 'string' ? this.decrypt(r.codex_auth) : null;
  }
  saveCodexAuth(userId: string, authJson: string) {
    this.exec('UPDATE users SET codex_auth = ? WHERE id = ?', this.encrypt(authJson), userId);
  }

  /** The person's own Composio key (encrypted at rest), used by all of their agents. */
  composioKey(userId: string): string | null {
    const r = this.row('SELECT composio_key FROM users WHERE id = ?', userId);
    return typeof r?.composio_key === 'string' ? this.decrypt(r.composio_key) : null;
  }
  setComposioKey(userId: string, key: string | null) {
    this.exec('UPDATE users SET composio_key = ? WHERE id = ?', key ? this.encrypt(key.trim()) : null, userId);
  }

  /** Creates or refreshes the account behind a completed OpenAI sign-in. */
  upsertFromAuth(authJson: string): User {
    const claims = claimsFromAuth(authJson);
    const now = Date.now();
    const existing = this.row('SELECT * FROM users WHERE subject = ?', claims.subject);
    if (existing) {
      this.exec('UPDATE users SET email = ?, name = ?, plan = ?, codex_auth = ?, last_seen_at = ? WHERE id = ?', claims.email, claims.name, claims.plan, this.encrypt(authJson), now, existing.id);
      return this.user(String(existing.id))!;
    }
    const first = !this.row('SELECT 1 FROM users LIMIT 1');
    const mode = this.signupMode();
    if (!first && mode === 'closed') throw new Error('OpenDeck is not taking new sign-ups right now.');
    const id = randomUUID();
    this.exec(
      'INSERT INTO users (id, subject, email, name, plan, role, status, codex_auth, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      claims.subject,
      claims.email,
      claims.name,
      claims.plan,
      first ? 'admin' : 'user',
      first || mode === 'open' ? 'active' : 'pending',
      this.encrypt(authJson),
      now,
      now,
    );
    this.deps.log.info({ component: 'accounts', userId: id, first }, first ? 'First account created (admin)' : 'Account created');
    this.ensureWorkspace(id);
    return this.user(id)!;
  }

  // ---------- workspaces ----------
  /** Every person starts with a workspace of their own; the first one adopts the default workspace. */
  ensureWorkspace(userId: string): string {
    const own = this.row('SELECT id FROM workspaces WHERE owner_id = ? ORDER BY created_at LIMIT 1', userId);
    if (own) return String(own.id);
    const unowned = this.row('SELECT id FROM workspaces WHERE id = ? AND owner_id IS NULL', DEFAULT_WORKSPACE);
    if (unowned) {
      this.exec('UPDATE workspaces SET owner_id = ? WHERE id = ?', userId, DEFAULT_WORKSPACE);
      return DEFAULT_WORKSPACE;
    }
    const workspace = this.deps.store.createWorkspace({ name: 'My agents' });
    this.claim(workspace.id, userId);
    return workspace.id;
  }
  claim(workspaceId: string, userId: string) {
    this.exec('UPDATE workspaces SET owner_id = ? WHERE id = ?', userId, workspaceId);
  }
  ownerOf(workspaceId: string): string | null {
    const r = this.row('SELECT owner_id FROM workspaces WHERE id = ?', workspaceId);
    return r && typeof r.owner_id === 'string' ? r.owner_id : null;
  }
  workspaceIds(userId: string): string[] {
    return this.rows('SELECT id FROM workspaces WHERE owner_id = ? ORDER BY created_at', userId).map((r) => String(r.id));
  }
  agentCount(userId: string): number {
    const r = this.row('SELECT COUNT(*) AS n FROM agents WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_id = ?)', userId);
    return Number(r?.n ?? 0);
  }
  /** The owner of an agent, through its workspace. */
  ownerOfAgent(agentId: string): string | null {
    const r = this.row('SELECT w.owner_id AS owner FROM agents a JOIN workspaces w ON w.id = a.workspace_id WHERE a.id = ?', agentId);
    return r && typeof r.owner === 'string' ? r.owner : null;
  }

  // ---------- sessions ----------
  createSession(userId: string): string {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.exec('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', hashToken(token), userId, now, now + SESSION_DAYS * 86_400_000);
    return token;
  }
  sessionUser(token: string | undefined): User | null {
    if (!token) return null;
    const r = this.row('SELECT u.*, s.expires_at AS s_expires FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?', hashToken(token));
    if (!r) return null;
    if (Number(r.s_expires) < Date.now()) {
      this.exec('DELETE FROM sessions WHERE id = ?', hashToken(token));
      return null;
    }
    const user = toUser(r);
    if (user.status === 'disabled') return null;
    if (Date.now() - user.lastSeenAt > 60_000) this.exec('UPDATE users SET last_seen_at = ? WHERE id = ?', Date.now(), user.id);
    return user;
  }
  endSession(token: string | undefined) {
    if (token) this.exec('DELETE FROM sessions WHERE id = ?', hashToken(token));
  }

  // ---------- continue with OpenAI ----------
  async startLogin(): Promise<LoginStart> {
    this.sweep();
    if ([...this.pending.values()].filter((p) => p.state === 'pending').length >= MAX_PENDING_LOGINS)
      throw new Error('Too many sign-ins are in progress. Try again in a few minutes.');
    const id = randomUUID();
    const login = await this.deps.logins.start(id);
    const expiresAt = Date.now() + LOGIN_TIMEOUT_MS;
    const entry: Pending = {
      id,
      login,
      expiresAt,
      state: 'pending',
      timer: setTimeout(() => {
        if (entry.state === 'pending') {
          entry.state = 'expired';
          entry.error = 'The sign-in code expired. Start again.';
          login.cancel();
        }
      }, LOGIN_TIMEOUT_MS),
    };
    entry.timer.unref();
    this.pending.set(id, entry);
    login.done.then(
      (authJson) => {
        if (entry.state !== 'pending') return;
        try {
          const user = this.upsertFromAuth(authJson);
          if (user.status === 'disabled') throw new Error('This account is disabled.');
          entry.sessionToken = this.createSession(user.id);
          entry.state = 'done';
        } catch (error) {
          entry.state = 'failed';
          entry.error = error instanceof Error ? error.message : String(error);
        }
        clearTimeout(entry.timer);
      },
      (error) => {
        if (entry.state !== 'pending') return;
        entry.state = 'failed';
        entry.error = error instanceof Error ? error.message : String(error);
        clearTimeout(entry.timer);
      },
    );
    return { id, url: login.url, code: login.code, expiresAt };
  }

  /** Where a sign-in stands. A finished one hands over its session token exactly once. */
  loginState(id: string): LoginState & { sessionToken?: string } {
    const entry = this.pending.get(id);
    if (!entry) return { state: 'expired', error: 'This sign-in is no longer active. Start again.' };
    const out: LoginState & { sessionToken?: string } = { state: entry.state, error: entry.error, url: entry.login.url, code: entry.login.code, expiresAt: entry.expiresAt };
    if (entry.state === 'done' && entry.sessionToken) {
      out.sessionToken = entry.sessionToken;
      entry.sessionToken = undefined;
      this.pending.delete(id);
    }
    return out;
  }

  cancelLogin(id: string) {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    if (entry.state === 'pending') entry.login.cancel();
    this.pending.delete(id);
  }

  private sweep() {
    for (const [id, entry] of this.pending)
      if (entry.state !== 'pending' && Date.now() > entry.expiresAt) this.pending.delete(id);
  }
}

/**
 * Runs `codex login --device-auth` in a small container of its own, one temporary CODEX_HOME per
 * sign-in, so nothing touches this Mac's own Codex sign-in.
 */
export class DockerDeviceLogins implements DeviceLoginRunner {
  private ready: Promise<void> | null = null;

  constructor(
    private docker: Docker,
    private options: { image: string; log: Logger },
  ) {}

  private ensure(): Promise<void> {
    this.ready ??= (async () => {
      const info = await this.docker.inspect(LOGIN_CONTAINER);
      if (info && info.state === 'running') return;
      if (info) await this.docker.run(['rm', '-f', LOGIN_CONTAINER], { timeoutMs: 30_000 });
      if (!(await this.docker.imageExists(this.options.image))) throw new Error(`The agent image ${this.options.image} is not built yet.`);
      await this.docker.check(
        ['run', '-d', '--name', LOGIN_CONTAINER, '--label', 'opendeck.managed=1', '--restart', 'unless-stopped', '--memory', '512m', '--no-healthcheck', '--entrypoint', 'sleep', this.options.image, 'infinity'],
        { timeoutMs: 120_000 },
      );
      this.options.log.info({ component: 'accounts' }, 'Sign-in computer created');
    })().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  async start(id: string): Promise<DeviceLogin> {
    await this.ensure();
    const home = `/tmp/logins/${id.replace(/[^a-z0-9-]/gi, '')}`;
    // The pid file lets a cancel stop exactly this sign-in (exec keeps the shell's pid).
    // The npm "codex" command is a Node wrapper whose native child outlives it, so run the native binary itself.
    const script = [
      'B=$(ls /usr/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-*/vendor/*/bin/codex 2>/dev/null | head -1)',
      'mkdir -p "$CODEX_HOME" && chmod 700 "$CODEX_HOME" && echo $$ > "$CODEX_HOME.pid"',
      `exec "\${B:-codex}" -c cli_auth_credentials_store='"file"' login --device-auth`,
    ].join('\n');
    const child: ChildProcessWithoutNullStreams = this.docker.spawn(['exec', '-i', '-u', 'agent', '-e', `CODEX_HOME=${home}`, LOGIN_CONTAINER, 'sh', '-c', script]);
    child.stdin.end();
    let output = '';
    const cleanup = () => void this.docker.run(['exec', '-u', 'agent', LOGIN_CONTAINER, 'rm', '-rf', '--', home, `${home}.pid`], { timeoutMs: 30_000 }).catch(() => undefined);
    const found = await new Promise<{ url: string; code: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`OpenAI sign-in did not start: ${tail(output) || 'no response from Codex'}`)), 30_000);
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
        reject(new Error(`OpenAI sign-in did not start: ${tail(output) || 'Codex exited'}`));
      });
    }).catch((error) => {
      child.kill('SIGTERM');
      cleanup();
      throw error;
    });
    const done = new Promise<string>((resolve, reject) => {
      child.on('close', async (code) => {
        try {
          if (code !== 0) {
            const detail = tail(output.split(found.code).pop() ?? '') || `Codex exited with ${code}`;
            throw new Error(
              /device/i.test(detail)
                ? `${detail}. Turn on "Device code authorization for Codex" in ChatGPT → Settings → Security, then try again.`
                : `The OpenAI sign-in did not complete: ${detail}`,
            );
          }
          const r = await this.docker.run(['exec', '-u', 'agent', LOGIN_CONTAINER, 'cat', `${home}/auth.json`], { timeoutMs: 15_000 });
          if (r.code !== 0) throw new Error('The OpenAI sign-in finished but left no credentials.');
          resolve(r.stdout.toString('utf8'));
        } catch (error) {
          reject(error);
        } finally {
          cleanup();
        }
      });
    });
    done.catch(() => undefined);
    return {
      ...found,
      done,
      cancel: () => {
        // Stop Codex inside the container first (its pid file goes with the cleanup), then the local client.
        void this.docker
          .run(['exec', '-u', 'agent', LOGIN_CONTAINER, 'sh', '-c', 'kill "$(cat "$1")" 2>/dev/null; rm -rf -- "$2" "$1"', 'sh', `${home}.pid`, home], { timeoutMs: 15_000 })
          .catch(() => undefined)
          .finally(() => child.kill('SIGTERM'));
      },
    };
  }
}
