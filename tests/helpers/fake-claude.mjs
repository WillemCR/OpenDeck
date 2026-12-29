#!/usr/bin/env node
// Stand-in for `claude -p --output-format stream-json`. Behaviour is chosen by words in the prompt.
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', async () => {
  const session = flag('--resume') ?? flag('--session-id') ?? 'none';
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    process.stderr.write('not logged in\n');
    process.exit(1);
  }
  if (flag('--resume')?.startsWith('missing')) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `No conversation found with session ID: ${flag('--resume')}`, session_id: session });
    process.exit(1);
  }
  out({ type: 'system', subtype: 'hook_started', hook_id: 'x' });
  out({
    type: 'system',
    subtype: 'init',
    session_id: session,
    model: flag('--model') ?? 'claude-test',
    tools: ['Bash', 'Read'],
    mcp_servers: [
      { name: 'deck', status: 'connected' },
      { name: 'broken', status: 'failed' },
    ],
  });
  if (prompt.includes('FAIL_EXIT')) {
    process.stderr.write('boom: something broke\n');
    process.exit(3);
  }
  if (prompt.includes('AUTH_ERROR')) {
    out({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', session_id: session });
    process.exit(1);
  }
  if (prompt.includes('SLEEP')) {
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'working…' }] } });
    await new Promise((r) => setTimeout(r, 60_000));
  }
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo hi' } }] } });
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hi', is_error: false }] } });
  let first = prompt.includes('SHOW_PLUGIN') ? `plugin-dir=${flag('--plugin-dir') ?? 'none'}` : prompt.split('\n')[0];
  if (prompt.includes('SHOW_ENV')) first = `automem=${process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? 'unset'}`;
  if (prompt.includes('SHOW_PROMPT')) first = flag('--append-system-prompt') ?? 'no system prompt';
  if (prompt.includes('NOREPLY_PLEASE')) first = null;
  if (prompt.includes('IMAGE_PLEASE')) first = 'here it is\n![pic](/home/agent/workspace/outbox/pic.png)';
  const reply = first === null ? 'NO_REPLY' : `echo: ${first}`;
  out({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } });
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: reply,
    session_id: session,
    num_turns: 2,
    duration_ms: 5,
    total_cost_usd: 0.001,
    usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
  });
});
