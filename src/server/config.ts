import path from 'node:path';

function int(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export interface Config {
  host: string;
  port: number;
  /** Where agents reach the AgentDeck MCP server (agent-to-agent messaging, notifications, schedules). */
  mcpHost: string;
  mcpPort: number;
  /** Host name containers use to reach this machine. */
  containerHostAlias: string;
  dataDir: string;
  image: string;
  dockerBin: string;
  production: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.OPENDECK_DATA_DIR ?? 'data');
  return {
    host: env.HOST ?? '127.0.0.1',
    port: int(env.PORT, 4910),
    mcpHost: env.MCP_HOST ?? '127.0.0.1',
    mcpPort: int(env.MCP_PORT, 4911),
    containerHostAlias: env.CONTAINER_HOST_ALIAS ?? 'host.docker.internal',
    dataDir,
    image: env.AGENT_IMAGE ?? 'opendeck-agent:latest',
    dockerBin: env.DOCKER_BIN ?? 'docker',
    production: env.NODE_ENV === 'production',
  };
}
