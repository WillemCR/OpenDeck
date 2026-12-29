import { describe, expect, it } from 'vitest';
import { explainFailure, parseStreamLine } from '../src/server/stream.ts';

describe('parseStreamLine', () => {
  it('ignores hook chatter and blank lines', () => {
    expect(parseStreamLine('')).toBeNull();
    expect(parseStreamLine(JSON.stringify({ type: 'system', subtype: 'hook_started' }))).toBeNull();
    expect(parseStreamLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }))).toBeNull();
  });

  it('reads the session, model and MCP server health from init', () => {
    const parsed = parseStreamLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 's1',
        model: 'claude-x',
        tools: ['a', 'b'],
        mcp_servers: [
          { name: 'deck', status: 'connected' },
          { name: 'composio', status: 'failed' },
        ],
      }),
    )!;
    expect(parsed.sessionId).toBe('s1');
    expect(parsed.failedMcp).toEqual(['composio (failed)']);
    expect(parsed.events[0]).toMatchObject({ type: 'init' });
    expect(parsed.events[0].summary).toContain('composio ✗ failed');
  });

  it('turns assistant content into text, thinking and tool events', () => {
    const parsed = parseStreamLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'plan' },
            { type: 'text', text: 'Hello' },
            { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls -la' } },
          ],
        },
      }),
    )!;
    expect(parsed.text).toBe('Hello');
    expect(parsed.events.map((e) => e.type)).toEqual(['thinking', 'text', 'tool_use']);
    expect(parsed.events[2].summary).toBe('Bash: ls -la');
  });

  it('marks failed tool results', () => {
    const parsed = parseStreamLine(
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: [{ type: 'text', text: 'denied' }] }] },
      }),
    )!;
    expect(parsed.events[0]).toMatchObject({ type: 'tool_result', summary: 'Error: denied' });
  });

  it('reads cost, turns and tokens from the result', () => {
    const parsed = parseStreamLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        num_turns: 3,
        total_cost_usd: 0.5,
        session_id: 's',
        usage: { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 },
      }),
    )!;
    expect(parsed.result).toMatchObject({ isError: false, text: 'done', numTurns: 3, costUsd: 0.5, inputTokens: 6, outputTokens: 4 });
  });

  it('treats non-JSON output as stderr instead of dropping it', () => {
    expect(parseStreamLine('Error: something')!.events[0]).toMatchObject({ type: 'stderr' });
  });

  it('reports plan limits', () => {
    const parsed = parseStreamLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1 } }))!;
    expect(parsed.events[0].summary).toContain('Plan limit');
  });
});

describe('explainFailure', () => {
  it('explains login and limit failures', () => {
    expect(explainFailure('Invalid API key · Please run /login')).toContain('claude setup-token');
    expect(explainFailure('429 usage limit reached')).toContain('plan limit');
    expect(explainFailure('random')).toBe('');
  });
});
