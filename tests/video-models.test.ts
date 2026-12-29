import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { VideoModels } from '../src/server/video-models.ts';
import { durationText, editableParams, modelGroup, takesFootage, trimModel } from '../src/shared/video-models.ts';
import type { Composio } from '../src/server/composio.ts';
import type { Store } from '../src/server/db.ts';

const raw = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id.toUpperCase(),
  output_type: 'video',
  provider_name: 'Test',
  description: 'A model',
  medias: [{ name: 'medias', roles: ['start_image', 'video_references'], type: 'image' }],
  parameters: [
    { name: 'resolution', type: 'string', options: ['720p', '1080p'], default: '720p' },
    { name: 'generate_audio', type: 'bool', default: false },
    { name: 'folder_id', type: 'string' },
    { name: 'duration', type: 'number', min: 4, max: 15 },
  ],
  ...extra,
});

function memoryStore() {
  const settings = new Map<string, string>();
  return { setting: (k: string) => settings.get(k) ?? null, setSetting: (k: string, v: string | null) => (v === null ? settings.delete(k) : settings.set(k, v)) } as unknown as Store;
}

describe('video models', () => {
  it('trims and sorts Higgsfield models for the picker', () => {
    const m = trimModel(raw('kling4_0'))!;
    expect(m.roles).toEqual(['start_image', 'video_references']);
    expect(takesFootage(m)).toBe(true);
    expect(editableParams(m).map((p) => p.name)).toEqual(['resolution', 'generate_audio']);
    expect(durationText(m)).toBe('4–15 s');
    expect(trimModel({ ...raw('x'), output_type: 'image' })).toBeNull();
    expect(modelGroup({ id: 'topaz_video', roles: ['video_references'] })).toBe('enhance');
    expect(modelGroup({ id: 'sync_so', roles: ['input_audio', 'input_video'] })).toBe('sound');
    expect(modelGroup({ id: 'kling_video_edit', roles: ['video_references'] })).toBe('edit');
    expect(modelGroup({ id: 'seedance_2_5', roles: ['video_references'] })).toBe('generate');
  });

  it('serves the built-in list, then pages through Higgsfield and keeps the result', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const composio = {
      enabled: () => true,
      withTools: async (_agent: unknown, work: (run: (slug: string, args: Record<string, unknown>) => Promise<unknown>) => Promise<unknown>) =>
        work(async (slug, args) => {
          expect(slug).toBe('HIGGSFIELD_MCP_MODELS_EXPLORE');
          calls.push(args);
          return args.after ? { has_more: false, items: [raw('veo3_1')] } : { has_more: true, next_page_token: 'p2', items: [raw('kling4_0'), raw('kling4_0')] };
        }),
    } as unknown as Composio;
    const models = new VideoModels({ store: memoryStore(), composio, log: pino({ level: 'silent' }) });
    const agent = { id: 'a' } as never;

    const first = await models.list(agent);
    expect(first.source).toBe('built-in');
    expect(first.models.some((m) => m.id === 'seedance_2_5')).toBe(true);
    expect(first.refreshing).toBe(true);

    const fresh = await models.list(agent, { refresh: true });
    expect(fresh.source).toBe('higgsfield');
    expect(fresh.models.map((m) => m.id)).toEqual(['kling4_0', 'veo3_1']);
    expect(calls.some((c) => c.after === 'p2' && c.type === 'video')).toBe(true);

    const later = await models.list(agent);
    expect(later).toMatchObject({ source: 'higgsfield', refreshing: false });
  });

  it('keeps the saved list and reports the error when Higgsfield fails', async () => {
    const composio = { enabled: () => true, withTools: async () => Promise.reject(new Error('higgsfield_mcp is not connected')) } as unknown as Composio;
    const models = new VideoModels({ store: memoryStore(), composio, log: pino({ level: 'silent' }) });
    const result = await models.list({ id: 'a' } as never, { refresh: true });
    expect(result.source).toBe('built-in');
    expect(result.error).toMatch(/not connected/);
  });
});
