/** Writes the per-run Codex profile (TOML): developer instructions, model and MCP servers. */

/** A TOML basic string. JSON string escapes (\n, \", \\, \uXXXX) are valid TOML escapes. */
const str = (value: string) => JSON.stringify(value);
const key = (name: string) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : str(name));
const table = (record: Record<string, string>) =>
  `{ ${Object.entries(record)
    .map(([k, v]) => `${key(k)} = ${str(String(v))}`)
    .join(', ')} }`;
const array = (values: string[]) => `[${values.map((v) => str(String(v))).join(', ')}]`;

interface ServerSpec {
  type?: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

export function codexProfile(input: { instructions: string; model?: string; servers: Record<string, unknown> }): string {
  const lines: string[] = [`developer_instructions = ${str(input.instructions)}`];
  if (input.model) lines.push(`model = ${str(input.model)}`);
  for (const [name, raw] of Object.entries(input.servers)) {
    const server = raw as ServerSpec;
    lines.push('', `[mcp_servers.${key(name)}]`);
    if (server.type === 'stdio') {
      lines.push(`command = ${str(server.command ?? '')}`);
      if (server.args?.length) lines.push(`args = ${array(server.args)}`);
      if (server.env && Object.keys(server.env).length) lines.push(`env = ${table(server.env)}`);
    } else {
      lines.push(`url = ${str(server.url ?? '')}`);
      if (server.headers && Object.keys(server.headers).length) lines.push(`http_headers = ${table(server.headers)}`);
    }
    lines.push('startup_timeout_sec = 30');
    // Deck tools such as send_message with wait=true or export_storyboard can take a long time.
    lines.push(`tool_timeout_sec = ${name === 'deck' ? 3600 : 600}`);
  }
  return `${lines.join('\n')}\n`;
}
