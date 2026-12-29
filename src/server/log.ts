import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import pino, { type Logger } from 'pino';
import type { Bus } from './bus.ts';
import type { LogEntry } from '../shared/types.ts';

const LEVELS: Record<number, LogEntry['level']> = {
  10: 'trace',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'fatal',
};

const MAX_LOG_BYTES = 20 * 1024 * 1024;

/** Rotates the log file once it grows past 20 MB, keeping one previous file. */
function rotatingFile(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  let fd = fs.openSync(file, 'a');
  return new Writable({
    write(chunk: Buffer, _enc, done) {
      try {
        if (size + chunk.length > MAX_LOG_BYTES) {
          fs.closeSync(fd);
          fs.renameSync(file, `${file}.1`);
          fd = fs.openSync(file, 'a');
          size = 0;
        }
        fs.writeSync(fd, chunk);
        size += chunk.length;
        done();
      } catch (error) {
        done(error as Error);
      }
    },
  });
}

/** Forwards each log line to the UI as it is written. */
function busStream(bus: Bus) {
  return new Writable({
    write(chunk: Buffer, _enc, done) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const raw = JSON.parse(line) as Record<string, unknown>;
          bus.emit({ type: 'log', entry: toEntry(raw) });
        } catch {
          // Not JSON; ignore.
        }
      }
      done();
    },
  });
}

export function toEntry(raw: Record<string, unknown>): LogEntry {
  const { level, time, msg, pid: _pid, hostname: _hostname, ...rest } = raw;
  return {
    ...rest,
    time: typeof time === 'number' ? time : Date.now(),
    level: LEVELS[Number(level)] ?? 'info',
    msg: typeof msg === 'string' ? msg : '',
  };
}

export function createLogger(file: string, bus: Bus, pretty: boolean): Logger {
  const streams: pino.StreamEntry[] = [
    { level: 'debug', stream: rotatingFile(file) },
    { level: 'info', stream: busStream(bus) },
  ];
  if (pretty) {
    streams.push({
      level: 'info',
      stream: pino.transport({
        target: 'pino-pretty',
        options: { colorize: true, ignore: 'pid,hostname', translateTime: 'HH:MM:ss' },
      }),
    });
  } else {
    streams.push({ level: 'info', stream: process.stdout });
  }
  return pino(
    { level: 'debug', base: undefined, timestamp: pino.stdTimeFunctions.epochTime },
    pino.multistream(streams),
  );
}

/** Reads recent entries from the log file, newest last, with optional filters. */
export function readLogs(
  file: string,
  options: { limit?: number; level?: string; q?: string; agentId?: string; runId?: string } = {},
): LogEntry[] {
  const limit = Math.min(options.limit ?? 300, 2000);
  const order = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
  const minLevel = options.level ? order.indexOf(options.level) : 0;
  const files = [`${file}.1`, file].filter((f) => fs.existsSync(f));
  const out: LogEntry[] = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const entry = toEntry(JSON.parse(line));
        if (order.indexOf(entry.level) < minLevel) continue;
        if (options.agentId && entry.agentId !== options.agentId) continue;
        if (options.runId && entry.runId !== options.runId) continue;
        if (options.q && !line.toLowerCase().includes(options.q.toLowerCase())) continue;
        out.push(entry);
      } catch {
        // Skip partial lines.
      }
    }
  }
  return out.slice(-limit);
}
