import fs from 'node:fs';
import type { Logger } from 'pino';
import type { Composio } from './composio.ts';
import type { Store } from './db.ts';
import type { Agent } from '../shared/types.ts';
import { trimModel, type VideoModel, type VideoModelList } from '../shared/video-models.ts';

/** The list as it was when this AgentDeck was built, so the picker works before Higgsfield answers. */
const BUILT_IN: VideoModel[] = JSON.parse(fs.readFileSync(new URL('./video-models.json', import.meta.url), 'utf8'));
const FRESH_MS = 12 * 3600 * 1000;
const RETRY_MS = 20 * 60 * 1000;
const PAGE = 15;

/**
 * Higgsfield's video models for the Storyboard model picker. Fetched through an agent's Composio
 * connection to Higgsfield MCP, kept for 12 hours (the catalogue is the same for everyone), and
 * refreshed in the background while the saved list is served.
 */
export class VideoModels {
  private pending: Promise<VideoModelList> | null = null;
  private lastTry = 0;

  constructor(private deps: { store: Store; composio: Composio; log: Logger }) {}

  current(): VideoModelList {
    const raw = this.deps.store.setting('video_models');
    if (raw) {
      try {
        const saved = JSON.parse(raw) as VideoModelList;
        if (Array.isArray(saved.models) && saved.models.length) return { models: saved.models, fetchedAt: saved.fetchedAt, source: 'higgsfield' };
      } catch {
        // fall through to the built-in list
      }
    }
    return { models: BUILT_IN, fetchedAt: 0, source: 'built-in' };
  }

  /** The list now; starts a refresh when it is old. With `refresh`, waits for Higgsfield's answer. */
  async list(agent: Agent, options: { refresh?: boolean } = {}): Promise<VideoModelList & { refreshing: boolean }> {
    const now = this.current();
    if (options.refresh) {
      try {
        return { ...(await this.fetch(agent)), refreshing: false };
      } catch (error) {
        return { ...now, error: error instanceof Error ? error.message : String(error), refreshing: false };
      }
    }
    const stale = Date.now() - now.fetchedAt > FRESH_MS;
    if (stale && this.deps.composio.enabled(agent) && (this.pending || Date.now() - this.lastTry > RETRY_MS)) {
      void this.fetch(agent).catch(() => undefined);
      return { ...now, refreshing: true };
    }
    return { ...now, refreshing: false };
  }

  private fetch(agent: Agent): Promise<VideoModelList> {
    if (this.pending) return this.pending;
    this.lastTry = Date.now();
    this.pending = (async () => {
      const started = Date.now();
      try {
        const items = await this.deps.composio.withTools(agent, async (run) => {
          const all: unknown[] = [];
          let after: string | undefined;
          for (let page = 0; page < 20; page++) {
            const data = await run('HIGGSFIELD_MCP_MODELS_EXPLORE', { action: 'list', type: 'video', limit: PAGE, ...(after ? { after } : {}) });
            all.push(...(Array.isArray(data?.items) ? data.items : []));
            after = typeof data?.next_page_token === 'string' ? data.next_page_token : undefined;
            if (!data?.has_more || !after) break;
          }
          return all;
        });
        const seen = new Set<string>();
        const models = items
          .map((m) => trimModel(m as Record<string, any>))
          .filter((m): m is VideoModel => !!m && !seen.has(m.id) && !!seen.add(m.id));
        if (!models.length) throw new Error('Higgsfield returned no video models.');
        const list: VideoModelList = { models, fetchedAt: Date.now(), source: 'higgsfield' };
        this.deps.store.setSetting('video_models', JSON.stringify(list));
        this.deps.log.info({ component: 'video-models', count: models.length, ms: Date.now() - started }, 'Higgsfield video models refreshed');
        return list;
      } catch (error) {
        this.deps.log.warn({ component: 'video-models', err: error instanceof Error ? error.message : String(error) }, 'Could not refresh Higgsfield video models');
        throw error;
      } finally {
        this.pending = null;
      }
    })();
    return this.pending;
  }
}
