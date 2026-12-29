import type { RunEventType } from '../shared/types.ts';

/** One normalized step of a Claude Code run, parsed from `--output-format stream-json`. */
export interface ParsedEvent {
  type: RunEventType;
  summary: string;
  data?: unknown;
}

export interface ResultInfo {
  isError: boolean;
  subtype: string;
  text: string;
  costUsd: number | null;
  durationMs: number | null;
  numTurns: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  sessionId: string | null;
}

export interface ParsedLine {
  events: ParsedEvent[];
  sessionId?: string;
  text?: string;
  result?: ResultInfo;
  failedMcp?: string[];
}

const IGNORED_SYSTEM = new Set(['hook_started', 'hook_progress', 'hook_response', 'commands_changed']);

const clip = (value: string, max = 240) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function oneLine(value: unknown): string {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toolSummary(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  const pick = i.command ?? i.url ?? i.file_path ?? i.path ?? i.pattern ?? i.query ?? i.description ?? i.prompt;
  return pick === undefined ? name : `${name}: ${clip(oneLine(pick), 200)}`;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as { text: unknown }).text)
          : part && typeof part === 'object' && (part as { type?: string }).type === 'image'
            ? '[image]'
            : '',
      )
      .filter(Boolean)
      .join('\n');
  return content === undefined || content === null ? '' : oneLine(content);
}

export function parseStreamLine(line: string): ParsedLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let d: Record<string, any>;
  try {
    d = JSON.parse(trimmed);
  } catch {
    return { events: [{ type: 'stderr', summary: clip(trimmed, 500) }] };
  }
  const out: ParsedLine = { events: [] };
  switch (d.type) {
    case 'system': {
      if (IGNORED_SYSTEM.has(d.subtype)) return null;
      if (d.subtype === 'init') {
        const servers = (Array.isArray(d.mcp_servers) ? d.mcp_servers : []) as Array<{ name: string; status: string }>;
        const failed = servers.filter((s) => s.status !== 'connected').map((s) => `${s.name} (${s.status})`);
        out.sessionId = d.session_id;
        out.failedMcp = failed;
        out.events.push({
          type: 'init',
          summary: `Session started · ${d.model ?? 'model'} · ${Array.isArray(d.tools) ? d.tools.length : 0} tools · MCP: ${
            servers.map((s) => `${s.name} ${s.status === 'connected' ? '✓' : `✗ ${s.status}`}`).join(', ') || 'none'
          }`,
          data: { model: d.model, sessionId: d.session_id, mcpServers: servers, cwd: d.cwd, version: d.claude_code_version },
        });
        return out;
      }
      out.events.push({ type: 'status', summary: `system: ${d.subtype ?? 'event'}`, data: d });
      return out;
    }
    case 'assistant': {
      const content = (d.message?.content ?? []) as Array<Record<string, any>>;
      for (const part of content) {
        if (part.type === 'text' && part.text) {
          out.text = `${out.text ?? ''}${part.text}`;
          out.events.push({ type: 'text', summary: clip(oneLine(part.text), 300), data: { text: part.text } });
        } else if (part.type === 'thinking' && part.thinking) {
          out.events.push({ type: 'thinking', summary: clip(oneLine(part.thinking), 300), data: { text: part.thinking } });
        } else if (part.type === 'tool_use') {
          out.events.push({
            type: 'tool_use',
            summary: toolSummary(String(part.name), part.input),
            data: { id: part.id, name: part.name, input: part.input },
          });
        }
      }
      return out.events.length ? out : null;
    }
    case 'user': {
      const content = (d.message?.content ?? []) as Array<Record<string, any>>;
      for (const part of content) {
        if (part.type !== 'tool_result') continue;
        const text = resultText(part.content);
        out.events.push({
          type: 'tool_result',
          summary: `${part.is_error ? 'Error: ' : ''}${clip(oneLine(text), 300) || '(no output)'}`,
          data: { toolUseId: part.tool_use_id, isError: !!part.is_error, content: text.slice(0, 20000) },
        });
      }
      return out.events.length ? out : null;
    }
    case 'result': {
      const usage = d.usage ?? {};
      const inputTokens =
        Number(usage.input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0);
      out.result = {
        isError: !!d.is_error || (typeof d.subtype === 'string' && d.subtype !== 'success'),
        subtype: String(d.subtype ?? ''),
        text: typeof d.result === 'string' ? d.result : '',
        costUsd: typeof d.total_cost_usd === 'number' ? d.total_cost_usd : null,
        durationMs: typeof d.duration_ms === 'number' ? d.duration_ms : null,
        numTurns: typeof d.num_turns === 'number' ? d.num_turns : null,
        inputTokens: usage.input_tokens === undefined ? null : inputTokens,
        outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : null,
        sessionId: d.session_id ?? null,
      };
      out.sessionId = d.session_id ?? undefined;
      out.events.push({
        type: 'result',
        summary: `${out.result.isError ? `Finished with error (${out.result.subtype})` : 'Finished'} · ${out.result.numTurns ?? '?'} turns${
          out.result.costUsd !== null ? ` · $${out.result.costUsd.toFixed(4)} equivalent` : ''
        }`,
        data: { ...out.result, permissionDenials: d.permission_denials },
      });
      return out;
    }
    case 'rate_limit_event': {
      const info = d.rate_limit_info ?? {};
      if (info.status === 'allowed') return null;
      out.events.push({
        type: 'status',
        summary: `Plan limit: ${info.status ?? 'limited'}${info.resetsAt ? ` until ${new Date(info.resetsAt * 1000).toLocaleString()}` : ''}`,
        data: info,
      });
      return out;
    }
    default:
      return null;
  }
}

/** Turns raw failure output into a message the owner can act on. */
export function explainFailure(text: string): string {
  const t = text.toLowerCase();
  if (/(invalid api key|oauth token|not logged in|please run \/login|authentication_error|401)/.test(t))
    return 'Claude rejected the login. Create a new token with `claude setup-token` on your Mac and paste it in Settings.';
  if (/(usage limit|rate limit|429|limit reached)/.test(t))
    return 'Your Claude plan limit was reached. The run can be retried after the limit resets.';
  if (/no conversation found/.test(t)) return 'The previous conversation session was not found on this computer.';
  if (/no such container|is not running/.test(t)) return "The agent's computer is not running. Start it and try again.";
  return '';
}
