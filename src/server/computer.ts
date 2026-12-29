import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Logger } from 'pino';
import { Docker, DockerError, type ExecResult } from './docker.ts';
import type { Agent, ContainerState, FileEntry } from '../shared/types.ts';

export const HOME = '/home/agent';
export const WORKSPACE = `${HOME}/workspace`;

export interface ComputerStatus {
  container: ContainerState;
  health: 'healthy' | 'unhealthy' | 'starting' | 'none';
  desktopPort: number | null;
  startedAt: string | null;
  error: string | null;
}

export interface ExecOptions {
  env?: Record<string, string>;
  input?: Buffer | string;
  timeoutMs?: number;
  user?: 'agent' | 'root';
  cwd?: string;
  /** Most bytes of output to keep; 64 MB unless set. */
  maxBuffer?: number;
}

/** The largest file the dashboard reads out of a computer (a finished video, say). */
const READ_LIMIT = 1100 * 1024 * 1024;

/** The one regular file in a tar stream from `docker cp container:file -`. */
export function untarFile(tar: Buffer): Buffer {
  let at = 0;
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(header.subarray(124, 136).toString('latin1').replace(/\0[\s\S]*$/, '').trim() || '0', 8);
    const type = header[156];
    const start = at + 512;
    // '0' or NUL is a regular file; anything else (long names, pax headers, links) is skipped.
    if (type === 0x30 || type === 0) return Buffer.from(tar.subarray(start, start + size));
    at = start + Math.ceil(size / 512) * 512;
  }
  throw new DockerError('That path is not a file.');
}

/** An agent's own computer. Implemented with Docker; tests use a local stand-in. */
export interface Computer {
  ensureRunning(agent: Agent): Promise<ComputerStatus>;
  stop(agent: Agent, options?: { force?: boolean }): Promise<void>;
  remove(agent: Agent, options?: { purge?: boolean; force?: boolean }): Promise<void>;
  status(agent: Agent): Promise<ComputerStatus>;
  exec(agent: Agent, argv: string[], options?: ExecOptions): Promise<ExecResult>;
  /** Starts a long-running command whose output streams back; cancellable by run id. */
  spawnRun(agent: Agent, runId: string, argv: string[], env: Record<string, string>): ChildProcessWithoutNullStreams;
  cancelRun(agent: Agent, runId: string): Promise<void>;
  writeFile(agent: Agent, file: string, data: Buffer | string): Promise<void>;
  readFile(agent: Agent, file: string): Promise<Buffer>;
  list(agent: Agent, dir: string): Promise<FileEntry[]>;
  logs(agent: Agent, tail?: number): Promise<string>;
}

/** Resolves a user-supplied path to an absolute path inside the agent's home directory. */
export function agentPath(input: string): string {
  const raw = input.startsWith('/') ? input : path.posix.join(WORKSPACE, input);
  const resolved = path.posix.normalize(raw);
  if (resolved !== HOME && !resolved.startsWith(`${HOME}/`)) throw new Error('Paths must stay inside /home/agent.');
  if (resolved.includes('\0')) throw new Error('Invalid path.');
  return resolved;
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Container name of a workspace's shared computer. */
export function sharedName(workspaceId: string) {
  return `opendeck-shared-${workspaceId.replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase() || 'main'}`;
}

export class DockerComputer implements Computer {
  constructor(
    private docker: Docker,
    private options: {
      image: string;
      memoryMb: () => number;
      cpus?: () => number;
      hostAlias: string;
      log: Logger;
      /** Other agents on the same shared computer as this one. */
      sharers?: (agent: Agent) => Agent[];
      /** Docker network agent computers join, and the one host port they may reach (OpenDeck's agent MCP). */
      network?: string;
      mcpPort?: number;
    },
  ) {}

  /** Containers whose network lock is in place, by the start time it was applied for. */
  private locked = new Map<string, string>();
  private networkReady: Promise<void> | null = null;

  private ensureNetwork(): Promise<void> {
    const network = this.options.network;
    if (!network) return Promise.resolve();
    this.networkReady ??= (async () => {
      const r = await this.docker.run(['network', 'inspect', network], { timeoutMs: 15_000 });
      if (r.code !== 0) await this.docker.check(['network', 'create', '--label', 'opendeck.managed=1', network], { timeoutMs: 30_000 });
    })().catch((error) => {
      this.networkReady = null;
      throw error;
    });
    return this.networkReady;
  }

  /**
   * Agents run other people's instructions with sudo, so their computers must not reach this Mac or
   * its network: only the internet and OpenDeck's agent MCP port. The rules are applied from a helper
   * container that shares the agent's network; the agent's own container has no NET_ADMIN to undo them.
   */
  async lockNetwork(name: string, startedAt: string | null) {
    if (!this.options.network) return;
    const port = this.options.mcpPort ?? 4911;
    const alias = this.options.hostAlias;
    const script = [
      'set -e',
      `H=$(getent ahostsv4 ${alias} | awk 'NR==1{print $1}')`,
      'for T in iptables ip6tables; do',
      '  $T -N OPENDECK 2>/dev/null || $T -F OPENDECK',
      '  $T -C OUTPUT -j OPENDECK 2>/dev/null || $T -I OUTPUT 1 -j OPENDECK',
      '  $T -A OPENDECK -o lo -j RETURN',
      '  $T -A OPENDECK -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN',
      'done',
      `if [ -n "$H" ]; then iptables -A OPENDECK -d "$H" -p tcp --dport ${port} -j RETURN; iptables -A OPENDECK -d "$H" -j REJECT; fi`,
      'for N in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3; do iptables -A OPENDECK -d $N -j REJECT; done',
      'for N in fc00::/7 fe80::/10 ::1/128; do ip6tables -A OPENDECK -d $N -j REJECT; done',
      'echo locked',
    ].join('\n');
    const r = await this.docker.run(
      ['run', '--rm', '-u', 'root', '--network', `container:${name}`, '--cap-add', 'NET_ADMIN', '--cap-add', 'NET_RAW', '--entrypoint', 'sh', this.options.image, '-c', script],
      { timeoutMs: 60_000 },
    );
    if (r.code !== 0 || !r.stdout.toString('utf8').includes('locked')) {
      // Fail closed: a computer without its network lock does not keep running.
      await this.docker.run(['stop', '-t', '5', name], { timeoutMs: 30_000 }).catch(() => undefined);
      throw new Error(`Could not lock down the computer's network, so it was stopped: ${(r.stderr || r.stdout.toString('utf8')).trim().slice(-300)}`);
    }
    if (startedAt) this.locked.set(name, startedAt);
    this.options.log.info({ component: 'computer', container: name }, 'Network lock applied');
  }

  containerName(agent: Agent) {
    return agent.ownComputer ? `opendeck-${agent.slug}` : sharedName(agent.workspaceId);
  }
  volumeName(agent: Agent) {
    return agent.ownComputer ? `opendeck-${agent.id}` : `${sharedName(agent.workspaceId)}-home`;
  }

  private toStatus(info: Awaited<ReturnType<Docker['inspect']>>): ComputerStatus {
    if (!info) return { container: 'missing', health: 'none', desktopPort: null, startedAt: null, error: null };
    const states: ContainerState[] = ['created', 'running', 'restarting', 'paused', 'exited', 'dead'];
    const container = (states as string[]).includes(info.state) ? (info.state as ContainerState) : 'unknown';
    const health = (['healthy', 'unhealthy', 'starting'] as const).find((h) => h === info.health) ?? 'none';
    return {
      container,
      health,
      desktopPort: container === 'running' ? (info.ports['6080'] ?? null) : null,
      startedAt: info.startedAt,
      error: info.error || (container === 'exited' && info.exitCode ? `Exited with code ${info.exitCode}` : null),
    };
  }

  async status(agent: Agent): Promise<ComputerStatus> {
    const name = this.containerName(agent);
    const status = this.toStatus(await this.docker.inspect(name));
    // Docker restarts crashed computers by itself, with a fresh network: put the lock back.
    if (this.options.network && status.container === 'running' && status.startedAt && this.locked.get(name) !== status.startedAt)
      void this.lockNetwork(name, status.startedAt).catch((error) => this.options.log.error({ component: 'computer', container: name, err: error }, 'Network lock failed'));
    return status;
  }

  async ensureRunning(agent: Agent): Promise<ComputerStatus> {
    const status = await this.startContainer(agent);
    const name = this.containerName(agent);
    if (this.options.network && this.locked.get(name) !== status.startedAt) await this.lockNetwork(name, status.startedAt);
    return status;
  }

  private async startContainer(agent: Agent): Promise<ComputerStatus> {
    const name = this.containerName(agent);
    await this.ensureNetwork();
    let info = await this.docker.inspect(name);
    if (!info) {
      if (!(await this.docker.imageExists(this.options.image)))
        throw new Error(`The agent image ${this.options.image} is not built yet. Build it from Settings.`);
      this.options.log.info({ component: 'computer', agentId: agent.id }, `Creating computer ${name}`);
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      await this.docker.check(
        [
          'run',
          '-d',
          '--name',
          name,
          '--hostname',
          agent.ownComputer ? agent.slug.slice(0, 63) : 'shared',
          '--label',
          'opendeck.managed=1',
          '--label',
          agent.ownComputer ? `opendeck.agent=${agent.id}` : `opendeck.shared=${agent.workspaceId}`,
          '-v',
          `${this.volumeName(agent)}:${HOME}`,
          '-p',
          '127.0.0.1::6080',
          '--add-host',
          `${this.options.hostAlias}:host-gateway`,
          ...(this.options.network ? ['--network', this.options.network] : []),
          '--shm-size',
          '1g',
          '--memory',
          `${this.options.memoryMb()}m`,
          ...(this.options.cpus ? ['--cpus', String(this.options.cpus()), '--pids-limit', '4096'] : []),
          '--restart',
          'unless-stopped',
          '-e',
          `TZ=${tz}`,
          '-e',
          `AGENTDECK_AGENT=${agent.ownComputer ? agent.slug : 'shared'}`,
          this.options.image,
        ],
        { timeoutMs: 120_000 },
      );
    } else if (info.state !== 'running') {
      this.options.log.info({ component: 'computer', agentId: agent.id }, `Starting computer ${name}`);
      await this.docker.check(['start', name], { timeoutMs: 60_000 });
    }
    // Wait for the desktop to come up so the first run never races it.
    const deadline = Date.now() + 90_000;
    for (;;) {
      info = await this.docker.inspect(name);
      const status = this.toStatus(info);
      if (status.container === 'running' && (status.health === 'healthy' || status.health === 'none')) return status;
      if (status.container === 'exited' || status.container === 'dead')
        throw new Error(`Computer stopped while starting: ${status.error ?? 'unknown error'}. Check its container logs.`);
      if (Date.now() > deadline) {
        if (status.container === 'running') return status;
        throw new Error('Computer did not start within 90 seconds.');
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  async stop(agent: Agent, options: { force?: boolean } = {}) {
    // A shared computer keeps running while another agent on it should be running.
    if (!agent.ownComputer && !options.force && (this.options.sharers?.(agent) ?? []).some((a) => a.desired === 'running')) return;
    const info = await this.docker.inspect(this.containerName(agent));
    if (info && info.state === 'running') await this.docker.check(['stop', '-t', '15', this.containerName(agent)], { timeoutMs: 60_000 });
  }

  async remove(agent: Agent, options: { purge?: boolean; force?: boolean } = {}) {
    // A shared computer stays while other agents use it; the last one to go removes it.
    if (!agent.ownComputer && !options.force && (this.options.sharers?.(agent) ?? []).length) return;
    await this.docker.run(['rm', '-f', this.containerName(agent)], { timeoutMs: 60_000 });
    if (options.purge) await this.docker.run(['volume', 'rm', '-f', this.volumeName(agent)], { timeoutMs: 60_000 });
  }

  private execArgs(agent: Agent, argv: string[], options: ExecOptions) {
    const args = ['exec', '-i', '-u', options.user ?? 'agent', '-w', options.cwd ?? WORKSPACE];
    // Values travel through the docker client's environment, never its argument list.
    for (const key of Object.keys(options.env ?? {})) args.push('-e', key);
    args.push(this.containerName(agent), ...argv);
    return args;
  }

  async exec(agent: Agent, argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    return this.docker.run(this.execArgs(agent, argv, options), {
      timeoutMs: options.timeoutMs ?? 120_000,
      input: options.input,
      env: { ...process.env, ...(options.env ?? {}) },
      maxBuffer: options.maxBuffer,
    });
  }

  spawnRun(agent: Agent, runId: string, argv: string[], env: Record<string, string>) {
    const cwd = agent.ownComputer ? WORKSPACE : `${WORKSPACE}/${agent.slug}`;
    return this.docker.spawn(this.execArgs(agent, ['deck-run', runId, ...argv], { env, cwd }), { ...process.env, ...env });
  }

  async cancelRun(agent: Agent, runId: string) {
    await this.exec(agent, ['deck-run', '--cancel', runId], { timeoutMs: 20_000 });
  }

  async writeFile(agent: Agent, file: string, data: Buffer | string) {
    const target = agentPath(file);
    const result = await this.exec(
      agent,
      ['sh', '-c', `mkdir -p ${quote(path.posix.dirname(target))} && cat > ${quote(target)}`],
      { input: data, timeoutMs: 120_000 },
    );
    if (result.code !== 0) throw new DockerError(`Could not write ${target}: ${result.stderr.trim()}`, result.stderr);
  }

  async readFile(agent: Agent, file: string) {
    const target = agentPath(file);
    const result = await this.exec(agent, ['cat', target], { timeoutMs: 120_000, maxBuffer: READ_LIMIT });
    if (result.code === 0) return result.stdout;
    // A stopped computer cannot run commands, but its files can still be copied out, so videos and
    // downloads keep working after the computer goes idle.
    if (/is not running|is paused/i.test(result.stderr)) {
      const copied = await this.docker.run(['cp', '-L', `${this.containerName(agent)}:${target}`, '-'], { timeoutMs: 120_000, maxBuffer: READ_LIMIT + 1024 * 1024 });
      if (copied.code === 0) return untarFile(copied.stdout);
      throw new DockerError(`Could not read ${target}: ${copied.stderr.trim()}`, copied.stderr);
    }
    throw new DockerError(`Could not read ${target}: ${result.stderr.trim()}`, result.stderr);
  }

  async list(agent: Agent, dir: string): Promise<FileEntry[]> {
    const target = agentPath(dir);
    const result = await this.exec(agent, [
      'find',
      target,
      '-mindepth',
      '1',
      '-maxdepth',
      '1',
      '-printf',
      '%y\t%s\t%T@\t%f\n',
    ]);
    if (result.code !== 0) throw new DockerError(`Could not list ${target}: ${result.stderr.trim()}`, result.stderr);
    return parseFind(result.stdout.toString('utf8'), target);
  }

  async logs(agent: Agent, tail = 300) {
    return this.docker.logs(this.containerName(agent), tail);
  }
}

export function parseFind(output: string, dir: string): FileEntry[] {
  const types: Record<string, FileEntry['type']> = { f: 'file', d: 'dir', l: 'link' };
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [type, size, mtime, ...name] = line.split('\t');
      const fileName = name.join('\t');
      return {
        name: fileName,
        path: path.posix.join(dir, fileName),
        type: types[type] ?? 'other',
        size: Number(size) || 0,
        modifiedAt: Math.round(Number(mtime) * 1000) || 0,
      };
    })
    .sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
}
