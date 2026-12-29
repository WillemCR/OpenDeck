import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Logger } from 'pino';
import type { Bus } from './bus.ts';
import type { Store } from './db.ts';
import type { Computer } from './computer.ts';
import { WORKSPACE } from './computer.ts';
import type { RunManager } from './runner.ts';
import type { Settings } from './settings.ts';
import type { Agent, AudioClip, MediaKind, Scene, ScenePlan, Storyboard, StoryboardAspect, StoryboardMedia } from '../shared/types.ts';
import { cleanModelOptions, DEFAULT_VIDEO_MODEL, MODEL_ID, planBasis } from '../shared/video-models.ts';

export const ASPECTS: Record<StoryboardAspect, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '4:5': { width: 1080, height: 1350 },
};
export const MAX_SCENES = 60;
export const MAX_MEDIA_BYTES = 1024 * 1024 * 1024;

const VIDEO = /\.(mp4|mov|m4v|webm|mkv)$/i;
const IMAGE = /\.(png|jpe?g|webp|gif|avif)$/i;
const AUDIO = /\.(mp3|wav|m4a|aac|ogg|flac)$/i;
export const mediaKind = (name: string): MediaKind | null => (VIDEO.test(name) ? 'video' : IMAGE.test(name) ? 'image' : AUDIO.test(name) ? 'audio' : null);
const safeName = (name: string) => path.basename(name).replace(/[^\w.\- ()]+/g, '_').slice(-120) || 'file';
const round = (n: number) => Math.round(n * 100) / 100;
/** Keeps an id the editor made for a new scene or clip (so its selection survives the save), if it is well formed and not taken. */
const freshId = (wanted: string | undefined, taken: Iterable<string>) =>
  wanted && /^[A-Za-z0-9-]{8,64}$/.test(wanted) && ![...taken].includes(wanted) ? wanted : randomUUID();

/** The editable part of a scene; status and output belong to renders. */
export interface SceneInput {
  id?: string;
  title?: string;
  prompt?: string;
  shotId?: string | null;
  trimIn?: number;
  trimOut?: number | null;
  refIds?: string[];
  duration?: number;
  transition?: Scene['transition'];
  sound?: number;
  /** A Higgsfield model id; null = the storyboard's default. */
  model?: string | null;
  modelOptions?: Record<string, unknown>;
  /** The owner's edit of the plan (prompt, model, settings); null clears it. */
  plan?: PlanInput | null;
}

/** A plan as the agent's tool or the owner's editor sends it. */
export interface PlanInput {
  prompt: string;
  model?: string;
  options?: Record<string, unknown>;
  notes?: string;
}

export interface AudioInput {
  id?: string;
  mediaId?: string;
  start?: number;
  trimIn?: number;
  length?: number | null;
  volume?: number;
  fadeIn?: number;
  fadeOut?: number;
}

export interface StoryboardPatch {
  title?: string;
  aspect?: StoryboardAspect;
  brief?: string;
  /** Older clients: sets one music clip at 0 s. */
  musicId?: string | null;
  audio?: AudioInput[];
  scenes?: SceneInput[];
  /** The default Higgsfield model; null = Seedance 2.5. */
  model?: string | null;
}

export const MAX_AUDIO = 40;
/** A model id as the editor or the agent sends it; empty means "use the default". */
const cleanModel = (model: unknown): string | null => {
  if (model === null || model === '' || model === undefined) return null;
  if (typeof model !== 'string' || !MODEL_ID.test(model)) throw new Error('That is not a Higgsfield model id.');
  return model;
};
const clamp = (n: unknown, min: number, max: number, fallback: number) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, round(v))) : fallback;
};

/** Brings storyboards saved before audio clips and scene sound up to date. */
export function normalize(board: Storyboard): Storyboard {
  if (!Array.isArray(board.audio)) {
    board.audio = board.musicId
      ? [{ id: randomUUID(), mediaId: board.musicId, start: 0, trimIn: 0, length: null, volume: 0.8, fadeIn: 0, fadeOut: 2 }]
      : [];
  }
  delete board.musicId;
  for (const scene of board.scenes) {
    if (typeof scene.sound !== 'number') scene.sound = 1;
    if (scene.model === undefined) scene.model = null;
    if (scene.plan === undefined) scene.plan = null;
    if (!scene.modelOptions || typeof scene.modelOptions !== 'object') scene.modelOptions = {};
  }
  if (board.model === undefined) board.model = null;
  return board;
}

/** How long the whole video runs. */
export function totalLength(board: Storyboard) {
  return round(board.scenes.reduce((sum, s) => sum + sceneLength(s, board.media), 0));
}

/** How long an audio clip plays: its set length, else to the end of the file, never past the end of the video. */
export function audioLength(clip: AudioClip, media: StoryboardMedia | undefined, total: number) {
  const natural = clip.length ?? (media?.duration ? media.duration - clip.trimIn : total - clip.start);
  return round(Math.max(0, Math.min(natural, total - clip.start)));
}

/** How long a scene runs on the timeline. */
export function sceneLength(scene: Scene, media: StoryboardMedia[]): number {
  const shot = scene.shotId ? media.find((m) => m.id === scene.shotId) : null;
  if (shot?.duration) return round(Math.max(0.1, (scene.trimOut ?? shot.duration) - scene.trimIn));
  return scene.duration;
}

/**
 * Storyboards: scenes made of real footage, reference images and prompts, in timeline order.
 * Files live on the AgentDeck machine (so the timeline previews even when the agent's computer
 * is off) and are copied into the agent's computer when it renders. The owner edits them in the
 * Storyboard tab; the agent has the same control through its deck tools.
 */
export class StoryboardManager {
  private secret: Buffer;

  constructor(
    private deps: { store: Store; bus: Bus; computer: Computer; runs: RunManager; settings: Settings; log: Logger; dataDir: string },
  ) {
    let secret = deps.store.setting('storyboard_secret');
    if (!secret) {
      secret = randomBytes(32).toString('hex');
      deps.store.setSetting('storyboard_secret', secret);
    }
    this.secret = Buffer.from(secret, 'hex');
    deps.bus.subscribe((event) => {
      if (event.type === 'run' && !['queued', 'running'].includes(event.run.status)) this.runEnded(event.run.id, event.run.status);
      if (event.type === 'agent_deleted') fs.rmSync(this.agentDir(event.agentId), { recursive: true, force: true });
    });
  }

  private agentDir(agentId: string) {
    return path.join(this.deps.dataDir, 'storyboards', agentId);
  }
  private boardDir(board: Pick<Storyboard, 'id' | 'agentId'>) {
    return path.join(this.agentDir(board.agentId), board.id);
  }
  mediaFile(board: Storyboard, media: StoryboardMedia) {
    return path.join(this.boardDir(board), `${media.id}${path.extname(media.name).toLowerCase()}`);
  }

  list(agentId: string) {
    return this.deps.store.storyboards(agentId).map(normalize);
  }
  get(id: string) {
    const board = this.deps.store.storyboard(id);
    return board ? normalize(board) : null;
  }
  getFor(agent: Agent, id: string) {
    const board = this.get(id);
    if (!board || board.agentId !== agent.id) throw new Error('No storyboard with that id. Use list_storyboards.');
    return board;
  }

  private save(board: Storyboard) {
    board.updatedAt = Date.now();
    this.deps.store.saveStoryboard(board);
    this.deps.bus.emit({ type: 'storyboard', storyboard: board });
    return board;
  }

  private newScene(input: SceneInput = {}): Scene {
    return {
      id: randomUUID(),
      title: '',
      prompt: '',
      shotId: null,
      trimIn: 0,
      trimOut: null,
      refIds: [],
      duration: 5,
      transition: 'cut',
      sound: 1,
      model: null,
      modelOptions: {},
      plan: null,
      status: 'draft',
      output: null,
      note: null,
      updatedAt: Date.now(),
      ...this.clean(input),
    };
  }

  /** Keeps only the editable fields, within sensible bounds. */
  private clean(input: SceneInput, media?: StoryboardMedia[]): Partial<Scene> {
    const out: Partial<Scene> = {};
    if (input.title !== undefined) out.title = String(input.title).slice(0, 120);
    if (input.prompt !== undefined) out.prompt = String(input.prompt);
    if (input.shotId !== undefined) {
      if (input.shotId && media && !media.some((m) => m.id === input.shotId && m.kind === 'video')) throw new Error('That raw shot is not a video in this storyboard.');
      out.shotId = input.shotId || null;
    }
    if (input.trimIn !== undefined) out.trimIn = Math.max(0, round(Number(input.trimIn) || 0));
    if (input.trimOut !== undefined) out.trimOut = input.trimOut === null ? null : Math.max(0.1, round(Number(input.trimOut) || 0));
    if (input.refIds !== undefined) {
      const refs = [...new Set(input.refIds)].slice(0, 12);
      if (media) for (const id of refs) if (!media.some((m) => m.id === id && m.kind === 'image')) throw new Error('A reference is not an image in this storyboard.');
      out.refIds = refs;
    }
    if (input.duration !== undefined) out.duration = Math.min(120, Math.max(0.5, round(Number(input.duration) || 5)));
    if (input.transition !== undefined) out.transition = ['cut', 'fade', 'dissolve'].includes(input.transition) ? input.transition : 'cut';
    if (input.sound !== undefined) out.sound = clamp(input.sound, 0, 2, 1);
    if (input.model !== undefined) out.model = cleanModel(input.model);
    if (input.modelOptions !== undefined) out.modelOptions = cleanModelOptions(input.modelOptions);
    return out;
  }

  private cleanAudio(input: AudioInput, media: StoryboardMedia[], current?: AudioClip): AudioClip {
    const mediaId = input.mediaId ?? current?.mediaId;
    if (!mediaId || !media.some((m) => m.id === mediaId && m.kind === 'audio')) throw new Error('An audio clip must use an audio file from this storyboard.');
    return {
      id: current?.id ?? randomUUID(),
      mediaId,
      start: input.start !== undefined ? clamp(input.start, 0, 7200, 0) : (current?.start ?? 0),
      trimIn: input.trimIn !== undefined ? clamp(input.trimIn, 0, 36_000, 0) : (current?.trimIn ?? 0),
      length: input.length !== undefined ? (input.length === null ? null : clamp(input.length, 0.1, 7200, 1)) : (current?.length ?? null),
      volume: input.volume !== undefined ? clamp(input.volume, 0, 2, 1) : (current?.volume ?? 1),
      fadeIn: input.fadeIn !== undefined ? clamp(input.fadeIn, 0, 30, 0) : (current?.fadeIn ?? 0),
      fadeOut: input.fadeOut !== undefined ? clamp(input.fadeOut, 0, 30, 0) : (current?.fadeOut ?? 0),
    };
  }

  create(agent: Agent, input: { title?: string; aspect?: StoryboardAspect; brief?: string; scenes?: SceneInput[]; model?: string | null } = {}) {
    const now = Date.now();
    const board: Storyboard = {
      id: randomUUID(),
      agentId: agent.id,
      title: (input.title ?? '').trim().slice(0, 120) || 'Untitled video',
      aspect: input.aspect && ASPECTS[input.aspect] ? input.aspect : '16:9',
      brief: (input.brief ?? '').slice(0, 8000),
      audio: [],
      model: input.model === undefined ? null : cleanModel(input.model),
      scenes: (input.scenes ?? [{}]).slice(0, MAX_SCENES).map((s) => this.newScene({ ...s, shotId: null, refIds: [] })),
      media: [],
      status: 'draft',
      final: null,
      runId: null,
      threadId: null,
      note: null,
      createdAt: now,
      updatedAt: now,
    };
    fs.mkdirSync(this.boardDir(board), { recursive: true });
    this.deps.log.info({ component: 'storyboard', agentId: agent.id, storyboardId: board.id }, `Storyboard created: ${board.title}`);
    return this.save(board);
  }

  /** Applies an edit. A scene list replaces the order; scenes keep their render results unless their footage, references or prompt changed. */
  update(id: string, patch: StoryboardPatch) {
    const board = this.get(id);
    if (!board) throw new Error('Storyboard not found.');
    if (patch.title !== undefined) board.title = patch.title.trim().slice(0, 120) || 'Untitled video';
    if (patch.aspect !== undefined && ASPECTS[patch.aspect]) board.aspect = patch.aspect;
    if (patch.brief !== undefined) board.brief = patch.brief.slice(0, 8000);
    if (patch.model !== undefined) board.model = cleanModel(patch.model);
    if (patch.audio) {
      if (patch.audio.length > MAX_AUDIO) throw new Error(`A storyboard holds up to ${MAX_AUDIO} audio clips.`);
      const used = new Set<string>();
      board.audio = patch.audio.map((input) => {
        const current = input.id ? board.audio.find((a) => a.id === input.id && !used.has(a.id)) : undefined;
        const clip = this.cleanAudio(input, board.media, current);
        if (!current) clip.id = freshId(input.id, [...used, ...board.scenes.map((x) => x.id)]);
        used.add(clip.id);
        return clip;
      });
    } else if (patch.musicId !== undefined) {
      board.audio = patch.musicId ? [this.cleanAudio({ mediaId: patch.musicId, volume: 0.8, fadeOut: 2 }, board.media)] : [];
    }
    if (patch.scenes) {
      if (patch.scenes.length > MAX_SCENES) throw new Error(`A storyboard holds up to ${MAX_SCENES} scenes.`);
      const used = new Set<string>();
      board.scenes = patch.scenes.map((input) => {
        const current = input.id && !used.has(input.id) ? board.scenes.find((s) => s.id === input.id) : undefined;
        const scene = current ? this.edited(current, this.clean(input, board.media)) : { ...this.newScene(this.clean(input, board.media) as SceneInput), id: freshId(input.id, used) };
        if (input.plan !== undefined) scene.plan = input.plan ? this.makePlan(scene, board, input.plan, 'owner') : null;
        used.add(scene.id);
        return scene;
      });
    }
    return this.save(board);
  }

  private edited(current: Scene, change: Partial<Scene>): Scene {
    const changed = (Object.keys(change) as (keyof Scene)[]).some((k) => JSON.stringify(change[k]) !== JSON.stringify(current[k]));
    if (!changed) return current;
    return { ...current, ...change, updatedAt: Date.now() };
  }

  /** A plan for a scene as it is now. */
  private makePlan(scene: Scene, board: Storyboard, input: PlanInput, by: ScenePlan['by']): ScenePlan {
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) throw new Error('A plan needs the prompt to send to Higgsfield.');
    return {
      prompt,
      model: input.model ? cleanModel(input.model) ?? DEFAULT_VIDEO_MODEL : (scene.model ?? board.model ?? DEFAULT_VIDEO_MODEL),
      options: cleanModelOptions(input.options ?? scene.modelOptions ?? {}),
      notes: String(input.notes ?? '').slice(0, 6000),
      by,
      basis: planBasis(scene, board),
      at: Date.now(),
    };
  }

  /** The agent records its plan for a scene (its engineered prompt and settings) for the owner to review. */
  planScene(id: string, sceneId: string, input: PlanInput) {
    const board = this.get(id);
    const scene = board?.scenes.find((s) => s.id === sceneId);
    if (!board || !scene) throw new Error('Scene not found.');
    scene.plan = this.makePlan(scene, board, input, 'agent');
    scene.updatedAt = Date.now();
    this.save(board);
    return scene.plan;
  }

  // ---- fine-grained edits (the agent's tools) ----
  addScene(id: string, input: SceneInput, at?: number) {
    const board = this.get(id);
    if (!board) throw new Error('Storyboard not found.');
    if (board.scenes.length >= MAX_SCENES) throw new Error(`A storyboard holds up to ${MAX_SCENES} scenes.`);
    const scene = this.newScene(this.clean(input, board.media) as SceneInput);
    const index = at === undefined ? board.scenes.length : Math.max(0, Math.min(board.scenes.length, at));
    board.scenes.splice(index, 0, scene);
    this.save(board);
    return scene;
  }
  editScene(id: string, sceneId: string, input: SceneInput) {
    const board = this.get(id);
    const index = board?.scenes.findIndex((s) => s.id === sceneId) ?? -1;
    if (!board || index < 0) throw new Error('Scene not found.');
    board.scenes[index] = this.edited(board.scenes[index], this.clean(input, board.media));
    this.save(board);
    return board.scenes[index];
  }
  addAudio(id: string, input: AudioInput) {
    const board = this.get(id);
    if (!board) throw new Error('Storyboard not found.');
    if (board.audio.length >= MAX_AUDIO) throw new Error(`A storyboard holds up to ${MAX_AUDIO} audio clips.`);
    const clip = this.cleanAudio(input, board.media);
    board.audio.push(clip);
    this.save(board);
    return clip;
  }
  editAudio(id: string, clipId: string, input: AudioInput) {
    const board = this.get(id);
    const index = board?.audio.findIndex((a) => a.id === clipId) ?? -1;
    if (!board || index < 0) throw new Error('Audio clip not found.');
    board.audio[index] = this.cleanAudio(input, board.media, board.audio[index]);
    this.save(board);
    return board.audio[index];
  }
  removeAudio(id: string, clipId: string) {
    const board = this.get(id);
    if (!board?.audio.some((a) => a.id === clipId)) throw new Error('Audio clip not found.');
    board.audio = board.audio.filter((a) => a.id !== clipId);
    return this.save(board);
  }

  removeScene(id: string, sceneId: string) {
    const board = this.get(id);
    if (!board?.scenes.some((s) => s.id === sceneId)) throw new Error('Scene not found.');
    board.scenes = board.scenes.filter((s) => s.id !== sceneId);
    return this.save(board);
  }
  moveScene(id: string, sceneId: string, to: number) {
    const board = this.get(id);
    const from = board?.scenes.findIndex((s) => s.id === sceneId) ?? -1;
    if (!board || from < 0) throw new Error('Scene not found.');
    const [scene] = board.scenes.splice(from, 1);
    board.scenes.splice(Math.max(0, Math.min(board.scenes.length, to)), 0, scene);
    return this.save(board);
  }
  /** Records a render result for a scene. */
  sceneResult(id: string, sceneId: string, result: { status: Scene['status']; output?: string | null; note?: string | null }) {
    const board = this.get(id);
    const scene = board?.scenes.find((s) => s.id === sceneId);
    if (!board || !scene) throw new Error('Scene not found.');
    scene.status = result.status;
    if (result.output !== undefined) scene.output = result.output;
    if (result.note !== undefined) scene.note = result.note ? result.note.slice(0, 2000) : null;
    scene.updatedAt = Date.now();
    this.save(board);
    return scene;
  }
  finish(id: string, result: { final?: string | null; status: Storyboard['status']; note?: string | null }) {
    const board = this.get(id);
    if (!board) throw new Error('Storyboard not found.');
    if (result.final !== undefined) board.final = result.final;
    board.status = result.status;
    if (result.note !== undefined) board.note = result.note ? result.note.slice(0, 2000) : null;
    return this.save(board);
  }

  remove(id: string) {
    const board = this.get(id);
    if (!board) return;
    this.deps.store.deleteStoryboard(id);
    fs.rmSync(this.boardDir(board), { recursive: true, force: true });
    this.deps.bus.emit({ type: 'storyboard_deleted', storyboardId: id, agentId: board.agentId });
  }

  // ---- media ----
  /** Saves a file into the storyboard. The bytes arrive as a stream so long footage is never held in memory twice. */
  async addMedia(
    id: string,
    file: { name: string; size?: number; stream: ReadableStream<Uint8Array> | NodeJS.ReadableStream; duration?: number | null; width?: number | null; height?: number | null },
    source: StoryboardMedia['source'],
  ) {
    const board = this.get(id);
    if (!board) throw new Error('Storyboard not found.');
    const name = safeName(file.name);
    const kind = mediaKind(name);
    if (!kind) throw new Error(`${name}: use a video (mp4, mov, webm), an image (png, jpg, webp) or audio (mp3, wav, m4a).`);
    if (board.media.length >= 300) throw new Error('This storyboard has too many files. Remove some first.');
    const media: StoryboardMedia = {
      id: randomUUID(),
      name,
      kind,
      size: 0,
      duration: file.duration && file.duration > 0 ? round(file.duration) : null,
      width: file.width || null,
      height: file.height || null,
      source,
      createdAt: Date.now(),
    };
    const target = this.mediaFile(board, media);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const out = fs.createWriteStream(target);
    let size = 0;
    try {
      const reader = 'getReader' in file.stream ? file.stream : (file.stream as AsyncIterable<Uint8Array>);
      const iterate = 'getReader' in reader ? iterateWeb(reader) : (reader as AsyncIterable<Uint8Array>);
      for await (const chunk of iterate) {
        size += chunk.length;
        if (size > MAX_MEDIA_BYTES) throw new Error(`${name} is larger than 1 GB.`);
        if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
      }
      await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
    } catch (error) {
      out.destroy();
      fs.rmSync(target, { force: true });
      throw error;
    }
    media.size = size;
    const fresh = this.get(id)!;
    fresh.media.push(media);
    this.save(fresh);
    this.deps.log.info({ component: 'storyboard', storyboardId: id, media: name, size }, `Media added to ${fresh.title}`);
    return media;
  }

  /** Brings a file from the agent's computer into the storyboard (a generated frame, a downloaded clip). */
  async importFromAgent(agent: Agent, id: string, file: string) {
    const board = this.getFor(agent, id);
    const data = await this.deps.computer.readFile(agent, file);
    const probe = await this.probe(agent, file);
    const { Readable } = await import('node:stream');
    return this.addMedia(board.id, { name: path.posix.basename(file), stream: Readable.from([data]), ...probe }, 'agent');
  }

  private async probe(agent: Agent, file: string): Promise<{ duration: number | null; width: number | null; height: number | null }> {
    try {
      const result = await this.deps.computer.exec(agent, ['ffprobe', '-v', 'error', '-show_entries', 'format=duration:stream=width,height', '-of', 'json', file], { timeoutMs: 30_000 });
      const info = JSON.parse(String(result.stdout)) as { format?: { duration?: string }; streams?: Array<{ width?: number; height?: number }> };
      const stream = info.streams?.find((s) => s.width);
      const duration = Number(info.format?.duration);
      return { duration: Number.isFinite(duration) ? duration : null, width: stream?.width ?? null, height: stream?.height ?? null };
    } catch {
      return { duration: null, width: null, height: null };
    }
  }

  removeMedia(id: string, mediaId: string) {
    const board = this.get(id);
    const media = board?.media.find((m) => m.id === mediaId);
    if (!board || !media) throw new Error('File not found.');
    const used = board.scenes.filter((s) => s.shotId === mediaId || s.refIds.includes(mediaId));
    for (const scene of used) {
      if (scene.shotId === mediaId) Object.assign(scene, { shotId: null, trimIn: 0, trimOut: null });
      scene.refIds = scene.refIds.filter((r) => r !== mediaId);
    }
    board.audio = board.audio.filter((a) => a.mediaId !== mediaId);
    board.media = board.media.filter((m) => m.id !== mediaId);
    fs.rmSync(this.mediaFile(board, media), { force: true });
    return this.save(board);
  }

  // ---- public links (for services that fetch images by URL) ----
  private sign(boardId: string, mediaId: string) {
    return createHmac('sha256', this.secret).update(`${boardId}:${mediaId}`).digest('base64url').slice(0, 32);
  }
  verify(boardId: string, mediaId: string, token: string) {
    const a = Buffer.from(this.sign(boardId, mediaId));
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  /** A link anyone with it can open, through the owner's public address. Null when no public address is set. */
  publicUrl(board: Storyboard, media: StoryboardMedia) {
    const base = this.deps.settings.publicUrl().replace(/\/+$/, '');
    if (!base) return null;
    return `${base}/public/storyboard/${board.id}/${media.id}/${this.sign(board.id, media.id)}/${encodeURIComponent(media.name)}`;
  }

  // ---- the agent's copy ----
  folder(agent: Agent, board: Storyboard) {
    const base = agent.ownComputer ? WORKSPACE : `${WORKSPACE}/${agent.slug}`;
    return `${base}/storyboards/${board.id.slice(0, 8)}`;
  }

  /** What the agent reads: every scene with its files' paths on the agent's computer, start times and lengths. */
  agentView(agent: Agent, board: Storyboard, renderIds?: string[], mode: 'plan' | 'render' = 'render') {
    const folder = this.folder(agent, board);
    const file = (m: StoryboardMedia) => `${folder}/media/${m.id.slice(0, 8)}-${m.name}`;
    const find = (mid: string | null) => (mid ? board.media.find((m) => m.id === mid) : undefined);
    let start = 0;
    const scenes = board.scenes.map((scene, index) => {
      const length = sceneLength(scene, board.media);
      const shot = find(scene.shotId);
      const view = {
        id: scene.id,
        number: index + 1,
        title: scene.title,
        prompt: scene.prompt,
        start: round(start),
        length,
        transition_to_next: scene.transition,
        sound_level: scene.sound,
        model: scene.model ?? board.model ?? DEFAULT_VIDEO_MODEL,
        model_options: scene.modelOptions ?? {},
        plan: scene.plan
          ? {
              prompt: scene.plan.prompt,
              model: scene.plan.model,
              model_options: scene.plan.options,
              notes: scene.plan.notes,
              written_by: scene.plan.by,
              matches_scene: scene.plan.basis === planBasis(scene, board),
            }
          : null,
        raw_shot: shot
          ? { path: file(shot), name: shot.name, use_from: scene.trimIn, use_to: scene.trimOut ?? shot.duration, full_duration: shot.duration, width: shot.width, height: shot.height }
          : null,
        reference_images: scene.refIds.map(find).filter((m): m is StoryboardMedia => !!m).map((m) => ({ path: file(m), name: m.name, public_url: this.publicUrl(board, m) })),
        status: scene.status,
        output: scene.output,
        output_path: `${folder}/scenes/${String(index + 1).padStart(2, '0')}-${scene.id.slice(0, 8)}.mp4`,
        render_now: mode === 'render' && renderIds ? renderIds.includes(scene.id) : false,
        plan_now: mode === 'plan' && renderIds ? renderIds.includes(scene.id) : false,
      };
      start += length;
      return view;
    });
    const total = round(start);
    const audio = board.audio
      .map((clip) => {
        const media = find(clip.mediaId);
        if (!media) return null;
        return {
          id: clip.id,
          path: file(media),
          name: media.name,
          start: clip.start,
          trim_in: clip.trimIn,
          length: audioLength(clip, media, total),
          volume: clip.volume,
          fade_in: clip.fadeIn,
          fade_out: clip.fadeOut,
        };
      })
      .filter((a): a is NonNullable<typeof a> => !!a && a.length > 0);
    return {
      id: board.id,
      title: board.title,
      aspect: board.aspect,
      resolution: ASPECTS[board.aspect],
      fps: 30,
      brief: board.brief,
      default_model: board.model ?? DEFAULT_VIDEO_MODEL,
      total_length: total,
      audio,
      folder,
      final_path: `${folder}/final.mp4`,
      scenes,
      media: board.media.map((m) => ({ id: m.id, name: m.name, kind: m.kind, path: file(m), public_url: m.kind === 'image' ? this.publicUrl(board, m) : null })),
    };
  }

  /** Copies the storyboard's files the agent does not have yet, and writes storyboard.json. */
  async sync(agent: Agent, board: Storyboard, renderIds?: string[], mode: 'plan' | 'render' = 'render') {
    const { computer } = this.deps;
    await computer.ensureRunning(agent);
    const view = this.agentView(agent, board, renderIds, mode);
    await computer.exec(agent, ['mkdir', '-p', `${view.folder}/media`, `${view.folder}/scenes`]);
    const present = new Map((await computer.list(agent, `${view.folder}/media`).catch(() => [])).map((e) => [e.name, e.size]));
    for (const media of board.media) {
      const target = view.media.find((m) => m.id === media.id)!.path;
      if (present.get(path.posix.basename(target)) === media.size) continue;
      await computer.writeFile(agent, target, fs.readFileSync(this.mediaFile(board, media)));
    }
    await computer.writeFile(agent, `${view.folder}/storyboard.json`, JSON.stringify(view, null, 2));
    await computer.writeFile(agent, `${view.folder}/assemble.sh`, assemblyScript(view));
    return view;
  }

  /**
   * Cuts the final video on the agent's computer without the agent: every scene (its generated clip,
   * else the trimmed raw shot, else its reference image), the scenes' own sound, the audio track and
   * the transitions. Runs in the background; progress and errors show on the storyboard.
   */
  async export(agent: Agent, id: string) {
    const board = this.getFor(agent, id);
    if (board.exporting) throw new Error('This storyboard is already exporting.');
    if (!board.scenes.length) throw new Error('Add a scene first.');
    if (board.runId && ['queued', 'running'].includes(this.deps.store.getRun(board.runId)?.status ?? '')) throw new Error('Wait for the render to finish, or stop it, before exporting.');
    Object.assign(board, { exporting: true, note: null });
    this.save(board);
    const job = (async () => {
      try {
        const view = await this.sync(agent, this.get(id)!);
        const result = await this.deps.computer.exec(agent, ['bash', `${view.folder}/assemble.sh`], { timeoutMs: 20 * 60_000 });
        if (result.code !== 0) throw new Error(lastLines(String(result.stderr || result.stdout)) || 'ffmpeg failed.');
        const fresh = this.get(id)!;
        Object.assign(fresh, { exporting: false, final: view.final_path, status: fresh.status === 'rendering' ? fresh.status : 'done', note: null });
        this.save(fresh);
        this.deps.log.info({ component: 'storyboard', storyboardId: id }, `Exported ${fresh.title}`);
      } catch (error) {
        const fresh = this.get(id);
        if (fresh) {
          Object.assign(fresh, { exporting: false, note: `Export failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2000) });
          this.save(fresh);
        }
        this.deps.log.warn({ component: 'storyboard', storyboardId: id, err: error }, 'Export failed');
      }
    })();
    return { storyboard: this.get(id)!, done: job };
  }

  /** Starts a render: the agent turns the chosen scenes into clips, then cuts them into one video. */
  async render(agent: Agent, id: string, options: { sceneIds?: string[]; assemble?: boolean; note?: string; plan?: boolean } = {}) {
    let board = this.getFor(agent, id);
    if (board.runId) {
      const run = this.deps.store.getRun(board.runId);
      if (run && ['queued', 'running'].includes(run.status)) throw new Error('This storyboard is already rendering.');
    }
    const ids = options.sceneIds?.length ? options.sceneIds.filter((s) => board.scenes.some((x) => x.id === s)) : board.scenes.map((s) => s.id);
    if (!ids.length) throw new Error('Add a scene first.');
    const empty = board.scenes.filter((s) => ids.includes(s.id) && !s.prompt.trim() && !s.shotId);
    if (empty.length) throw new Error(`Scene ${board.scenes.indexOf(empty[0]) + 1} has no raw shot and no prompt.`);
    const planOnly = !!options.plan;
    const assemble = !planOnly && (options.assemble ?? !options.sceneIds?.length);
    const view = await this.sync(agent, board, ids, planOnly ? 'plan' : 'render');
    board = this.get(id)!;
    if (!planOnly) for (const scene of board.scenes) if (ids.includes(scene.id)) Object.assign(scene, { status: 'queued', note: null });
    let thread = board.threadId ? this.deps.store.thread(board.threadId) : null;
    if (!thread) {
      thread = this.deps.store.createThread(agent.id, `Storyboard: ${board.title}`);
      this.deps.bus.emit({ type: 'thread', thread });
    }
    const which = ids.length === board.scenes.length ? 'all scenes' : ids.map((s) => `scene ${board.scenes.findIndex((x) => x.id === s) + 1}`).join(', ');
    const run = this.deps.runs.enqueue({
      agentId: agent.id,
      threadId: thread.id,
      prompt: planOnly ? planPrompt(view, ids, options.note) : renderPrompt(view, ids, assemble, options.note),
      display: {
        role: 'user',
        author: 'You',
        content: planOnly
          ? `Study ${which} of "${board.title}" and write the Higgsfield prompts (no rendering).${options.note ? `\n\n${options.note}` : ''}`
          : `Render ${which} of "${board.title}"${assemble ? ' and cut the final video' : ''}.${options.note ? `\n\n${options.note}` : ''}`,
      },
      trigger: 'user',
    });
    Object.assign(board, { status: 'rendering', mode: planOnly ? 'plan' : 'render', runId: run.id, threadId: thread.id, note: null });
    this.save(board);
    this.deps.log.info({ component: 'storyboard', agentId: agent.id, storyboardId: id, runId: run.id, scenes: ids.length }, `Render started: ${board.title}`);
    return { run, storyboard: board };
  }

  /** When a render's run ends, scenes it never reported on are marked so the owner sees what is missing. */
  private runEnded(runId: string, status: string) {
    const board = this.deps.store.storyboardByRun(runId);
    if (!board) return;
    let touched = false;
    for (const scene of board.scenes)
      if (scene.status === 'queued' || scene.status === 'rendering') {
        Object.assign(scene, { status: 'failed', note: status === 'cancelled' ? 'The render was stopped.' : 'The render ended before this scene was finished.' });
        touched = true;
      }
    if (board.status === 'rendering') {
      board.status = board.mode === 'plan' ? (board.final ? 'done' : 'draft') : board.final && status === 'succeeded' ? 'done' : status === 'succeeded' ? 'draft' : 'failed';
      if (board.mode === 'plan' && status !== 'succeeded') board.note = status === 'cancelled' ? 'Planning was stopped.' : 'Planning ended early; scenes without a plan were not studied.';
      delete board.mode;
      touched = true;
    }
    if (touched) this.save(board);
  }
}

const lastLines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-4)
    .join(' / ')
    .slice(0, 600);

const q = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
const n = (v: number) => String(Math.round(v * 1000) / 1000);

type AgentView = ReturnType<StoryboardManager['agentView']>;

/**
 * The ffmpeg script that cuts a storyboard into one video. Each scene becomes a segment of exactly its
 * timeline length (scaled and padded to the frame, with its own sound or silence); segments join with
 * cuts, dips to black ("fade") or crossfades ("dissolve") that keep the total length; then the audio
 * track is mixed in. Whatever clips exist when it runs are used, so it works before, during and after renders.
 */
export function assemblyScript(view: AgentView): string {
  const { width: W, height: H } = view.resolution;
  const FPS = view.fps;
  const total = view.total_length;
  const scenes = view.scenes;
  const FADE = 0.3;
  const lines = [
    '#!/usr/bin/env bash',
    `# Cuts "${view.title.replace(/[\r\n]/g, ' ')}" into ${view.final_path}. Written by AgentDeck; run it again after changing clips.`,
    'set -euo pipefail',
    `cd ${q(view.folder)}`,
    'T=.assemble',
    'rm -rf "$T" && mkdir -p "$T"',
    'has_audio() { [ -n "$(ffprobe -v error -select_streams a -show_entries stream=index -of csv=p=0 "$1" 2>/dev/null)" ]; }',
    'run() { ffmpeg -hide_banner -loglevel error -y "$@"; }',
    `VF='scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${FPS},format=yuv420p'`,
    `AF='aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo'`,
    'ENC=(-c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p -c:a aac -b:a 192k -ar 48000)',
    '',
  ];
  if (!scenes.length) lines.push('echo "No scenes." >&2; exit 1');
  scenes.forEach((scene, i) => {
    const L = scene.length;
    const prev = scenes[i - 1];
    const fin = prev?.transition_to_next === 'fade' ? Math.min(FADE, L / 3) : 0;
    const fout = scene.transition_to_next === 'fade' && i < scenes.length - 1 ? Math.min(FADE, L / 3) : 0;
    const vfade = `${fin ? `,fade=t=in:st=0:d=${n(fin)}` : ''}${fout ? `,fade=t=out:st=${n(L - fout)}:d=${n(fout)}` : ''}`;
    const afade = `${fin ? `,afade=t=in:st=0:d=${n(fin)}` : ''}${fout ? `,afade=t=out:st=${n(L - fout)}:d=${n(fout)}` : ''}`;
    const out = scene.output || scene.output_path;
    const raw = scene.raw_shot;
    const still = scene.reference_images[0]?.path;
    const seg = `"$T/s${i}.mp4"`;
    lines.push(`# Scene ${i + 1}: ${(scene.title || 'untitled').replace(/[\r\n]/g, ' ')} (${n(L)} s)`);
    // The picture: the generated clip, else the trimmed raw shot, else the first reference image, else black.
    lines.push(`VS=(); AS=()`);
    lines.push(`if [ -s ${q(out)} ]; then VS=(-t ${n(L)} -i ${q(out)});`);
    if (raw) lines.push(`elif [ -s ${q(raw.path)} ]; then VS=(-ss ${n(raw.use_from)} -t ${n(L)} -i ${q(raw.path)});`);
    if (still) lines.push(`elif [ -s ${q(still)} ]; then VS=(-loop 1 -framerate ${FPS} -t ${n(L)} -i ${q(still)});`);
    lines.push(`else VS=(-f lavfi -t ${n(L)} -i color=c=black:s=${W}x${H}:r=${FPS}); fi`);
    // The sound: the generated clip's, else the raw shot's (same timing), else silence.
    lines.push(`if [ -s ${q(out)} ] && has_audio ${q(out)}; then AS=(-t ${n(L)} -i ${q(out)});`);
    if (raw) lines.push(`elif [ -s ${q(raw.path)} ] && has_audio ${q(raw.path)}; then AS=(-ss ${n(raw.use_from)} -t ${n(L)} -i ${q(raw.path)});`);
    lines.push(`else AS=(-f lavfi -t ${n(L)} -i anullsrc=r=48000:cl=stereo); fi`);
    lines.push(
      `run "\${VS[@]}" "\${AS[@]}" -filter_complex "[0:v]$VF,tpad=stop_mode=clone:stop_duration=${n(L)},trim=duration=${n(L)},setpts=PTS-STARTPTS${vfade}[v];[1:a]$AF,apad=whole_dur=${n(L)},atrim=duration=${n(L)},asetpts=PTS-STARTPTS,volume=${n(scene.sound_level)}${afade}[a]" -map "[v]" -map "[a]" -r ${FPS} "\${ENC[@]}" -t ${n(L)} ${seg}`,
      '',
    );
  });
  // Join the scenes.
  const dissolves = scenes.slice(0, -1).some((s) => s.transition_to_next === 'dissolve');
  if (scenes.length === 1) lines.push('cp "$T/s0.mp4" "$T/joined.mp4"');
  else if (!dissolves) {
    lines.push(`: > "$T/list.txt"`, `for i in $(seq 0 ${scenes.length - 1}); do echo "file 's$i.mp4'" >> "$T/list.txt"; done`, 'run -f concat -safe 0 -i "$T/list.txt" -c copy "$T/joined.mp4"');
  } else {
    const inputs = scenes.map((_, i) => `-i "$T/s${i}.mp4"`).join(' ');
    const graph: string[] = [];
    let cv = '[0:v]';
    let ca = '[0:a]';
    let acc = scenes[0].length;
    for (let i = 1; i < scenes.length; i++) {
      const before = scenes[i - 1];
      if (before.transition_to_next === 'dissolve') {
        const D = Math.min(0.5, before.length / 2, scenes[i].length / 2);
        graph.push(`${cv}tpad=stop_mode=clone:stop_duration=${n(D)}[pv${i}]`, `[pv${i}][${i}:v]xfade=transition=fade:duration=${n(D)}:offset=${n(acc)}[v${i}]`);
        graph.push(`${ca}apad=pad_dur=${n(D)}[pa${i}]`, `[pa${i}][${i}:a]acrossfade=d=${n(D)}:c1=tri:c2=tri[a${i}]`);
      } else {
        graph.push(`${cv}[${i}:v]concat=n=2:v=1:a=0[v${i}]`, `${ca}[${i}:a]concat=n=2:v=0:a=1[a${i}]`);
      }
      cv = `[v${i}]`;
      ca = `[a${i}]`;
      acc += scenes[i].length;
    }
    lines.push(`run ${inputs} -filter_complex ${q(graph.join(';'))} -map ${q(cv)} -map ${q(ca)} -r ${FPS} "\${ENC[@]}" -t ${n(total)} "$T/joined.mp4"`);
  }
  lines.push('');
  // Lay the audio track under it.
  const clips = view.audio.filter((a) => a.start < total && a.length > 0);
  if (!clips.length) lines.push(`run -i "$T/joined.mp4" -c copy -movflags +faststart -t ${n(total)} "$T/final.mp4"`);
  else {
    const graph: string[] = [];
    clips.forEach((a, k) => {
      const fi = Math.min(a.fade_in, a.length / 2);
      const fo = Math.min(a.fade_out, a.length / 2);
      const delay = Math.round(a.start * 1000);
      graph.push(
        `[${k + 1}:a]atrim=start=${n(a.trim_in)}:duration=${n(a.length)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${n(a.volume)}${fi ? `,afade=t=in:st=0:d=${n(fi)}` : ''}${fo ? `,afade=t=out:st=${n(a.length - fo)}:d=${n(fo)}` : ''},adelay=${delay}|${delay}[m${k}]`,
      );
    });
    graph.push(`[0:a]${clips.map((_, k) => `[m${k}]`).join('')}amix=inputs=${clips.length + 1}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.97[aout]`);
    lines.push(
      `run -i "$T/joined.mp4" ${clips.map((a) => `-i ${q(a.path)}`).join(' ')} -filter_complex ${q(graph.join(';'))} -map 0:v -map '[aout]' -c:v copy -c:a aac -b:a 192k -ar 48000 -movflags +faststart -t ${n(total)} "$T/final.mp4"`,
    );
  }
  lines.push(`mv "$T/final.mp4" ${q(view.final_path)}`, 'rm -rf "$T"', `echo ${q(view.final_path)}`, '');
  return lines.join('\n');
}

async function* iterateWeb(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** How the agent studies a scene before writing anything: the footage, the references, the owner's words. */
const STUDY = [
  '   - The footage (when the scene has a raw shot): ffprobe it (resolution, fps, length, whether it has sound). Extract about 6 frames spread over the part to use (use_from..use_to), including the first and last, e.g. `ffmpeg -ss <t> -i <raw_shot.path> -frames:v 1 -q:v 3 <folder>/study/<scene number>-<n>.jpg`, then open every frame image and look at it. Note who and what is in shot (faces, age, hair, wardrobe), products and any readable text or logos, the setting, the light (direction, hardness, colour temperature), the palette and grade, the shot size, angle and lens feel, depth of field, and how the camera and the subject move from frame to frame and how fast.',
  '   - The reference images: open each one and decide what it is for: a character or face to keep, a product, an outfit, a location, a look or grade, a framing.',
  '   - The owner\'s words: the scene prompt and the storyboard brief. Separate what they want kept from what they want changed; when the two disagree, the scene prompt wins. Look at the neighbouring scenes too, so the cut matches.',
  '   - The model: HIGGSFIELD_MCP_MODELS_EXPLORE {action: "get", model_id} for the scene\'s model (once per model; no credits): its modes, media roles, durations, aspect ratios, parameters and any prompting advice it gives.',
];

/** How the agent writes the Higgsfield prompt and picks the settings. */
const CRAFT = [
  '   Write the prompt for that model the way a director briefs a crew, in concrete sentences, about 60-150 words (fix-up models such as upscalers, frame rate, background removal and lip sync need little or no prompt):',
  '   - the result in one sentence first;',
  '   - subject and action; when the footage is edited, describe its real motion and timing so the model keeps them;',
  '   - what must stay exactly: faces and identity, product shape and label text, logos, framing, motion;',
  '   - what changes: set, wardrobe, time of day, weather, effects, as the owner asked;',
  '   - camera: shot size, angle, lens feel and the move (static, push in, pan, handheld), matching the footage when it is edited;',
  '   - light and colour: direction, quality, colour temperature, grade and mood, carrying the brief\'s look so the scenes cut together;',
  '   - name each reference image by its role ("the jacket from the second reference image"); put exact on-screen text in quotes; describe what to show rather than what to avoid; one look per scene.',
  '   Settings: keep every model_option the owner picked. Choose the rest from what the model offers: the mode that fits (editing the footage when there is a raw shot and the model takes video), the resolution for the storyboard (1080p when offered), the duration nearest the scene length, the storyboard\'s aspect ratio, and generated audio only when the scene needs new sound.',
];

/** The instructions for planning: study each scene and write its Higgsfield prompt, without generating anything. */
export function planPrompt(view: ReturnType<StoryboardManager['agentView']>, ids: string[], note?: string) {
  const lines = [
    `Plan storyboard "${view.title}" (id ${view.id}): study the scenes with "plan_now": true (${ids.length} of ${view.scenes.length}) and write the prompt and settings each will be rendered with. Its full plan is in ${view.folder}/storyboard.json; read it first.`,
    'Do not generate anything and spend no Higgsfield credits: this is the step the owner reviews before rendering. Higgsfield calls that only read (models, presets) are fine.',
    note ? `\nThe owner adds: ${note}` : '',
    '',
    'For each scene to plan, in timeline order:',
    '1. Study it:',
    ...STUDY,
    '2. Write its Higgsfield prompt and choose its settings.',
    ...CRAFT,
    '3. Call storyboard_scene_plan with the prompt, the model, the model_options to send, and notes for the owner: what you saw in the footage and the references, what the prompt keeps and what it changes, why these settings, and anything that may not work (for example the model cannot take video, the scene is shorter than the model makes, a reference does not match the footage).',
    '',
    'End with a short summary per scene, and any question you need the owner to answer before rendering.',
  ];
  return lines.filter((l) => l !== '').join('\n').replace(/\n(?=For each|End with)/g, '\n\n');
}

/** The instructions for one render. Kept here (not in the persona) so they hold even if the persona is edited. */
export function renderPrompt(view: ReturnType<StoryboardManager['agentView']>, ids: string[], assemble: boolean, note?: string) {
  const lines = [
    `Render storyboard "${view.title}" (id ${view.id}). Its full plan is in ${view.folder}/storyboard.json; read it first. Scenes with "render_now": true are the ones to make now (${ids.length} of ${view.scenes.length}).`,
    note ? `\nThe owner adds: ${note}` : '',
    '',
    'For each scene to render, in timeline order:',
    `1. Call storyboard_scene_status with status "rendering" so the owner sees progress on the timeline.`,
    '2. Prepare the raw shot: cut it to use_from..use_to with ffmpeg.',
    '3. The prompt and settings:',
    '   - If the scene has a "plan" with "matches_scene": true, the owner has seen it: send its prompt, model and model_options as written (change only what the model refuses, and say what you changed).',
    '   - Otherwise study the scene and write them first, then record them with storyboard_scene_plan so the owner can see what was sent:',
    ...STUDY,
    ...CRAFT,
    '4. Generate the clip on Higgsfield through your Composio tools (toolkit "higgsfield_mcp"; find tools with COMPOSIO_SEARCH_TOOLS and run them with COMPOSIO_MULTI_EXECUTE_TOOL), with the model and settings from step 3:',
    '   a. HIGGSFIELD_MCP_MEDIA_UPLOAD {files: [{filename, content_type}]} for the trimmed shot and the reference images, upload the bytes to the presigned URLs it returns (curl -X PUT with the given headers), then HIGGSFIELD_MCP_MEDIA_CONFIRM for each media id. Files go straight to Higgsfield; never upload the footage anywhere else.',
    '   b. HIGGSFIELD_MCP_GENERATE_VIDEO with params {model, prompt, aspect_ratio (when the model takes one), ...model_options, medias: [{value: media_id, role}]}. Use the mode and media roles that model supports:',
    '      - scene with a raw shot: when the model takes video (a role like video_references, input_video or video), give it the trimmed shot so the real footage is edited and keeps its motion and timing; with Seedance 2.5 that is mode "video_edit", the shot as "video_references" and the reference images as "image_references", billed by clip length, and the clip must be 4-30 s (if the part to use is shorter, upload a 4 s stretch around it and trim the result back; if longer, split it into parts and join them). When the model does not take video, give the frame of the trimmed shot that best shows the scene as "start_image" (or "image"), plus the reference images where the model takes them.',
    '      - no raw shot but reference images: the images as "image_references", or the first one as "start_image"/"image", whichever the model takes.',
    '      - neither: text to video.',
    '      - models that work on an existing clip (upscalers, frame rate, background removal, lip sync, dubbing, voice change): give them the scene\'s generated clip when it has one ("output"), else the trimmed shot; lip sync takes the audio that plays under the scene on the timeline (see "audio"), cut to the scene.',
    '      Duration: the scene length rounded to whole seconds, moved to the nearest length the model allows. If the clip comes out longer than the scene, trim it to the scene length after downloading.',
    '      First call it with get_cost: true to get the price in credits; then generate (without get_cost).',
    '   c. HIGGSFIELD_MCP_JOB_STATUS {jobId, sync: true} until the job finishes (wait poll_after_seconds between calls), download the result to the scene\'s output_path, check it plays (ffprobe), and look at a few frames of it: if it clearly misses the plan (wrong person, broken product, ignored the footage), say so in the note. Then call storyboard_scene_status with status "done" and the output path. On failure call it with status "failed" and a short reason, and go on to the next scene. If the chosen model refuses the inputs, say so in the failure reason rather than switching models.',
    '   Only if "higgsfield_mcp" is not connected, fall back to the "higgsfield" toolkit (HIGGSFIELD_GENERATE_SEEDANCE_2_5_IMAGE_VIDEO with a key frame and HIGGSFIELD_GET_REQUEST_STATUS); its images must be reachable by URL, so use public_url or storyboard_publish_file, and if there is no public address say so instead of uploading the footage elsewhere. If neither is connected, stop and tell the owner to connect Higgsfield MCP under Connectors.',
    'Every generation spends the owner\'s Higgsfield credits: generate each scene once, only re-generate when the result is clearly broken, and add up the credits you used.',
  ];
  if (assemble)
    lines.push(
      '',
      `Then cut the final video: run \`bash ${view.folder}/assemble.sh\`. AgentDeck wrote it from the timeline: every scene in order (its clip at output_path, else the trimmed raw shot), each scene's own sound at its sound_level, the audio track (music, voice-over, effects) at the set times, volumes and fades, and the transitions, at ${view.resolution.width}x${view.resolution.height}, ${view.fps} fps, ${view.total_length} s. Do not cut it by hand; if the script fails, fix the scene clip that broke it and run it again. Then call storyboard_final with ${view.final_path}, and show it in your reply: ![${view.title}](${view.final_path}).`,
    );
  else lines.push('', 'Do not cut the final video this time.');
  lines.push('', 'End with a short summary: what was made, what failed and why, and how many generations and credits you used.');
  return lines.filter((l) => l !== '').join('\n').replace(/\n(?=For each|Then cut|Do not cut|End with)/g, '\n\n');
}
