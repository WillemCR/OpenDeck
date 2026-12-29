#!/usr/bin/env node
// Stand-in for `codex exec --json`. Behaviour is chosen by words in the prompt.
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const resumeAt = args.indexOf('resume');
const resume = resumeAt >= 0 ? args[resumeAt + 1] : undefined;
const home = process.env.CODEX_HOME ?? '';
const profile = flag('-p');
const profileText = profile ? fs.readFileSync(path.join(home, `${profile}.config.toml`), 'utf8') : '';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', async () => {
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  if (!fs.existsSync(path.join(home, 'auth.json'))) {
    process.stderr.write('Error: not logged in\n');
    process.exit(1);
  }
  if (resume?.startsWith('missing')) {
    process.stderr.write(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${resume} (code -32600)\n`);
    process.exit(1);
  }
  out({ type: 'thread.started', thread_id: resume ?? `thread-${Math.random().toString(36).slice(2, 10)}` });
  out({ type: 'turn.started' });
  if (prompt.includes('FAIL_EXIT')) {
    process.stderr.write('boom: something broke\n');
    process.exit(3);
  }
  if (prompt.includes('AUTH_ERROR')) {
    out({ type: 'error', message: 'unexpected status 401 Unauthorized: Your refresh token has expired. Please log out and sign in again.' });
    out({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } });
    process.exit(1);
  }
  if (prompt.includes('REFRESH_AUTH')) {
    const file = path.join(home, 'auth.json');
    const auth = JSON.parse(fs.readFileSync(file, 'utf8'));
    auth.last_refresh = new Date(Date.now() + 60_000).toISOString();
    auth.tokens.access_token = 'refreshed-access';
    fs.writeFileSync(file, JSON.stringify(auth));
  }
  if (prompt.includes('SLEEP')) {
    out({ type: 'item.completed', item: { id: 'item_s', type: 'agent_message', text: 'working…' } });
    await new Promise((r) => setTimeout(r, 60_000));
  }
  out({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'echo hi'", aggregated_output: '', exit_code: null, status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'echo hi'", aggregated_output: 'hi\n', exit_code: 0, status: 'completed' } });
  let first = prompt.split('\n')[0];
  if (prompt.includes('SHOW_SKILLS')) {
    const dir = path.join(home, 'skills', 'opendeck-shared');
    first = `skills=${fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.startsWith('.')).join(',') || 'none' : 'none'}`;
  }
  if (prompt.includes('SHOW_PROMPT')) first = JSON.parse(/^developer_instructions = (.*)$/m.exec(profileText)?.[1] ?? '"no system prompt"');
  if (prompt.includes('SHOW_PROFILE')) first = profileText;
  if (prompt.includes('NOREPLY_PLEASE')) first = null;
  if (prompt.includes('IMAGE_PLEASE')) first = 'here it is\n![pic](/home/agent/workspace/outbox/pic.png)';
  const reply = first === null ? 'NO_REPLY' : `echo: ${first}`;
  out({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: reply } });
  out({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 3, reasoning_output_tokens: 0 } });
});
