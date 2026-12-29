import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Bus } from './bus.ts';
import { loadConfig } from './config.ts';
import { createLogger } from './log.ts';
import { createPlatform } from './platform.ts';
import { createApi } from './api.ts';
import { startDeckMcp } from './deck-mcp.ts';
import { deskRoutes, deskUpgrades } from './desk-proxy.ts';
import type { Server } from 'node:http';

const config = loadConfig();
fs.mkdirSync(path.join(config.dataDir, 'logs'), { recursive: true });
const bus = new Bus();
const log = createLogger(path.join(config.dataDir, 'logs', 'opendeck.log'), bus, !config.production);

process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    const port = (error as NodeJS.ErrnoException & { port?: number }).port;
    log.fatal(
      { component: 'process', port },
      `Port ${port} is already in use. OpenDeck is probably already running (npm start, npm run dev, or the background service). ` +
        `Stop it first, or find it with: lsof -nP -iTCP:${port} -sTCP:LISTEN`,
    );
    process.exit(1);
  }
  log.fatal({ component: 'process', err: error }, `Uncaught exception: ${error.message}`);
});
process.on('unhandledRejection', (reason) => log.error({ component: 'process', err: reason }, 'Unhandled promise rejection'));

const platform = createPlatform(config, log, bus);
const app = createApi(platform);
deskRoutes(app, platform);

const webDir = path.resolve('dist/web');
if (fs.existsSync(webDir)) {
  const root = path.relative(process.cwd(), webDir);
  // Built assets have hashed names and can be cached forever; the page itself must always be fresh.
  app.use('/assets/*', async (c, next) => {
    await next();
    if (c.res.ok && !c.res.headers.get('content-type')?.startsWith('text/html')) c.header('Cache-Control', 'public, max-age=31536000, immutable');
  });
  app.use('/*', async (c, next) => {
    await next();
    if (c.res.headers.get('content-type')?.startsWith('text/html')) c.header('Cache-Control', 'no-cache');
  });
  app.use('/*', serveStatic({ root }));
  // Only page routes fall back to the app. A missing file (anything with an extension) is a real 404,
  // so a stale or wrong module request never gets HTML back.
  app.get('*', (c, next) => (path.extname(c.req.path) ? c.notFound() : next()));
  app.get('*', serveStatic({ path: path.join(root, 'index.html') }));
}

if (!(await platform.docker.available())) log.error({ component: 'startup' }, 'Docker is not reachable. Start Docker Desktop.');
else if (!(await platform.imageReady())) log.warn({ component: 'startup' }, `Agent image ${config.image} is missing. Build it from Settings or run: npm run image`);

const recovered = platform.runs.recover();
platform.scheduler.start();
platform.channels.startAll();
platform.channels.resume(recovered);
platform.monitor.start();
platform.capacity.startSweeping();
const mcp = startDeckMcp(
  { store: platform.store, bus, runs: platform.runs, scheduler: platform.scheduler, computer: platform.computer, channels: platform.channels, teams: platform.teams, storyboards: platform.storyboards, calls: platform.calls, log },
  config.mcpHost,
  config.mcpPort,
);
const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, () =>
  log.info({ component: 'startup' }, `OpenDeck is running at http://${config.host}:${config.port} (agent MCP on ${config.mcpHost}:${config.mcpPort})`),
);

deskUpgrades(server as unknown as Server, platform);

const shutdown = (signal: string) => {
  log.info({ component: 'startup' }, `Shutting down (${signal})`);
  platform.scheduler.stop();
  void platform.channels.stopAll();
  platform.monitor.stop();
  platform.capacity.stop();
  platform.teams.stop();
  mcp.close();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
