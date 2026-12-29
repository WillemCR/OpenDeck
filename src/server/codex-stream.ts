import type { ParsedEvent, ParsedLine, ResultInfo } from './stream.ts';

/**
 * Parses `codex exec --json` output (one JSON event per line) into the same run steps the
 * dashboard shows: thread.started, item.started / item.completed (agent_message, reasoning,
 * command_execution, mcp_tool_call, file_change, web_search, todo_list, error), turn.completed
 * and turn.failed.
 */

const clip = (value: string, max = 240) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function oneLine(value: unknown): string {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** `/bin/bash -lc 'echo hi'` → `echo hi`. */
export function unwrapShell(command: string): string {
  const m = /^\/bin\/(?:ba)?sh -lc (['"])([\s\S]*)\1$/.exec(command.trim());
  return m ? m[2].replace(/'\\''/g, "'") : command;
}

function mcpResultText(result: unknown): string {
  if (!result || typeof result !== 'object') return result === undefined || result === null ? '' : oneLine(result);
  const content = (result as { content?: unknown }).content;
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
  return oneLine(result);
}

/** Per-run state: which tool calls were already shown as started. */
export class CodexStreamParser {
  private started = new Set<string>();
  /** The last non-fatal error Codex reported, used when the turn fails without its own message. */
  lastError = '';

  parse(line: string): ParsedLine | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    let d: Record<string, any>;
    try {
      d = JSON.parse(trimmed);
    } catch {
      // Codex logs (rmcp, tracing) arrive on stdout only when misconfigured; keep them visible.
      return { events: [{ type: 'stderr', summary: clip(trimmed, 500) }] };
    }
    const out: ParsedLine = { events: [] };
    switch (d.type) {
      case 'thread.started':
        out.sessionId = String(d.thread_id ?? '') || undefined;
        out.events.push({ type: 'init', summary: 'Session started · Codex', data: { sessionId: d.thread_id } });
        return out;
      case 'turn.started':
        return null;
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = (d.item ?? {}) as Record<string, any>;
        const done = d.type === 'item.completed';
        const events = this.item(item, done, d.type === 'item.updated');
        for (const e of events.events) out.events.push(e);
        if (events.text) out.text = events.text;
        return out.events.length ? out : null;
      }
      case 'turn.completed': {
        const usage = d.usage ?? {};
        out.result = result(false, 'success', usage);
        out.events.push({
          type: 'result',
          summary: `Finished · ${fmt(out.result.inputTokens)} in / ${fmt(out.result.outputTokens)} out tokens`,
          data: { ...out.result, usage },
        });
        return out;
      }
      case 'turn.failed': {
        const message = String(d.error?.message ?? d.message ?? this.lastError ?? 'Codex failed.');
        out.result = { ...result(true, 'error', {}), text: message };
        out.events.push({ type: 'result', summary: `Finished with error · ${clip(oneLine(message), 200)}`, data: out.result });
        return out;
      }
      case 'error': {
        const message = String(d.message ?? d.error?.message ?? 'Codex reported an error.');
        this.lastError = message;
        out.events.push({ type: /reconnect|retrying/i.test(message) ? 'status' : 'error', summary: clip(oneLine(message), 500), data: d });
        return out;
      }
      default:
        return null;
    }
  }

  private item(item: Record<string, any>, done: boolean, update: boolean): { events: ParsedEvent[]; text?: string } {
    const id = String(item.id ?? '');
    const events: ParsedEvent[] = [];
    const startOnce = (summary: string, name: string, input: unknown) => {
      if (this.started.has(id)) return;
      this.started.add(id);
      events.push({ type: 'tool_use', summary, data: { id, name, input } });
    };
    switch (item.type) {
      case 'agent_message': {
        if (!done || !item.text) return { events };
        events.push({ type: 'text', summary: clip(oneLine(item.text), 300), data: { text: item.text } });
        return { events, text: String(item.text) };
      }
      case 'reasoning': {
        if (!done || !item.text) return { events };
        events.push({ type: 'thinking', summary: clip(oneLine(item.text), 300), data: { text: item.text } });
        return { events };
      }
      case 'command_execution': {
        const command = unwrapShell(String(item.command ?? ''));
        startOnce(`Bash: ${clip(oneLine(command), 200)}`, 'Bash', { command });
        if (done) {
          const output = String(item.aggregated_output ?? '');
          const failed = item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0);
          events.push({
            type: 'tool_result',
            summary: `${failed ? `Error (exit ${item.exit_code ?? '?'}): ` : ''}${clip(oneLine(output), 300) || '(no output)'}`,
            data: { toolUseId: id, isError: failed, content: output.slice(0, 20000) },
          });
        }
        return { events };
      }
      case 'mcp_tool_call': {
        const name = `mcp__${item.server ?? 'mcp'}__${item.tool ?? 'tool'}`;
        const args = item.arguments ?? {};
        const pick = args.command ?? args.url ?? args.path ?? args.query ?? args.prompt ?? args.message ?? args.text;
        startOnce(pick === undefined ? name : `${name}: ${clip(oneLine(pick), 200)}`, name, args);
        if (done) {
          const failed = item.status === 'failed' || !!item.error;
          const text = failed ? String(item.error?.message ?? item.error ?? 'Tool call failed.') : mcpResultText(item.result);
          events.push({
            type: 'tool_result',
            summary: `${failed ? 'Error: ' : ''}${clip(oneLine(text), 300) || '(no output)'}`,
            data: { toolUseId: id, isError: failed, content: text.slice(0, 20000) },
          });
        }
        return { events };
      }
      case 'file_change': {
        if (!done) return { events };
        const changes = (Array.isArray(item.changes) ? item.changes : []) as Array<{ path?: string; kind?: string }>;
        const list = changes.map((c) => `${c.kind ?? 'update'} ${c.path ?? ''}`.trim());
        startOnce(`Edit: ${clip(list.join(', ') || 'files', 200)}`, 'Edit', { changes });
        events.push({
          type: 'tool_result',
          summary: item.status === 'failed' ? 'Error: the file change was not applied' : `${changes.length} file${changes.length === 1 ? '' : 's'} changed`,
          data: { toolUseId: id, isError: item.status === 'failed', content: list.join('\n') },
        });
        return { events };
      }
      case 'web_search': {
        startOnce(`WebSearch: ${clip(oneLine(item.query ?? ''), 200)}`, 'WebSearch', { query: item.query });
        if (done) events.push({ type: 'tool_result', summary: 'Searched the web', data: { toolUseId: id, isError: false, content: String(item.query ?? '') } });
        return { events };
      }
      case 'todo_list': {
        if (update || !Array.isArray(item.items)) return { events };
        const items = item.items as Array<{ text?: string; completed?: boolean }>;
        const doneCount = items.filter((t) => t.completed).length;
        events.push({ type: 'status', summary: `Plan: ${doneCount}/${items.length} done${items.length ? ` · ${clip(items.map((t) => `${t.completed ? '✓' : '○'} ${t.text ?? ''}`).join('  '), 200)}` : ''}`, data: { items } });
        return { events };
      }
      case 'error': {
        const message = String(item.message ?? 'Codex reported an error.');
        this.lastError = message;
        events.push({ type: 'error', summary: clip(oneLine(message), 500), data: item });
        return { events };
      }
      default:
        return { events };
    }
  }
}

function result(isError: boolean, subtype: string, usage: Record<string, unknown>): ResultInfo {
  const n = (v: unknown) => (typeof v === 'number' ? v : null);
  return {
    isError,
    subtype,
    text: '',
    costUsd: null,
    durationMs: null,
    numTurns: null,
    inputTokens: n(usage.input_tokens),
    outputTokens: n(usage.output_tokens) === null ? null : (n(usage.output_tokens) ?? 0) + (n(usage.reasoning_output_tokens) ?? 0),
    sessionId: null,
  };
}

const fmt = (n: number | null) => (n === null ? '?' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Turns raw Codex failure output into a message the user can act on. */
export function explainCodexFailure(text: string): string {
  const t = text.toLowerCase();
  if (/(refresh token|401 unauthorized|not logged in|login required|token.*(expired|invalid|revoked)|sign in again|please log in)/.test(t))
    return 'OpenAI rejected the sign-in for this account. Sign out of OpenDeck and continue with OpenAI again.';
  if (/(usage limit|rate limit|429|limit reached|quota)/.test(t))
    return 'Your ChatGPT plan limit was reached. The run can be retried after the limit resets.';
  if (/no rollout found/.test(t)) return 'The previous conversation session was not found on this computer.';
  if (/no such container|is not running/.test(t)) return "The agent's computer is not running. Start it and try again.";
  if (/model .*(not found|not supported|does not exist)|unsupported model/.test(t))
    return "This agent's model is not available on your ChatGPT plan. Clear the model in the agent settings to use the default.";
  return '';
}
