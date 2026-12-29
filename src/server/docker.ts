import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export class DockerError extends Error {
  constructor(
    message: string,
    readonly stderr = '',
    readonly code: number | null = null,
  ) {
    super(message);
  }
}

export interface ContainerInfo {
  id: string;
  name: string;
  state: string;
  health: string | null;
  startedAt: string | null;
  image: string;
  ports: Record<string, number>;
  exitCode: number | null;
  error: string | null;
}

export interface ExecResult {
  stdout: Buffer;
  stderr: string;
  code: number | null;
}

/** Thin wrapper around the docker CLI. The CLI is used instead of the socket API so the same
 * code works with Docker Desktop, Colima, OrbStack and a Linux VPS without extra configuration. */
export class Docker {
  constructor(private bin = 'docker') {}

  run(args: string[], options: { timeoutMs?: number; input?: Buffer | string; env?: NodeJS.ProcessEnv; maxBuffer?: number } = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.bin,
        args,
        { timeout: options.timeoutMs ?? 60_000, maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024, encoding: 'buffer', env: options.env ?? process.env },
        (error, stdout, stderr) => {
          const err = stderr.toString('utf8');
          if (error && (error as NodeJS.ErrnoException).code === 'ENOENT')
            return reject(new DockerError('Docker is not installed or not on PATH.'));
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? Number((error as { code?: unknown }).code) : 1) : 0;
          if (error && (error as { killed?: boolean }).killed)
            return reject(new DockerError(`docker ${args[0]} timed out`, err, code));
          resolve({ stdout, stderr: err, code });
        },
      );
      if (options.input !== undefined) child.stdin?.end(options.input);
    });
  }

  async check(args: string[], options: { timeoutMs?: number; input?: Buffer | string; env?: NodeJS.ProcessEnv } = {}): Promise<ExecResult> {
    const result = await this.run(args, options);
    if (result.code !== 0)
      throw new DockerError(
        `docker ${args[0]} failed: ${result.stderr.trim().split('\n').slice(-3).join(' ') || `exit ${result.code}`}`,
        result.stderr,
        result.code,
      );
    return result;
  }

  spawn(args: string[], env?: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
    return spawn(this.bin, args, { env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  }

  async available(): Promise<boolean> {
    try {
      const r = await this.run(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000 });
      return r.code === 0;
    } catch {
      return false;
    }
  }

  async imageExists(image: string): Promise<boolean> {
    const r = await this.run(['image', 'inspect', image, '--format', '{{.Id}}'], { timeoutMs: 15_000 });
    return r.code === 0;
  }

  async inspect(name: string): Promise<ContainerInfo | null> {
    const r = await this.run(['container', 'inspect', name], { timeoutMs: 15_000 });
    if (r.code !== 0) {
      if (/no such (container|object)/i.test(r.stderr)) return null;
      throw new DockerError(`docker inspect failed: ${r.stderr.trim()}`, r.stderr, r.code);
    }
    const [raw] = JSON.parse(r.stdout.toString('utf8')) as Array<Record<string, any>>;
    const ports: Record<string, number> = {};
    for (const [key, bindings] of Object.entries((raw.NetworkSettings?.Ports ?? {}) as Record<string, Array<{ HostPort: string }> | null>)) {
      const hostPort = bindings?.find((b) => b.HostPort)?.HostPort;
      if (hostPort) ports[key.split('/')[0]] = Number(hostPort);
    }
    return {
      id: String(raw.Id),
      name: String(raw.Name ?? '').replace(/^\//, ''),
      state: String(raw.State?.Status ?? 'unknown'),
      health: raw.State?.Health?.Status ?? null,
      startedAt: raw.State?.StartedAt ?? null,
      image: String(raw.Config?.Image ?? ''),
      ports,
      exitCode: typeof raw.State?.ExitCode === 'number' ? raw.State.ExitCode : null,
      error: raw.State?.Error ? String(raw.State.Error) : null,
    };
  }

  async logs(name: string, tail = 300): Promise<string> {
    const r = await this.run(['logs', '--tail', String(tail), '--timestamps', name], { timeoutMs: 20_000 });
    return `${r.stdout.toString('utf8')}${r.stderr}`;
  }
}
