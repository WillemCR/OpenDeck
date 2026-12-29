/**
 * Video models on Higgsfield, as the Storyboard model picker shows them. The list comes from
 * Higgsfield MCP (HIGGSFIELD_MCP_MODELS_EXPLORE) through the agent's Composio connection, trimmed
 * to what the picker and the render instructions need.
 */

/** What a scene renders with when it names no model (and the storyboard has no default). */
export const DEFAULT_VIDEO_MODEL = 'seedance_2_5';

export interface VideoModelParam {
  name: string;
  type: string;
  description?: string;
  options?: Array<string | number>;
  default?: string | number | boolean;
  min?: number;
  max?: number;
}

export interface VideoModel {
  id: string;
  name: string;
  provider: string;
  description: string;
  /** Fixed clip lengths in seconds, when the model only makes these. */
  durations?: number[];
  durationRange?: { min: number; max: number };
  aspectRatios: string[];
  /** Media roles the model accepts: start_image, image_references, video_references, input_audio… */
  roles: string[];
  params: VideoModelParam[];
  tags: string[];
}

export interface VideoModelList {
  models: VideoModel[];
  /** When the list was fetched from Higgsfield (0 = the copy that ships with AgentDeck). */
  fetchedAt: number;
  source: 'higgsfield' | 'built-in';
  error?: string;
}

export type VideoModelGroup = 'generate' | 'edit' | 'sound' | 'enhance' | 'ads';

export const GROUP_LABELS: Record<VideoModelGroup, string> = {
  generate: 'Make video from text and images',
  edit: 'Edit your footage',
  sound: 'Lip sync, voice and dubbing',
  enhance: 'Enhance: upscale, frame rate, background',
  ads: 'Ads and marketing',
};

const FOOTAGE_ROLES = ['video_references', 'input_video', 'video'];
const IMAGE_ROLES = ['image_references', 'start_image', 'end_image', 'image', 'ref_image', 'character_images', 'input_images'];

/** The model takes video in, so it can work from the scene's real footage. */
export const takesFootage = (m: Pick<VideoModel, 'roles'>) => m.roles.some((r) => FOOTAGE_ROLES.includes(r));
export const takesImages = (m: Pick<VideoModel, 'roles'>) => m.roles.some((r) => IMAGE_ROLES.includes(r));

export function modelGroup(m: Pick<VideoModel, 'id' | 'roles'>): VideoModelGroup {
  const id = m.id.toLowerCase();
  if (/dubbing|voice_change|sync_so|lipsync/.test(id) || m.roles.includes('input_audio')) return 'sound';
  if (/upscale|topaz|fps_boost|deflicker|background|sam_3|depth/.test(id)) return 'enhance';
  if (/marketing|ad_multiplier|realtor|^ms_/.test(id)) return 'ads';
  if (/edit|videoshop|genjutsu|hf_mult|motion_control|reframe|draw_to_video/.test(id)) return 'edit';
  return 'generate';
}

/** Lengths the model makes, in words: "4–15 s" or "5 or 10 s". */
export function durationText(m: Pick<VideoModel, 'durations' | 'durationRange' | 'params'>): string | null {
  if (m.durations?.length) return `${m.durations.join(' or ')} s`;
  if (m.durationRange) return `${m.durationRange.min}–${m.durationRange.max} s`;
  const p = m.params.find((x) => x.name === 'duration');
  if (p?.options?.length) return `${p.options.join(', ')} s`;
  if (p?.min !== undefined && p?.max !== undefined) return `${p.min}–${p.max} s`;
  return null;
}

/** Settings the owner can pick in the editor: choices and switches, not ids the agent fills in. */
export function editableParams(m: Pick<VideoModel, 'params'>): VideoModelParam[] {
  return m.params.filter(
    (p) =>
      !['duration', 'prompt', 'medias', 'aspect_ratio', 'batch_size', 'draft', 'width', 'height'].includes(p.name) &&
      !/(_id|_ids)$/.test(p.name) &&
      (p.type === 'bool' || p.type === 'boolean' || (p.options?.length ?? 0) > 0),
  );
}

/** Trims one item of HIGGSFIELD_MCP_MODELS_EXPLORE's list to a VideoModel. */
export function trimModel(raw: Record<string, any>): VideoModel | null {
  if (!raw || typeof raw.id !== 'string' || raw.output_type !== 'video') return null;
  const roles = new Set<string>();
  for (const media of Array.isArray(raw.medias) ? raw.medias : []) for (const role of Array.isArray(media?.roles) ? media.roles : []) if (typeof role === 'string') roles.add(role);
  const params: VideoModelParam[] = (Array.isArray(raw.parameters) ? raw.parameters : [])
    .filter((p: any) => p && typeof p.name === 'string')
    .map((p: any) => ({
      name: p.name,
      type: String(p.type ?? 'string'),
      ...(p.description ? { description: String(p.description).slice(0, 200) } : {}),
      ...(Array.isArray(p.options) ? { options: p.options.filter((o: unknown) => typeof o === 'string' || typeof o === 'number').slice(0, 40) } : {}),
      ...(['string', 'number', 'boolean'].includes(typeof p.default) ? { default: p.default } : {}),
      ...(typeof p.min === 'number' ? { min: p.min } : {}),
      ...(typeof p.max === 'number' ? { max: p.max } : {}),
    }));
  return {
    id: raw.id,
    name: String(raw.name || raw.id).slice(0, 80),
    provider: String(raw.provider_name ?? '').slice(0, 40),
    description: String(raw.description ?? '').slice(0, 200),
    ...(Array.isArray(raw.durations) ? { durations: raw.durations.filter((d: unknown) => typeof d === 'number') } : {}),
    ...(raw.duration_range && typeof raw.duration_range.min === 'number' ? { durationRange: { min: raw.duration_range.min, max: raw.duration_range.max } } : {}),
    aspectRatios: (Array.isArray(raw.aspect_ratios) ? raw.aspect_ratios : []).filter((a: unknown) => typeof a === 'string'),
    roles: [...roles],
    params,
    tags: (Array.isArray(raw.tags) ? raw.tags : []).filter((t: unknown) => typeof t === 'string').slice(0, 12),
  };
}

/** A model setting value the editor may store: short text, a number or a switch. */
export function cleanModelOptions(input: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [key, value] of Object.entries(input).slice(0, 24)) {
    if (!/^[a-z0-9_]{1,40}$/i.test(key)) continue;
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) out[key] = value;
    else if (typeof value === 'string' && value.length <= 200) out[key] = value;
  }
  return out;
}

export const MODEL_ID = /^[a-z0-9][a-z0-9_.-]{1,63}$/i;

/**
 * A short fingerprint of what a scene's plan was written for: its prompt, footage, trim, references,
 * model and settings, and the storyboard brief. When it no longer matches, the scene changed since.
 */
export function planBasis(
  scene: { prompt: string; shotId: string | null; trimIn: number; trimOut: number | null; refIds: string[]; duration: number; model: string | null; modelOptions?: Record<string, unknown> },
  board: { brief: string; model?: string | null; aspect: string },
): string {
  const text = JSON.stringify([scene.prompt.trim(), scene.shotId, scene.trimIn, scene.trimOut, scene.refIds, scene.shotId ? null : scene.duration, scene.model ?? board.model ?? DEFAULT_VIDEO_MODEL, scene.modelOptions ?? {}, board.brief.trim(), board.aspect]);
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
