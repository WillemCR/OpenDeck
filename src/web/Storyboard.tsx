import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Clapperboard,
  Copy,
  Download,
  Film,
  ImagePlus,
  Magnet,
  Maximize2,
  Music,
  Pause,
  Play,
  Plus,
  Redo2,
  ScanEye,
  Scissors,
  Square,
  Trash2,
  Undo2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { api, fmtBytes, fmtTime } from './api.ts';
import { useBusEvents } from './live.ts';
import { go } from './App.tsx';
import { agentFileUrl } from '../shared/files.ts';
import type { Agent, AudioClip, Scene, ScenePlan, Storyboard, StoryboardAspect, StoryboardMedia } from '../shared/types.ts';
import { DEFAULT_VIDEO_MODEL, planBasis } from '../shared/video-models.ts';
import { ModelSelect, SceneModel, modelName, useVideoModels } from './ModelPicker.tsx';
import type { VideoModelList } from '../shared/video-models.ts';
import { Filmstrip, MAX_WAVEFORM_BYTES, Waveform } from './media-preview.tsx';

const ASPECTS: StoryboardAspect[] = ['16:9', '9:16', '1:1', '4:5'];
const ratio = (a: StoryboardAspect) => {
  const [w, h] = a.split(':').map(Number);
  return w / h;
};
const mediaUrl = (board: Storyboard, id: string) => `/api/storyboards/${board.id}/media/${id}`;
const clock = (s: number) => {
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${rest.toFixed(1).padStart(4, '0')}`;
};
const round = (n: number) => Math.round(n * 100) / 100;

function sceneLength(scene: Scene, media: StoryboardMedia[]) {
  const shot = scene.shotId ? media.find((m) => m.id === scene.shotId) : null;
  if (shot?.duration) return round(Math.max(0.1, (scene.trimOut ?? shot.duration) - scene.trimIn));
  return scene.duration;
}

/** A readable file name for a scene's generated clip: "02-title.mp4". */
function sceneFileName(board: Storyboard, scene: Scene) {
  const n = String(board.scenes.findIndex((x) => x.id === scene.id) + 1).padStart(2, '0');
  const name = (scene.title || scene.prompt || 'scene')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${n}-${name || 'scene'}.${scene.output?.split('.').pop() || 'mp4'}`;
}

/** How long an audio clip plays on the timeline (same rule as the export). */
function audioLength(clip: AudioClip, media: StoryboardMedia | undefined, total: number) {
  const natural = clip.length ?? (media?.duration ? media.duration - clip.trimIn : total - clip.start);
  return round(Math.max(0, Math.min(natural, total - clip.start)));
}
/** The volume of an audio clip at a moment, with its fades. */
function gainAt(clip: AudioClip, local: number, len: number) {
  let g = clip.volume;
  if (clip.fadeIn > 0 && local < clip.fadeIn) g *= local / clip.fadeIn;
  if (clip.fadeOut > 0 && local > len - clip.fadeOut) g *= Math.max(0, (len - local) / clip.fadeOut);
  return Math.max(0, Math.min(1, g));
}
/** What the server stores from an edit (render results stay server-side). */
const payload = (b: Storyboard, planEdits?: Set<string>) => ({
  title: b.title,
  aspect: b.aspect,
  brief: b.brief,
  model: b.model ?? null,
  audio: (b.audio ?? []).map(({ id, mediaId, start, trimIn, length, volume, fadeIn, fadeOut }) => ({ id, mediaId, start, trimIn, length, volume, fadeIn, fadeOut })),
  scenes: b.scenes.map(({ id, title, prompt, shotId, trimIn, trimOut, refIds, duration, transition, sound, model, modelOptions, plan }) => ({
    id,
    title,
    prompt,
    shotId,
    trimIn,
    trimOut,
    refIds,
    duration,
    transition,
    sound: sound ?? 1,
    model: model ?? null,
    modelOptions: modelOptions ?? {},
    // The plan is the agent's; it is only sent back when the owner edited it.
    ...(planEdits?.has(id) ? { plan: plan ? { prompt: plan.prompt, model: plan.model, options: plan.options, notes: plan.notes } : null } : {}),
  })),
});

/** The parts of a storyboard an undo puts back (render results and media stay as they are). */
type Snapshot = Pick<Storyboard, 'title' | 'aspect' | 'brief' | 'model' | 'audio' | 'scenes'>;
const snapshot = (b: Storyboard): Snapshot => ({ title: b.title, aspect: b.aspect, brief: b.brief, model: b.model ?? null, audio: b.audio, scenes: b.scenes });

/** A new scene with the editor's defaults. */
const blankScene = (patch: Partial<Scene> = {}): Scene => ({
  id: crypto.randomUUID(),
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
  ...patch,
});

/** Typing focus: keyboard shortcuts leave these alone. */
const typing = (target: EventTarget | null) => {
  const el = target as HTMLElement | null;
  return !!el && (/INPUT|TEXTAREA|SELECT/.test(el.tagName) || el.isContentEditable);
};

type View = 'raw' | 'generated';
interface Segment {
  scene: Scene;
  index: number;
  start: number;
  length: number;
  kind: 'video' | 'image' | 'card';
  src: string | null;
  from: number;
  generated: boolean;
}

function segments(board: Storyboard, agentId: string, view: View): Segment[] {
  let start = 0;
  return board.scenes.map((scene, index) => {
    const length = sceneLength(scene, board.media);
    const shot = scene.shotId ? board.media.find((m) => m.id === scene.shotId) : null;
    const ref = scene.refIds.length ? board.media.find((m) => m.id === scene.refIds[0]) : null;
    let seg: Segment;
    if (view === 'generated' && scene.output) seg = { scene, index, start, length, kind: 'video', src: agentFileUrl(agentId, scene.output), from: 0, generated: true };
    else if (shot) seg = { scene, index, start, length, kind: 'video', src: mediaUrl(board, shot.id), from: scene.trimIn, generated: false };
    else if (ref) seg = { scene, index, start, length, kind: 'image', src: mediaUrl(board, ref.id), from: 0, generated: false };
    else seg = { scene, index, start, length, kind: 'card', src: null, from: 0, generated: false };
    start += length;
    return seg;
  });
}

/** Reads a file's length and size in the browser before it uploads, so the timeline knows them at once. */
function readMeta(file: File): Promise<{ duration?: number; width?: number; height?: number }> {
  const url = URL.createObjectURL(file);
  const done = <T,>(value: T) => {
    URL.revokeObjectURL(url);
    return value;
  };
  return new Promise((resolve) => {
    if (file.type.startsWith('image/')) {
      const img = new Image();
      img.onload = () => resolve(done({ width: img.naturalWidth, height: img.naturalHeight }));
      img.onerror = () => resolve(done({}));
      img.src = url;
      return;
    }
    if (file.type.startsWith('video/') || file.type.startsWith('audio/') || /\.(mov|mkv|m4v)$/i.test(file.name)) {
      const el = document.createElement(file.type.startsWith('audio/') ? 'audio' : 'video');
      el.preload = 'metadata';
      el.onloadedmetadata = () =>
        resolve(done({ duration: el.duration, width: (el as HTMLVideoElement).videoWidth || undefined, height: (el as HTMLVideoElement).videoHeight || undefined }));
      el.onerror = () => resolve(done({}));
      el.src = url;
      return;
    }
    resolve(done({}));
  });
}

function upload(board: Storyboard, file: File, onProgress: (p: number) => void): Promise<StoryboardMedia> {
  return readMeta(file).then(
    (meta) =>
      new Promise((resolve, reject) => {
        const q = new URLSearchParams({ name: file.name });
        for (const [k, v] of Object.entries(meta)) if (v && Number.isFinite(v)) q.set(k, String(v));
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/api/storyboards/${board.id}/media?${q}`);
        xhr.setRequestHeader('X-AgentDeck', '1');
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
        xhr.onload = () => {
          let data: { error?: string } & Partial<StoryboardMedia> = {};
          try {
            data = JSON.parse(xhr.responseText);
          } catch {
            /* not JSON */
          }
          if (xhr.status >= 200 && xhr.status < 300) resolve(data as StoryboardMedia);
          else reject(new Error(data.error ?? `Upload failed (${xhr.status})`));
        };
        xhr.onerror = () => reject(new Error('Upload failed. Check the connection.'));
        xhr.send(file);
      }),
  );
}

export function StoryboardTab({ agent, boardId }: { agent: Agent; boardId?: string }) {
  const [boards, setBoards] = useState<Storyboard[] | null>(null);
  const [error, setError] = useState<string>();
  const load = useCallback(() => void api<Storyboard[]>(`/agents/${agent.id}/storyboards`).then(setBoards).catch((e: Error) => setError(e.message)), [agent.id]);
  useEffect(load, [load]);
  useBusEvents(
    (e) => {
      if (e.type === 'storyboard' && e.storyboard.agentId === agent.id)
        setBoards((list) => (list ? [e.storyboard, ...list.filter((b) => b.id !== e.storyboard.id)].sort((a, b) => b.updatedAt - a.updatedAt) : list));
      if (e.type === 'storyboard_deleted' && e.agentId === agent.id) setBoards((list) => list?.filter((b) => b.id !== e.storyboardId) ?? list);
    },
    [agent.id],
  );
  const create = async () => {
    try {
      const board = await api<Storyboard>(`/agents/${agent.id}/storyboards`, 'POST', { title: 'Untitled video', aspect: '16:9' });
      go(`/agent/${agent.id}/storyboard/${board.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const board = boardId ? boards?.find((b) => b.id === boardId) : undefined;
  if (boardId && board) return <Editor key={board.id} agent={agent} initial={board} />;
  if (boardId && boards && !board)
    return (
      <div className="empty">
        <p>That storyboard was deleted.</p>
        <a className="button" href={`#/agent/${agent.id}/storyboard`}>
          All storyboards
        </a>
      </div>
    );

  return (
    <div className="page-section sb-index">
      <div className="panel-head">
        <div>
          <h3>Storyboards</h3>
          <p className="muted small">
            Build a video from your own footage: each scene is a raw shot with the part to use, reference images and a prompt. Check the cut on the timeline, then let{' '}
            {agent.name} render it on Higgsfield with the model you pick for each scene.
          </p>
        </div>
        <button className="primary" onClick={() => void create()}>
          <Plus size={14} /> New video
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {!boards && !error && <p className="muted">Loading storyboards…</p>}
      {boards && !boards.length && (
        <div className="empty">
          <Clapperboard size={28} />
          <p>No storyboards yet. Start one, or ask {agent.name} in chat to plan one from your footage.</p>
        </div>
      )}
      <div className="sb-cards">
        {boards?.map((b) => {
          const total = b.scenes.reduce((sum, s) => sum + sceneLength(s, b.media), 0);
          const cover = b.scenes.map((s) => s.shotId ?? s.refIds[0]).find(Boolean);
          const coverMedia = cover ? b.media.find((m) => m.id === cover) : null;
          return (
            <a key={b.id} className="sb-card" href={`#/agent/${agent.id}/storyboard/${b.id}`}>
              <span className="sb-card-cover" style={{ aspectRatio: String(ratio(b.aspect)) }}>
                {coverMedia?.kind === 'video' && <video src={`${mediaUrl(b, coverMedia.id)}#t=${b.scenes[0]?.trimIn ?? 0.1}`} muted preload="metadata" />}
                {coverMedia?.kind === 'image' && <img src={mediaUrl(b, coverMedia.id)} alt="" />}
                {!coverMedia && <Film size={22} />}
              </span>
              <strong>{b.title}</strong>
              <span className="muted small">
                {b.scenes.length} scene{b.scenes.length === 1 ? '' : 's'}, {clock(total)} · {b.aspect}
              </span>
              <span className={`pill pill-${b.status === 'rendering' ? 'running' : b.status}`}>{b.status}</span>
            </a>
          );
        })}
      </div>
    </div>
  );
}

function Editor({ agent, initial }: { agent: Agent; initial: Storyboard }) {
  const [board, setBoard] = useState(initial);
  const [selected, setSelectedScene] = useState<string | null>(initial.scenes[0]?.id ?? null);
  const [selectedAudio, setSelectedAudio] = useState<string | null>(null);
  const setSelected = (id: string | null) => {
    setSelectedScene(id);
    setSelectedAudio(null);
  };
  const [view, setView] = useState<View>('raw');
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState<'saved' | 'saving' | 'error'>('saved');
  const [uploads, setUploads] = useState<Record<string, { name: string; progress: number }>>({});
  const [showFinal, setShowFinal] = useState(false);
  /** "mcp" = Higgsfield MCP (uploads files itself); "api" = the older toolkit that fetches images by link. */
  const [higgsfield, setHiggsfield] = useState<'unknown' | 'mcp' | 'api' | 'missing' | 'off'>('unknown');
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const dirty = useRef(false);
  const timer = useRef<number>(undefined);
  const models = useVideoModels(agent.id);
  /** The latest board, for edits made while a drag is under way. */
  const boardRef = useRef(board);
  boardRef.current = board;
  // Undo and redo: what the editable parts looked like before each burst of edits.
  const undoStack = useRef<Snapshot[]>([]);
  const redoStack = useRef<Snapshot[]>([]);
  const lastEdit = useRef(0);
  const [, setHistoryTick] = useState(0);
  /** Scenes whose plan the owner edited since the last save. */
  const planEdits = useRef(new Set<string>());

  // The agent edits too: take its changes, but keep what the owner is typing until it is saved.
  useBusEvents(
    (e) => {
      if (e.type === 'storyboard' && e.storyboard.id === board.id) {
        if (!dirty.current) setBoard(e.storyboard);
        else
          setBoard((b) => ({
            ...b,
            media: e.storyboard.media,
            status: e.storyboard.status,
            mode: e.storyboard.mode,
            final: e.storyboard.final,
            runId: e.storyboard.runId,
            threadId: e.storyboard.threadId,
            note: e.storyboard.note,
            exporting: e.storyboard.exporting,
            scenes: b.scenes.map((s) => {
              const fresh = e.storyboard.scenes.find((x) => x.id === s.id);
              return fresh ? { ...s, status: fresh.status, output: fresh.output, note: fresh.note, plan: planEdits.current.has(s.id) ? s.plan : fresh.plan } : s;
            }),
          }));
      }
    },
    [board.id],
  );

  useEffect(() => {
    void api<{ enabled: boolean; accounts: Array<{ toolkit: string; status: string }> }>(`/agents/${agent.id}/connections`)
      .then((r) => {
        const active = (toolkit: string) => r.accounts.some((a) => a.toolkit.toLowerCase() === toolkit && /active/i.test(a.status));
        setHiggsfield(!r.enabled ? 'off' : active('higgsfield_mcp') ? 'mcp' : active('higgsfield') ? 'api' : 'missing');
      })
      .catch(() => setHiggsfield('unknown'));
    void api<{ publicUrl: string }>('/settings')
      .then((s) => setPublicUrl(s.publicUrl || ''))
      .catch(() => undefined);
  }, [agent.id]);

  const save = useCallback((next: Storyboard) => {
    dirty.current = true;
    setSaving('saving');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(async () => {
      try {
        const sent = new Set(planEdits.current);
        const saved = await api<Storyboard>(`/storyboards/${next.id}`, 'PUT', payload(next, sent));
        for (const id of sent) planEdits.current.delete(id);
        dirty.current = false;
        setSaving('saved');
        setBoard((b) => ({ ...saved, scenes: saved.scenes.map((s) => b.scenes.find((x) => x.id === s.id && x.updatedAt > s.updatedAt) ?? s) }));
      } catch (e) {
        setSaving('error');
        setError(e instanceof Error ? e.message : String(e));
      }
    }, 500);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const apply = (next: Storyboard) => {
    boardRef.current = next;
    setBoard(next);
    save(next);
  };
  /** Every edit goes through here. Edits within 0.7 s of each other (a drag, typing) undo together. */
  const change = (patch: Partial<Storyboard>) => {
    const current = boardRef.current;
    const now = Date.now();
    if (now - lastEdit.current > 700) {
      undoStack.current.push(snapshot(current));
      if (undoStack.current.length > 100) undoStack.current.shift();
      redoStack.current = [];
      setHistoryTick((t) => t + 1);
    }
    lastEdit.current = now;
    apply({ ...current, ...patch });
  };
  const restore = (snap: Snapshot) => {
    const current = boardRef.current;
    // Render results stay what they are now; the rest goes back.
    const scenes = snap.scenes.map((s) => {
      const live = current.scenes.find((x) => x.id === s.id);
      return { ...s, ...(live ? { status: live.status, output: live.output, note: live.note } : {}), updatedAt: Date.now() };
    });
    apply({ ...current, ...snap, scenes });
    if (selected && !scenes.some((x) => x.id === selected)) setSelectedScene(scenes[0]?.id ?? null);
  };
  const undo = () => {
    const snap = undoStack.current.pop();
    if (!snap) return;
    redoStack.current.push(snapshot(boardRef.current));
    lastEdit.current = 0;
    restore(snap);
    setHistoryTick((t) => t + 1);
  };
  const redo = () => {
    const snap = redoStack.current.pop();
    if (!snap) return;
    undoStack.current.push(snapshot(boardRef.current));
    lastEdit.current = 0;
    restore(snap);
    setHistoryTick((t) => t + 1);
  };
  const changeScene = (id: string, patch: Partial<Scene>) => change({ scenes: boardRef.current.scenes.map((s) => (s.id === id ? { ...s, ...patch, updatedAt: Date.now() } : s)) });
  const addScene = (after?: number, patch: Partial<Scene> = {}) => {
    const scene = blankScene(patch);
    const scenes = [...boardRef.current.scenes];
    scenes.splice(after === undefined ? scenes.length : after + 1, 0, scene);
    change({ scenes });
    setSelected(scene.id);
    return scene;
  };
  const moveScene = (id: string, to: number) => {
    const board = boardRef.current;
    const scenes = [...board.scenes];
    const from = scenes.findIndex((s) => s.id === id);
    if (from < 0 || to < 0 || to >= scenes.length) return;
    const [scene] = scenes.splice(from, 1);
    scenes.splice(to, 0, scene);
    change({ scenes });
  };
  const removeScene = (id: string) => {
    const board = boardRef.current;
    const index = board.scenes.findIndex((s) => s.id === id);
    const scenes = board.scenes.filter((s) => s.id !== id);
    change({ scenes });
    setSelected(scenes[Math.min(index, scenes.length - 1)]?.id ?? null);
  };

  const newAudio = (mediaId: string, start: number): AudioClip => ({
    id: crypto.randomUUID(),
    mediaId,
    start: round(Math.max(0, start)),
    trimIn: 0,
    length: null,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
  });
  const addAudio = (mediaId: string, start: number) => {
    const clip = newAudio(mediaId, start >= total - 0.05 ? 0 : start);
    change({ audio: [...boardRef.current.audio, clip] });
    setSelectedScene(null);
    setSelectedAudio(clip.id);
  };
  const changeAudio = (id: string, patch: Partial<AudioClip>) => change({ audio: boardRef.current.audio.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
  const removeAudio = (id: string) => {
    change({ audio: boardRef.current.audio.filter((a) => a.id !== id) });
    setSelectedAudio(null);
  };

  /** Cuts the selected audio clip, or the scene under the playhead, in two at the playhead. */
  const split = () => {
    const board = boardRef.current;
    if (selectedAudio) {
      const clip = board.audio.find((a) => a.id === selectedAudio);
      if (!clip) return;
      const len = audioLength(clip, board.media.find((m) => m.id === clip.mediaId), total);
      const at = round(time - clip.start);
      if (at < 0.1 || at > len - 0.1) return setError('Put the playhead inside the audio clip to split it.');
      const second: AudioClip = { ...clip, id: crypto.randomUUID(), start: round(time), trimIn: round(clip.trimIn + at), length: round(len - at), fadeIn: 0 };
      change({ audio: board.audio.flatMap((a) => (a.id === clip.id ? [{ ...a, length: at, fadeOut: 0 }, second] : [a])) });
      setSelectedAudio(second.id);
      return;
    }
    const seg = segs.find((x) => time > x.start + 0.05 && time < x.start + x.length - 0.05);
    if (!seg) return setError('Put the playhead inside a scene to split it.');
    const at = round(time - seg.start);
    const s = seg.scene;
    const shot = s.shotId ? board.media.find((m) => m.id === s.shotId) : null;
    const first: Partial<Scene> = shot?.duration ? { trimOut: round(s.trimIn + at) } : { duration: Math.max(0.5, at) };
    const second = blankScene({
      ...s,
      id: crypto.randomUUID(),
      title: s.title ? `${s.title} (2)` : '',
      status: 'draft',
      output: null,
      note: null,
      plan: null,
      ...(shot?.duration ? { trimIn: round(s.trimIn + at), trimOut: s.trimOut } : { duration: Math.max(0.5, round(seg.length - at)) }),
    });
    change({ scenes: board.scenes.flatMap((x) => (x.id === s.id ? [{ ...x, ...first, updatedAt: Date.now() }, second] : [x])) });
    setSelected(second.id);
  };
  const duplicate = () => {
    const board = boardRef.current;
    if (selectedAudio) {
      const clip = board.audio.find((a) => a.id === selectedAudio);
      if (!clip) return;
      const len = audioLength(clip, board.media.find((m) => m.id === clip.mediaId), Math.max(total, clip.start + 1));
      const copy = { ...clip, id: crypto.randomUUID(), start: round(clip.start + len) };
      change({ audio: [...board.audio, copy] });
      setSelectedAudio(copy.id);
      return;
    }
    const index = board.scenes.findIndex((x) => x.id === selected);
    if (index < 0) return;
    const s = board.scenes[index];
    const copy = blankScene({ ...s, id: crypto.randomUUID(), title: s.title ? `${s.title} copy` : '', status: 'draft', output: null, note: null });
    const scenes = [...board.scenes];
    scenes.splice(index + 1, 0, copy);
    change({ scenes });
    setSelected(copy.id);
  };
  const deleteSelected = () => {
    if (selectedAudio) removeAudio(selectedAudio);
    else if (selected) removeScene(selected);
  };

  // Editing keys (Space is the monitor's): undo, redo, split, duplicate, delete, frame steps.
  const keys = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keys.current = (e: KeyboardEvent) => {
    if (typing(e.target) || e.altKey) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    const fps = 30;
    if (mod && key === 'z') e.shiftKey ? redo() : undo();
    else if (mod && key === 'y') redo();
    else if (mod && key === 'd') duplicate();
    else if (mod) return;
    else if (key === 's') split();
    else if (key === 'delete' || key === 'backspace') deleteSelected();
    else if ((key === 'arrowleft' || key === 'arrowright') && !(e.target as HTMLElement | null)?.closest?.('.sb-aclip')) {
      const step = (e.shiftKey ? 1 : 1 / fps) * (key === 'arrowleft' ? -1 : 1);
      setTime(Math.max(0, Math.min(total, Math.round((time + step) * fps) / fps)));
    } else if (key === 'home') setTime(0);
    else if (key === 'end') setTime(total);
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const addFiles = async (files: File[], use?: { sceneId: string; as: 'shot' | 'ref' } | { as: 'audio'; start: number }) => {
    setError(undefined);
    for (const file of files) {
      const key = crypto.randomUUID();
      setUploads((u) => ({ ...u, [key]: { name: file.name, progress: 0 } }));
      try {
        // Pending edits go first, so the upload's save does not overwrite them.
        const media = await upload(board, file, (progress) => setUploads((u) => ({ ...u, [key]: { name: file.name, progress } })));
        setBoard((b) => {
          let next = { ...b, media: b.media.some((m) => m.id === media.id) ? b.media : [...b.media, media] };
          if (use?.as === 'audio' && media.kind === 'audio') next = { ...next, audio: [...next.audio, newAudio(media.id, use.start)] };
          if (use && use.as !== 'audio') {
            next = {
              ...next,
              scenes: next.scenes.map((s) => {
                if (s.id !== use.sceneId) return s;
                if (use.as === 'shot' && media.kind === 'video') return { ...s, shotId: media.id, trimIn: 0, trimOut: null, updatedAt: Date.now() };
                if (media.kind === 'image') return { ...s, refIds: [...s.refIds, media.id].slice(0, 12), updatedAt: Date.now() };
                return s;
              }),
            };
          }
          if (use) save(next);
          return next;
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setUploads((u) => {
          const { [key]: _done, ...rest } = u;
          return rest;
        });
      }
    }
  };
  const useMedia = (media: StoryboardMedia, sceneId: string | null) => {
    if (media.kind === 'audio') return addAudio(media.id, time);
    if (!sceneId) return;
    const scene = board.scenes.find((s) => s.id === sceneId);
    if (!scene) return;
    if (media.kind === 'video') changeScene(sceneId, { shotId: media.id, trimIn: 0, trimOut: null });
    else if (!scene.refIds.includes(media.id)) changeScene(sceneId, { refIds: [...scene.refIds, media.id].slice(0, 12) });
  };
  const deleteMedia = async (media: StoryboardMedia) => {
    if (!confirm(`Delete ${media.name} from this storyboard? Scenes using it lose it.`)) return;
    try {
      setBoard(await api<Storyboard>(`/storyboards/${board.id}/media/${media.id}`, 'DELETE'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const render = async (sceneIds?: string[], options: { plan?: boolean } = {}) => {
    setError(undefined);
    try {
      window.clearTimeout(timer.current);
      if (dirty.current) {
        // Save first so the agent works from what is on screen.
        const sent = new Set(planEdits.current);
        await api(`/storyboards/${board.id}`, 'PUT', payload(boardRef.current, sent));
        for (const id of sent) planEdits.current.delete(id);
        dirty.current = false;
        setSaving('saved');
      }
      const body = options.plan ? { ...(sceneIds ? { sceneIds } : {}), plan: true } : sceneIds ? { sceneIds, assemble: false } : { assemble: true };
      const result = await api<{ storyboard: Storyboard }>(`/storyboards/${board.id}/render`, 'POST', body);
      setBoard(result.storyboard);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const exportVideo = async () => {
    setError(undefined);
    try {
      window.clearTimeout(timer.current);
      if (dirty.current) {
        const sent = new Set(planEdits.current);
        await api(`/storyboards/${board.id}`, 'PUT', payload(boardRef.current, sent));
        for (const id of sent) planEdits.current.delete(id);
        dirty.current = false;
        setSaving('saved');
      }
      setBoard(await api<Storyboard>(`/storyboards/${board.id}/export`, 'POST'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const stop = async () => {
    try {
      await api(`/storyboards/${board.id}/cancel`, 'POST');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const remove = async () => {
    if (!confirm(`Delete "${board.title}" and its uploaded footage? Clips already on ${agent.name}'s computer stay there.`)) return;
    await api(`/storyboards/${board.id}`, 'DELETE');
    go(`/agent/${agent.id}/storyboard`);
  };
  const connectHiggsfield = async () => {
    const tab = window.open('about:blank', '_blank');
    try {
      const { redirectUrl } = await api<{ redirectUrl: string }>(`/agents/${agent.id}/connections`, 'POST', { toolkit: 'higgsfield_mcp' });
      if (tab) tab.location.href = redirectUrl;
      else window.location.assign(redirectUrl);
    } catch (e) {
      tab?.close();
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const segs = useMemo(() => segments(board, agent.id, view), [board, agent.id, view]);
  const total = segs.reduce((sum, s) => sum + s.length, 0);
  const scene = selectedAudio ? null : (board.scenes.find((s) => s.id === selected) ?? null);
  const audioClip = selectedAudio ? (board.audio.find((a) => a.id === selectedAudio) ?? null) : null;
  const rendering = board.status === 'rendering';
  const anyOutput = board.scenes.some((s) => s.output);

  return (
    <div className="sb">
      <header className="sb-head">
        <a className="button small" href={`#/agent/${agent.id}/storyboard`} aria-label="All storyboards">
          <ArrowLeft size={13} />
        </a>
        <input className="sb-title" value={board.title} maxLength={120} aria-label="Video title" onChange={(e) => change({ title: e.target.value })} />
        <div className="seg" role="radiogroup" aria-label="Aspect ratio">
          {ASPECTS.map((a) => (
            <button key={a} role="radio" aria-checked={board.aspect === a} className={board.aspect === a ? 'on' : ''} onClick={() => change({ aspect: a })}>
              {a}
            </button>
          ))}
        </div>
        <label className="sb-default-model" title="The Higgsfield model scenes use unless they pick their own">
          <span className="muted small">Model</span>
          <ModelSelect list={models.list} value={board.model ?? null} label="Default model for every scene" onChange={(m) => change({ model: m })} />
        </label>
        <span className="muted small sb-save" aria-live="polite">
          {saving === 'saving' ? 'Saving…' : saving === 'error' ? 'Not saved' : 'Saved'}
        </span>
        <span className="grow" />
        {board.threadId && (
          <a className="button small" href={`#/agent/${agent.id}/chat/${board.threadId}`}>
            Render chat
          </a>
        )}
        <button
          disabled={!board.scenes.length || !!board.exporting || rendering}
          onClick={() => void exportVideo()}
          title="Cut the final video now from the clips you have (generated where ready, raw footage elsewhere), with the scenes' sound and the audio track. No credits."
        >
          <Film size={14} /> {board.exporting ? 'Exporting…' : 'Export'}
        </button>
        {rendering ? (
          <button className="small danger" onClick={() => void stop()}>
            <Square size={12} /> {board.mode === 'plan' ? 'Stop planning' : 'Stop render'}
          </button>
        ) : (
          <button
            disabled={!board.scenes.length || !!board.exporting}
            onClick={() => void render(undefined, { plan: true })}
            title={`${agent.name} studies every scene (frames of the footage, the reference images, your prompt) and writes the Higgsfield prompt and settings for you to review. No credits.`}
          >
            <ScanEye size={14} /> Plan
          </button>
        )}
        {rendering ? null : (
          <button className="primary" disabled={!board.scenes.length} onClick={() => void render()} title="Render every scene on Higgsfield with its model, then cut the final video. Uses Higgsfield credits.">
            <Wand2 size={14} /> Render video
          </button>
        )}
        <button className="icon" aria-label="Delete storyboard" onClick={() => void remove()}>
          <Trash2 size={14} />
        </button>
      </header>

      {higgsfield === 'missing' && (
        <p className="callout small">
          <span>
            {agent.name} renders on Higgsfield through Higgsfield MCP on Composio, which is not connected yet.{' '}
            <button className="link" onClick={() => void connectHiggsfield()}>
              Connect Higgsfield MCP
            </button>{' '}
            then refresh this page.
          </span>
        </p>
      )}
      {higgsfield === 'off' && (
        <p className="callout small">
          <span>
            Rendering uses Higgsfield MCP through Composio. Add a Composio key in <a href="#/settings">Settings</a>, then connect higgsfield_mcp under Connectors.
          </span>
        </p>
      )}
      {publicUrl === '' && higgsfield === 'api' && (
        <p className="callout small">
          <span>
            The Higgsfield toolkit you have connected fetches images by link (Higgsfield MCP uploads them instead). Set a Public URL in <a href="#/settings">Settings</a> (your tunnel address) so {agent.name} can share them; links only open the one file.
          </span>
        </p>
      )}
      {error && <p className="error">{error}</p>}
      {board.note && <p className="muted small sb-note">{board.note}</p>}

      <div className="sb-main">
        <section className="sb-stage">
          <Monitor
            board={board}
            segs={segs}
            total={total}
            time={time}
            setTime={setTime}
            playing={playing}
            setPlaying={setPlaying}
            final={showFinal && board.final ? agentFileUrl(agent.id, board.final) : null}
            onSegment={(s) => setSelected(s.scene.id)}
          />
          <div className="sb-transport">
            <button className="primary small" aria-label={playing ? 'Pause' : 'Play'} onClick={() => setPlaying(!playing)} disabled={!total && !showFinal}>
              {playing ? <Pause size={13} /> : <Play size={13} />}
            </button>
            <span className="sb-clock">
              {clock(time)} <span className="muted">/ {clock(total)}</span>
            </span>
            <span className="grow" />
            <div className="seg" role="radiogroup" aria-label="What to preview">
              <button role="radio" aria-checked={!showFinal && view === 'raw'} className={!showFinal && view === 'raw' ? 'on' : ''} onClick={() => (setShowFinal(false), setView('raw'))}>
                Raw cut
              </button>
              <button
                role="radio"
                aria-checked={!showFinal && view === 'generated'}
                className={!showFinal && view === 'generated' ? 'on' : ''}
                disabled={!anyOutput}
                onClick={() => (setShowFinal(false), setView('generated'))}
                title={anyOutput ? 'Generated clips, with raw footage where a scene is not rendered yet' : 'No scene is rendered yet'}
              >
                Generated
              </button>
              <button role="radio" aria-checked={showFinal} className={showFinal ? 'on' : ''} disabled={!board.final} onClick={() => (setPlaying(false), setShowFinal(true))}>
                Final
              </button>
            </div>
            {board.final && (
              <a className="button small" href={agentFileUrl(agent.id, board.final, false)} download>
                <Download size={12} /> Download
              </a>
            )}
            {anyOutput && (
              <details className="sb-scene-dl">
                <summary className="button small">
                  <Download size={12} /> Scenes
                </summary>
                <div className="sb-scene-dl-menu">
                  {board.scenes.map((sc, i) =>
                    sc.output ? (
                      <a key={sc.id} href={agentFileUrl(agent.id, sc.output, false)} download={sceneFileName(board, sc)}>
                        <Download size={12} /> {i + 1}. {sc.title || (sc.prompt ? sc.prompt.slice(0, 40) : 'Untitled')}
                      </a>
                    ) : null,
                  )}
                </div>
              </details>
            )}
          </div>
          <details className="sb-brief" open={!board.brief}>
            <summary>Look and feel for the whole video</summary>
            <textarea
              rows={3}
              value={board.brief}
              maxLength={8000}
              onChange={(e) => change({ brief: e.target.value })}
              placeholder="Style, grade, mood, pacing, what must stay true to the footage (faces, product, logos)…"
            />
          </details>
        </section>

        <aside className="sb-inspector" aria-label={audioClip ? 'Audio clip' : 'Scene'}>
          {audioClip ? (
            <AudioInspector
              key={audioClip.id}
              board={board}
              clip={audioClip}
              total={total}
              onChange={(patch) => changeAudio(audioClip.id, patch)}
              onRemove={() => removeAudio(audioClip.id)}
              onClose={() => setSelected(board.scenes[0]?.id ?? null)}
            />
          ) : scene ? (
            <Inspector
              key={scene.id}
              board={board}
              scene={scene}
              index={board.scenes.indexOf(scene)}
              agentId={agent.id}
              rendering={rendering}
              onChange={(patch) => changeScene(scene.id, patch)}
              onMove={(to) => moveScene(scene.id, to)}
              onRemove={() => removeScene(scene.id)}
              onFiles={(files, as) => void addFiles(files, { sceneId: scene.id, as })}
              onRender={() => void render([scene.id])}
              models={models}
              agentName={agent.name}
              planning={rendering && board.mode === 'plan'}
              onPlan={() => void render([scene.id], { plan: true })}
              onPlanChange={(plan) => {
                planEdits.current.add(scene.id);
                changeScene(scene.id, { plan });
              }}
            />
          ) : (
            <div className="empty">
              <p>Add a scene to start.</p>
              <button className="primary" onClick={() => addScene()}>
                <Plus size={14} /> Add scene
              </button>
            </div>
          )}
        </aside>
      </div>

      <Timeline
        board={board}
        segs={segs}
        total={total}
        time={time}
        playing={playing}
        aspect={ratio(board.aspect)}
        modelLabel={(sc) => (sc.model ? modelName(models.list, sc.model) : null)}
        canUndo={undoStack.current.length > 0}
        canRedo={redoStack.current.length > 0}
        onUndo={undo}
        onRedo={redo}
        onSplit={split}
        onDuplicate={duplicate}
        onDelete={deleteSelected}
        hasSelection={!!(selected || selectedAudio)}
        onTrimScene={changeScene}
        onTrimAudio={changeAudio}
        onNewScene={(mediaId, files) => {
          if (mediaId) {
            const media = board.media.find((m) => m.id === mediaId);
            if (media?.kind === 'video') addScene(undefined, { shotId: media.id });
            else if (media?.kind === 'image') addScene(undefined, { refIds: [media.id] });
          } else if (files?.length) {
            const scene = addScene();
            void addFiles(files, { sceneId: scene.id, as: files.some((f) => f.type.startsWith('video/') || /\.(mov|mkv|m4v)$/i.test(f.name)) ? 'shot' : 'ref' });
          }
        }}
        selected={selected}
        onSeek={(t) => {
          setTime(t);
        }}
        onSelect={setSelected}
        onMove={moveScene}
        onAdd={() => addScene(board.scenes.findIndex((s) => s.id === selected))}
        onDropMedia={(sceneId, mediaId) => {
          const media = board.media.find((m) => m.id === mediaId);
          if (media) useMedia(media, sceneId);
        }}
        onDropFiles={(sceneId, files) => void addFiles(files, { sceneId, as: files.some((f) => f.type.startsWith('video/')) ? 'shot' : 'ref' })}
        selectedAudio={selectedAudio}
        onSelectAudio={(id) => {
          setSelectedScene(null);
          setSelectedAudio(id);
        }}
        onMoveAudio={(id, start) => changeAudio(id, { start })}
        onDropAudio={(mediaId, start) => addAudio(mediaId, start)}
        onDropAudioFiles={(files, start) => void addFiles(files, { as: 'audio', start })}
      />

      <Library
        board={board}
        uploads={Object.values(uploads)}
        selectedScene={scene}
        onFiles={(files) => void addFiles(files)}
        onUse={(m) => useMedia(m, selected)}
        onDelete={(m) => void deleteMedia(m)}
      />
    </div>
  );
}

/** Plays the cut: each scene's footage (or generated clip) for its length, one after another. */
function Monitor(props: {
  board: Storyboard;
  segs: Segment[];
  total: number;
  time: number;
  setTime: (t: number) => void;
  playing: boolean;
  setPlaying: (p: boolean) => void;
  final: string | null;
  onSegment: (s: Segment) => void;
}) {
  const { board, segs, total, time, setTime, playing, setPlaying, final, onSegment } = props;
  const video = useRef<HTMLVideoElement>(null);
  const timeRef = useRef(time);
  timeRef.current = time;
  const index = Math.max(
    0,
    segs.findIndex((s) => time >= s.start && time < s.start + s.length),
  );
  const seg = time >= total && segs.length ? segs[segs.length - 1] : segs[index];
  const lastSeg = useRef<string>(undefined);

  // Keep the video element on the right file and moment.
  useEffect(() => {
    const el = video.current;
    if (!el || final || !seg || seg.kind !== 'video') return;
    const key = `${seg.scene.id}:${seg.src}`;
    const want = seg.from + (timeRef.current - seg.start);
    if (lastSeg.current !== key) {
      lastSeg.current = key;
      el.src = seg.src!;
      el.currentTime = want;
    } else if (Math.abs(el.currentTime - want) > 0.35 && !playing) el.currentTime = want;
    if (playing) void el.play().catch(() => undefined);
    else el.pause();
  }, [seg, playing, time, final]);

  // The scene's own sound level (the browser plays up to 100%).
  useEffect(() => {
    if (video.current && seg) video.current.volume = Math.max(0, Math.min(1, seg.scene.sound ?? 1));
  }, [seg]);

  // The audio track: each clip plays while the playhead is over it, at its volume and fades.
  const audioEls = useRef(new Map<string, HTMLAudioElement>());
  useEffect(() => {
    for (const clip of board.audio ?? []) {
      const el = audioEls.current.get(clip.id);
      if (!el) continue;
      const media = board.media.find((m) => m.id === clip.mediaId);
      const len = audioLength(clip, media, total);
      const local = time - clip.start;
      const inside = !final && local >= 0 && local < len;
      if (!inside || !playing) {
        if (!el.paused) el.pause();
        continue;
      }
      const want = clip.trimIn + local;
      if (Math.abs(el.currentTime - want) > 0.3) el.currentTime = want;
      el.volume = gainAt(clip, local, len);
      if (el.paused) void el.play().catch(() => undefined);
    }
  }, [time, playing, final, board.audio, board.media, total]);

  useEffect(() => {
    if (seg) onSegment(seg);
    // Only when the playhead moves into another scene.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seg?.scene.id]);

  // The clock: follows the video while one plays, counts on its own over stills and empty scenes.
  useEffect(() => {
    if (!playing || final) return;
    let last = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      const t = timeRef.current;
      const current = segs.find((s) => t >= s.start && t < s.start + s.length);
      if (!current) {
        setPlaying(false);
        setTime(total >= 0 && t >= total ? 0 : t);
        return;
      }
      let next = t + dt;
      const el = video.current;
      if (current.kind === 'video' && el && !el.paused && el.readyState >= 2) next = current.start + (el.currentTime - current.from);
      if (current.kind === 'video' && el?.ended) next = current.start + current.length;
      if (next >= current.start + current.length) next = current.start + current.length + 0.0001;
      if (next >= total) {
        setTime(total);
        setPlaying(false);
        return;
      }
      setTime(next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, segs, total, setTime, setPlaying, final]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (e.code !== 'Space' || /INPUT|TEXTAREA|SELECT|BUTTON/.test(target.tagName) || target.isContentEditable) return;
      e.preventDefault();
      if (!playing && timeRef.current >= total) setTime(0);
      setPlaying(!playing);
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [playing, total, setPlaying, setTime]);

  return (
    <div className="sb-monitor" style={{ aspectRatio: String(ratio(board.aspect)), width: `min(100%, ${(52 * ratio(board.aspect)).toFixed(2)}vh)` }}>
      {(board.audio ?? []).map((clip) => (
        <audio
          key={clip.id}
          preload="auto"
          src={mediaUrl(board, clip.mediaId)}
          ref={(el) => {
            if (el) audioEls.current.set(clip.id, el);
            else audioEls.current.delete(clip.id);
          }}
        />
      ))}
      {final ? (
        <video key={final} src={final} controls playsInline className="sb-frame" />
      ) : !seg ? (
        <div className="sb-card-frame muted">No scenes yet</div>
      ) : (
        <>
          <video ref={video} muted={false} playsInline className="sb-frame" style={{ display: seg.kind === 'video' ? 'block' : 'none' }} />
          {seg.kind === 'image' && <img className="sb-frame sb-still" src={seg.src!} alt="" />}
          {seg.kind === 'card' && (
            <div className="sb-card-frame">
              <strong>Scene {seg.index + 1}</strong>
              <span>{seg.scene.prompt || 'No footage or reference yet. Add a raw shot, a reference image or a prompt.'}</span>
            </div>
          )}
          <span className="sb-badge">
            {seg.index + 1}. {seg.scene.title || `Scene ${seg.index + 1}`}
            {seg.generated ? ' · generated' : seg.kind === 'video' ? ' · raw' : seg.kind === 'image' ? ' · reference' : ''}
          </span>
        </>
      )}
    </div>
  );
}

/** How close (in pixels) an edge has to come to another before it snaps to it. */
const SNAP_PX = 8;
const BASE_PX = 28;

function Timeline(props: {
  board: Storyboard;
  segs: Segment[];
  total: number;
  time: number;
  playing: boolean;
  aspect: number;
  selected: string | null;
  hasSelection: boolean;
  canUndo: boolean;
  canRedo: boolean;
  modelLabel: (scene: Scene) => string | null;
  onUndo: () => void;
  onRedo: () => void;
  onSplit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onSeek: (t: number) => void;
  onSelect: (id: string) => void;
  onMove: (id: string, to: number) => void;
  onAdd: () => void;
  onNewScene: (mediaId: string | null, files?: File[]) => void;
  onTrimScene: (id: string, patch: Partial<Scene>) => void;
  onTrimAudio: (id: string, patch: Partial<AudioClip>) => void;
  onDropMedia: (sceneId: string, mediaId: string) => void;
  onDropFiles: (sceneId: string, files: File[]) => void;
  selectedAudio: string | null;
  onSelectAudio: (id: string) => void;
  onMoveAudio: (id: string, start: number) => void;
  onDropAudio: (mediaId: string, start: number) => void;
  onDropAudioFiles: (files: File[], start: number) => void;
}) {
  const { board, segs, total, time, playing, aspect, selected, onSeek, onSelect, onMove, onAdd, onDropMedia, onDropFiles } = props;
  const { selectedAudio, onSelectAudio, onMoveAudio, onDropAudio, onDropAudioFiles, onTrimScene, onTrimAudio, onNewScene, modelLabel } = props;
  const [audioOver, setAudioOver] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [snapOn, setSnapOn] = useState(true);
  const [guide, setGuide] = useState<number | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [endOver, setEndOver] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const trimming = useRef(false);
  /** Where the timeline keeps the moment under the pointer while zooming. */
  const anchor = useRef<{ t: number; x: number } | null>(null);
  const span = Math.max(total + 4, 10);
  const pxPerSec = BASE_PX * zoom;
  const width = Math.max(span * pxPerSec, 200);
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120].find((s) => s * pxPerSec >= 56) ?? 300;
  const minor = step / (step >= 10 ? 5 : step >= 2 ? 4 : 5);

  // Ctrl/⌘ + wheel zooms around the pointer; a plain wheel scrolls as usual.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      setZoom((z) => {
        const next = Math.min(8, Math.max(0.1, z * Math.exp(-e.deltaY * 0.0025)));
        anchor.current = { t: (el.scrollLeft + x) / (BASE_PX * z), x };
        return next;
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && anchor.current) el.scrollLeft = anchor.current.t * pxPerSec - anchor.current.x;
    anchor.current = null;
  }, [pxPerSec]);
  const zoomBy = (factor: number) => {
    const el = scroller.current;
    if (el) anchor.current = { t: time, x: time * pxPerSec - el.scrollLeft };
    setZoom((z) => Math.min(8, Math.max(0.1, z * factor)));
  };
  const fit = () => {
    const el = scroller.current;
    if (!el) return;
    setZoom(Math.min(8, Math.max(0.1, (el.clientWidth - 40) / (Math.max(total, 1) * BASE_PX))));
    el.scrollLeft = 0;
  };
  // While playing, keep the playhead in view.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !playing) return;
    const x = time * pxPerSec;
    if (x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 60) el.scrollLeft = Math.max(0, x - 60);
  }, [time, playing, pxPerSec]);
  // + and - zoom when the timeline is not typing somewhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '+' || e.key === '=') zoomBy(1.25);
      else if (e.key === '-' || e.key === '_') zoomBy(0.8);
      else return;
      e.preventDefault();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });

  /** Snaps a time (and, with offsets, a clip's other edges) to scene cuts, audio edges and the playhead. Alt turns it off. */
  const snapper = (exclude?: string, sceneEdges = true) => {
    const points = [0, time];
    if (sceneEdges) for (const s of segs) points.push(s.start, s.start + s.length);
    for (const a of board.audio ?? []) {
      if (a.id === exclude) continue;
      const len = audioLength(a, board.media.find((m) => m.id === a.mediaId), Math.max(total, a.start + 1));
      points.push(a.start, a.start + len);
    }
    return (t: number, free: boolean, offsets: number[] = [0]) => {
      if (!snapOn || free) {
        setGuide(null);
        return t;
      }
      let best = t;
      let gap = SNAP_PX / pxPerSec;
      let line: number | null = null;
      for (const o of offsets)
        for (const p of points) {
          const d = Math.abs(t + o - p);
          if (d < gap) {
            gap = d;
            best = p - o;
            line = p;
          }
        }
      setGuide(line);
      return best;
    };
  };

  const seekAt = (clientX: number) => {
    const rect = track.current!.getBoundingClientRect();
    onSeek(Math.max(0, Math.min(total, (clientX - rect.left) / pxPerSec)));
  };
  const scrub = (e: React.PointerEvent) => {
    seekAt(e.clientX);
    const move = (ev: PointerEvent) => seekAt(ev.clientX);
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  };
  /** Drags a scene's edge: the left edge sets where the raw shot starts, the right edge where it ends (or the length). */
  const trimScene = (seg: Segment, side: 'l' | 'r') => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    trimming.current = true;
    onSelect(seg.scene.id);
    const s = seg.scene;
    const shot = s.shotId ? board.media.find((m) => m.id === s.shotId) : null;
    const x0 = e.clientX;
    const in0 = s.trimIn;
    const out0 = s.trimOut ?? shot?.duration ?? 0;
    const dur0 = s.duration;
    const snap = snapper(undefined, false);
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - x0) / pxPerSec;
      if (shot?.duration) {
        if (side === 'l') onTrimScene(s.id, { trimIn: round(Math.max(0, Math.min(out0 - 0.1, in0 + dx))) });
        else {
          const end = snap(seg.start + (out0 - in0) + dx, ev.altKey);
          onTrimScene(s.id, { trimOut: round(Math.max(in0 + 0.1, Math.min(shot.duration, in0 + (end - seg.start)))) });
        }
      } else if (side === 'r') {
        const end = snap(seg.start + dur0 + dx, ev.altKey);
        onTrimScene(s.id, { duration: round(Math.max(0.5, Math.min(120, end - seg.start))) });
      }
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      setGuide(null);
      setTimeout(() => (trimming.current = false), 0);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  };
  const drop = (e: DragEvent, scene: Scene, index: number) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    const moving = e.dataTransfer.getData('application/x-scene');
    const media = e.dataTransfer.getData('application/x-media');
    if (moving && moving !== scene.id) onMove(moving, index);
    else if (media) onDropMedia(scene.id, media);
    else if (e.dataTransfer.files.length) onDropFiles(scene.id, [...e.dataTransfer.files]);
  };
  const dropNew = (e: DragEvent) => {
    e.preventDefault();
    setEndOver(false);
    const media = e.dataTransfer.getData('application/x-media');
    if (media) onNewScene(media);
    else if (e.dataTransfer.files.length) onNewScene(null, [...e.dataTransfer.files]);
  };

  return (
    <section className="sb-timeline" aria-label="Timeline">
      <div className="sb-tl-bar">
        <strong className="small">Timeline</strong>
        <div className="sb-tl-tools" role="toolbar" aria-label="Timeline tools">
          <button className="icon" title="Undo (⌘Z)" aria-label="Undo" disabled={!props.canUndo} onClick={props.onUndo}>
            <Undo2 size={14} />
          </button>
          <button className="icon" title="Redo (⇧⌘Z)" aria-label="Redo" disabled={!props.canRedo} onClick={props.onRedo}>
            <Redo2 size={14} />
          </button>
          <span className="sb-tl-sep" />
          <button className="icon" title="Split at the playhead (S): the selected audio clip, or the scene under the playhead" aria-label="Split at the playhead" onClick={props.onSplit}>
            <Scissors size={14} />
          </button>
          <button className="icon" title="Duplicate (⌘D)" aria-label="Duplicate" disabled={!props.hasSelection} onClick={props.onDuplicate}>
            <Copy size={14} />
          </button>
          <button className="icon" title="Delete (⌫)" aria-label="Delete the selected clip" disabled={!props.hasSelection} onClick={props.onDelete}>
            <Trash2 size={14} />
          </button>
          <span className="sb-tl-sep" />
          <button className={`icon ${snapOn ? 'on' : ''}`} title={snapOn ? 'Snapping on: edges stick to cuts, audio and the playhead (hold Alt to drag freely)' : 'Snapping off'} aria-pressed={snapOn} aria-label="Snapping" onClick={() => setSnapOn(!snapOn)}>
            <Magnet size={14} />
          </button>
        </div>
        <span className="muted small sb-tl-hint">Drag edges to trim · drag scenes to reorder · ⌘-scroll to zoom</span>
        <span className="grow" />
        <label className="inline small sb-zoom">
          <button className="icon tiny" aria-label="Zoom out" onClick={() => zoomBy(0.8)}>
            −
          </button>
          <input type="range" min={0.1} max={8} step={0.05} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} aria-label="Timeline zoom" />
          <button className="icon tiny" aria-label="Zoom in" onClick={() => zoomBy(1.25)}>
            +
          </button>
        </label>
        <button className="small" title="Fit the whole video" onClick={fit}>
          <Maximize2 size={12} /> Fit
        </button>
        <button className="small" onClick={onAdd}>
          <Plus size={12} /> Scene
        </button>
      </div>
      <div className="sb-tl-scroll" ref={scroller}>
        <div className="sb-tl-inner" style={{ width: width + 40 }}>
          <div
            className="sb-ruler"
            ref={track}
            style={{ width, backgroundSize: `${minor * pxPerSec}px 5px` }}
            onPointerDown={scrub}
            title="Click or drag to move the playhead"
          >
            {Array.from({ length: Math.floor(span / step) + 1 }, (_, i) => (
              <span key={i} style={{ left: i * step * pxPerSec }}>
                {clock(i * step).replace(/\.0$/, '')}
              </span>
            ))}
          </div>
          <div
            className="sb-track"
            style={{ width }}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('application/x-media') || e.dataTransfer.types.includes('Files')) e.preventDefault();
            }}
            onDrop={dropNew}
          >
            {segs.map((s) => {
              const shot = s.scene.shotId ? board.media.find((m) => m.id === s.scene.shotId) : null;
              const ref = s.scene.refIds[0] ? board.media.find((m) => m.id === s.scene.refIds[0]) : null;
              const w = Math.max(s.length * pxPerSec - 3, 18);
              const label = modelLabel(s.scene);
              const wave = s.kind === 'video' && (s.generated || !shot || (shot.size ?? 0) <= MAX_WAVEFORM_BYTES);
              return (
                <button
                  key={s.scene.id}
                  className={`sb-clip st-${s.scene.status} ${selected === s.scene.id ? 'sel' : ''} ${over === s.scene.id ? 'over' : ''}`}
                  style={{ left: s.start * pxPerSec, width: w }}
                  draggable
                  onDragStart={(e) => {
                    if (trimming.current) return e.preventDefault();
                    e.dataTransfer.setData('application/x-scene', s.scene.id);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setOver(s.scene.id);
                  }}
                  onDragLeave={() => setOver((o) => (o === s.scene.id ? null : o))}
                  onDrop={(e) => drop(e, s.scene, s.index)}
                  onClick={() => {
                    if (trimming.current) return;
                    onSelect(s.scene.id);
                    if (time < s.start || time >= s.start + s.length) onSeek(s.start);
                  }}
                  aria-label={`Scene ${s.index + 1}: ${s.scene.title || 'untitled'}, ${s.length.toFixed(1)} seconds, ${s.scene.status}`}
                >
                  <span className="sb-clip-pics" aria-hidden>
                    {s.kind === 'video' && s.src ? (
                      <Filmstrip url={s.src} from={s.from} to={s.from + s.length} width={w} height={60} aspect={shot?.width && shot.height ? shot.width / shot.height : aspect} />
                    ) : s.kind === 'image' && ref ? (
                      <span className="sb-clip-still" style={{ backgroundImage: `url(${mediaUrl(board, ref.id)})` }} />
                    ) : null}
                  </span>
                  <span className="sb-clip-label">
                    <b>{s.index + 1}</b> {s.scene.title || (s.scene.prompt ? s.scene.prompt.slice(0, 40) : 'Untitled')}
                    {label && <span className="sb-clip-model">{label}</span>}
                  </span>
                  <span className="sb-clip-meta">
                    {s.length.toFixed(1)}s{s.generated ? ' · generated' : s.scene.plan ? ' · planned' : ''}
                    {s.scene.status !== 'draft' && s.scene.status !== 'done' ? ` · ${s.scene.status}` : ''}
                  </span>
                  <span className="sb-clip-sound">{wave && s.src && <Waveform url={s.src} from={s.from} to={s.from + s.length} width={w} height={14} gain={s.scene.sound ?? 1} />}</span>
                  {s.scene.transition !== 'cut' && <span className="sb-trans" title={s.scene.transition} />}
                  {shot?.duration ? <span className="sb-edge l" title="Drag to change where the shot starts" onPointerDown={trimScene(s, 'l')} /> : null}
                  <span className="sb-edge r" title={shot?.duration ? 'Drag to change where the shot ends' : 'Drag to change the length'} onPointerDown={trimScene(s, 'r')} />
                </button>
              );
            })}
            <button
              className={`sb-clip-new ${endOver ? 'over' : ''}`}
              style={{ left: total * pxPerSec + (segs.length ? 6 : 0) }}
              onClick={onAdd}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setEndOver(true);
              }}
              onDragLeave={() => setEndOver(false)}
              onDrop={(e) => {
                e.stopPropagation();
                dropNew(e);
              }}
              title="Add a scene, or drop footage or an image here to make one"
            >
              <Plus size={13} /> New scene
            </button>
          </div>
          <AudioLane
            board={board}
            total={total}
            width={width}
            pxPerSec={pxPerSec}
            selected={selectedAudio}
            over={audioOver}
            setOver={setAudioOver}
            onSelect={onSelectAudio}
            onMoveClip={onMoveAudio}
            onTrimClip={onTrimAudio}
            snapper={snapper}
            onDragEnd={() => setGuide(null)}
            onDropMedia={onDropAudio}
            onDropFiles={onDropAudioFiles}
          />
          {guide !== null && <div className="sb-guide" style={{ left: guide * pxPerSec }} aria-hidden />}
          <div className="sb-playhead" style={{ left: Math.min(time, span) * pxPerSec }} aria-hidden />
        </div>
      </div>
    </section>
  );
}

/** The audio track: music, voice-over and effects with their waveforms, stacked in rows where they overlap. */
function AudioLane(props: {
  board: Storyboard;
  total: number;
  width: number;
  pxPerSec: number;
  selected: string | null;
  over: boolean;
  setOver: (v: boolean) => void;
  onSelect: (id: string) => void;
  onMoveClip: (id: string, start: number) => void;
  onTrimClip: (id: string, patch: Partial<AudioClip>) => void;
  snapper: (exclude?: string) => (t: number, free: boolean, offsets?: number[]) => number;
  onDragEnd: () => void;
  onDropMedia: (mediaId: string, start: number) => void;
  onDropFiles: (files: File[], start: number) => void;
}) {
  const { board, total, width, pxPerSec, selected, over, setOver, onSelect, onMoveClip, onTrimClip, snapper, onDragEnd, onDropMedia, onDropFiles } = props;
  const ROW = 38;
  const lane = useRef<HTMLDivElement>(null);
  const clips = (board.audio ?? []).map((clip) => {
    const media = board.media.find((m) => m.id === clip.mediaId);
    return { clip, media, len: audioLength(clip, media, Math.max(total, clip.start + 1)) };
  });
  // Greedy rows so overlapping clips sit on their own line.
  const rows: number[] = [];
  const placed = [...clips]
    .sort((a, b) => a.clip.start - b.clip.start)
    .map((c) => {
      let row = rows.findIndex((end) => end <= c.clip.start + 0.001);
      if (row < 0) row = rows.length;
      rows[row] = c.clip.start + c.len;
      return { ...c, row };
    });
  const at = (clientX: number) => round(Math.max(0, (clientX - lane.current!.getBoundingClientRect().left) / pxPerSec));
  /** Moves a clip (body) or trims it (edges); a click without movement selects it. */
  const drag = (clip: AudioClip, len: number, media: StoryboardMedia | undefined, part: 'body' | 'l' | 'r') => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const snap = snapper(clip.id);
    let moved = false;
    const max = media?.duration ? media.duration - clip.trimIn : 7200;
    const move = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - x0) > 3) moved = true;
      if (!moved) return;
      const dx = (ev.clientX - x0) / pxPerSec;
      if (part === 'body') onMoveClip(clip.id, round(Math.max(0, snap(clip.start + dx, ev.altKey, [0, len]))));
      else if (part === 'r') {
        const end = snap(clip.start + len + dx, ev.altKey);
        onTrimClip(clip.id, { length: round(Math.max(0.1, Math.min(max, end - clip.start))) });
      } else {
        const start = snap(clip.start + dx, ev.altKey);
        const delta = Math.max(-clip.trimIn, -clip.start, Math.min(len - 0.1, start - clip.start));
        onTrimClip(clip.id, { start: round(clip.start + delta), trimIn: round(clip.trimIn + delta), length: round(len - delta) });
      }
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      onDragEnd();
      onSelect(clip.id);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  };
  return (
    <div
      ref={lane}
      className={`sb-audio ${over ? 'over' : ''}`}
      style={{ width, height: Math.max(1, rows.length) * ROW + 6 }}
      aria-label="Audio track"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('application/x-media') || e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const start = at(e.clientX);
        const mediaId = e.dataTransfer.getData('application/x-media');
        const media = mediaId ? board.media.find((m) => m.id === mediaId) : null;
        if (media?.kind === 'audio') onDropMedia(media.id, start);
        else if (e.dataTransfer.files.length) onDropFiles([...e.dataTransfer.files].filter((f) => f.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(f.name)), start);
      }}
    >
      {!placed.length && <span className="muted small sb-audio-empty">Drop music, a voice-over or sound effects here, or use "Add to timeline" in the media bin.</span>}
      {placed.map(({ clip, media, len, row }) => {
        const w = Math.max(len * pxPerSec - 2, 14);
        return (
          <button
            key={clip.id}
            className={`sb-aclip ${selected === clip.id ? 'sel' : ''}`}
            style={{ left: clip.start * pxPerSec, width: w, top: 3 + row * ROW, height: ROW - 4 }}
            onPointerDown={drag(clip, len, media, 'body')}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') onMoveClip(clip.id, round(Math.max(0, clip.start - (e.shiftKey ? 1 : 0.1))));
              else if (e.key === 'ArrowRight') onMoveClip(clip.id, round(clip.start + (e.shiftKey ? 1 : 0.1)));
              else return;
              e.preventDefault();
            }}
            aria-label={`Audio ${media?.name ?? ''}, starts at ${clip.start.toFixed(1)} seconds, ${len.toFixed(1)} seconds long. Arrow keys move it.`}
            title={media?.name}
          >
            {media && (media.size ?? 0) <= MAX_WAVEFORM_BYTES && (
              <Waveform className="sb-awave" url={mediaUrl(board, media.id)} from={clip.trimIn} to={clip.trimIn + len} width={w} height={ROW - 6} gain={Math.min(1.5, clip.volume)} fadeIn={clip.fadeIn} fadeOut={clip.fadeOut} />
            )}
            {clip.fadeIn > 0 && <span className="sb-afade in" style={{ width: Math.min(clip.fadeIn, len / 2) * pxPerSec }} />}
            <span className="sb-aname">
              <Music size={10} /> <span className="clip">{media?.name ?? 'missing file'}</span>
              <span className="sb-avol">{Math.round(clip.volume * 100)}%</span>
            </span>
            {clip.fadeOut > 0 && <span className="sb-afade out" style={{ width: Math.min(clip.fadeOut, len / 2) * pxPerSec }} />}
            <span className="sb-edge l" title="Drag to trim the start" onPointerDown={drag(clip, len, media, 'l')} />
            <span className="sb-edge r" title="Drag to trim the end" onPointerDown={drag(clip, len, media, 'r')} />
          </button>
        );
      })}
    </div>
  );
}

function AudioInspector(props: {
  board: Storyboard;
  clip: AudioClip;
  total: number;
  onChange: (patch: Partial<AudioClip>) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const { board, clip, total, onChange, onRemove, onClose } = props;
  const media = board.media.find((m) => m.id === clip.mediaId);
  const len = audioLength(clip, media, total);
  const num = (v: string, fallback: number) => (Number.isFinite(Number(v)) ? round(Math.max(0, Number(v))) : fallback);
  return (
    <div className="sb-insp">
      <div className="sb-insp-head">
        <span className="sb-num sb-num-audio">
          <Music size={13} />
        </span>
        <strong className="grow clip">{media?.name ?? 'Missing file'}</strong>
        <button className="icon" aria-label="Remove from timeline" onClick={onRemove}>
          <Trash2 size={14} />
        </button>
        <button className="icon" aria-label="Close" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      {media && <audio className="sb-apreview" controls preload="metadata" src={`${mediaUrl(board, media.id)}#t=${clip.trimIn}`} />}
      <div className="sb-row">
        <label className="sb-field">
          <span className="sb-label">Starts at (s)</span>
          <input type="number" min={0} step={0.1} value={clip.start} onChange={(e) => onChange({ start: num(e.target.value, clip.start) })} />
        </label>
        <label className="sb-field">
          <span className="sb-label">From (s into file)</span>
          <input type="number" min={0} step={0.1} value={clip.trimIn} onChange={(e) => onChange({ trimIn: num(e.target.value, clip.trimIn) })} />
        </label>
      </div>
      <div className="sb-row">
        <label className="sb-field">
          <span className="sb-label">Length (s)</span>
          <input
            type="number"
            min={0.1}
            step={0.1}
            value={clip.length ?? ''}
            placeholder={`${len.toFixed(1)} (to the end)`}
            onChange={(e) => onChange({ length: e.target.value === '' ? null : Math.max(0.1, num(e.target.value, 1)) })}
          />
        </label>
        <label className="sb-field">
          <span className="sb-label">Volume {Math.round(clip.volume * 100)}%</span>
          <input type="range" min={0} max={2} step={0.05} value={clip.volume} onChange={(e) => onChange({ volume: Number(e.target.value) })} />
        </label>
      </div>
      <div className="sb-row">
        <label className="sb-field">
          <span className="sb-label">Fade in (s)</span>
          <input type="number" min={0} max={30} step={0.1} value={clip.fadeIn} onChange={(e) => onChange({ fadeIn: Math.min(30, num(e.target.value, 0)) })} />
        </label>
        <label className="sb-field">
          <span className="sb-label">Fade out (s)</span>
          <input type="number" min={0} max={30} step={0.1} value={clip.fadeOut} onChange={(e) => onChange({ fadeOut: Math.min(30, num(e.target.value, 0)) })} />
        </label>
      </div>
      <p className="muted small">
        Plays {clip.start.toFixed(1)}–{(clip.start + len).toFixed(1)} s of the {total.toFixed(1)} s video. Drag it on the audio track to move it. Above 100% is louder in the export; the preview tops out at
        100%.
      </p>
    </div>
  );
}

function Inspector(props: {
  board: Storyboard;
  scene: Scene;
  index: number;
  agentId: string;
  rendering: boolean;
  onChange: (patch: Partial<Scene>) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
  onFiles: (files: File[], as: 'shot' | 'ref') => void;
  onRender: () => void;
  models: ReturnType<typeof useVideoModels>;
  agentName: string;
  planning: boolean;
  onPlan: () => void;
  onPlanChange: (plan: ScenePlan | null) => void;
}) {
  const { board, scene, index, agentId, rendering, onChange, onMove, onRemove, onFiles, onRender, models } = props;
  const shot = scene.shotId ? board.media.find((m) => m.id === scene.shotId) : null;
  const refs = scene.refIds.map((id) => board.media.find((m) => m.id === id)).filter((m): m is StoryboardMedia => !!m);
  const preview = useRef<HTMLVideoElement>(null);
  const shotInput = useRef<HTMLInputElement>(null);
  const refInput = useRef<HTMLInputElement>(null);
  const out = scene.trimOut ?? shot?.duration ?? 0;
  const length = sceneLength(scene, board.media);

  const setIn = (v: number) => onChange({ trimIn: round(Math.max(0, Math.min(v, out - 0.1))) });
  const setOut = (v: number) => onChange({ trimOut: round(Math.max(scene.trimIn + 0.1, Math.min(v, shot?.duration ?? v))) });

  return (
    <div className="sb-insp">
      <div className="sb-insp-head">
        <span className="sb-num">{index + 1}</span>
        <input value={scene.title} maxLength={120} placeholder={`Scene ${index + 1} title`} aria-label="Scene title" onChange={(e) => onChange({ title: e.target.value })} />
        <button className="icon" aria-label="Move earlier" disabled={index === 0} onClick={() => onMove(index - 1)}>
          <ArrowLeft size={14} />
        </button>
        <button className="icon" aria-label="Move later" disabled={index === board.scenes.length - 1} onClick={() => onMove(index + 1)}>
          <ArrowRight size={14} />
        </button>
        <button className="icon" aria-label="Delete scene" onClick={onRemove}>
          <Trash2 size={14} />
        </button>
      </div>

      <div className="sb-field">
        <span className="sb-label">Raw shot</span>
        {shot ? (
          <div className="sb-shot">
            <video ref={preview} src={`${mediaUrl(board, shot.id)}#t=${scene.trimIn}`} controls playsInline preload="metadata" />
            <div className="sb-trim">
              <TrimBar duration={shot.duration ?? 0} from={scene.trimIn} to={out} onIn={setIn} onOut={setOut} />
              <div className="sb-trim-row">
                <label>
                  In
                  <input type="number" min={0} step={0.1} value={scene.trimIn} onChange={(e) => setIn(Number(e.target.value))} />
                </label>
                <button className="small" onClick={() => preview.current && setIn(preview.current.currentTime)}>
                  Set in here
                </button>
                <label>
                  Out
                  <input type="number" min={0} step={0.1} value={round(out)} onChange={(e) => setOut(Number(e.target.value))} />
                </label>
                <button className="small" onClick={() => preview.current && setOut(preview.current.currentTime)}>
                  Set out here
                </button>
              </div>
              <span className="muted small">
                {shot.name} · uses {length.toFixed(1)}s of {shot.duration?.toFixed(1) ?? '?'}s{shot.width ? ` · ${shot.width}×${shot.height}` : ''}
              </span>
            </div>
            <button className="small ghost" onClick={() => onChange({ shotId: null, trimIn: 0, trimOut: null })}>
              Remove shot
            </button>
          </div>
        ) : (
          <button
            className="sb-drop"
            onClick={() => shotInput.current?.click()}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const media = e.dataTransfer.getData('application/x-media');
              const m = media ? board.media.find((x) => x.id === media && x.kind === 'video') : null;
              if (m) onChange({ shotId: m.id, trimIn: 0, trimOut: null });
              else if (e.dataTransfer.files.length) onFiles([...e.dataTransfer.files], 'shot');
            }}
          >
            <Upload size={16} />
            <span>Add the raw footage for this scene</span>
            <small className="muted">Drop a video here, click to choose one, or drag one from the media bin</small>
          </button>
        )}
        <input ref={shotInput} type="file" accept="video/*,.mov,.mkv" hidden onChange={(e) => e.target.files?.length && onFiles([...e.target.files], 'shot')} />
      </div>

      <label className="sb-field">
        <span className="sb-label">Prompt</span>
        <textarea
          rows={5}
          value={scene.prompt}
          onChange={(e) => onChange({ prompt: e.target.value })}
          placeholder="How the shot should come out: what changes, what stays, camera, light, mood. E.g. 'Same move, golden hour, rain on the window, keep her face and the product label exact.'"
        />
      </label>

      <SceneModel
        list={models.list}
        busy={models.busy}
        onRefresh={() => void models.refresh()}
        boardModel={board.model ?? null}
        model={scene.model ?? null}
        options={scene.modelOptions ?? {}}
        hasShot={!!shot}
        refs={refs.length}
        length={length}
        onChange={(model, modelOptions) => onChange({ model, modelOptions })}
      />

      <PlanCard
        board={board}
        scene={scene}
        list={models.list}
        agentName={props.agentName}
        busy={rendering}
        planning={props.planning}
        canPlan={!!(scene.prompt.trim() || shot || refs.length)}
        onPlan={props.onPlan}
        onChange={props.onPlanChange}
      />

      <div className="sb-field">
        <span className="sb-label">Reference images</span>
        <div
          className="sb-refs"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const media = e.dataTransfer.getData('application/x-media');
            const m = media ? board.media.find((x) => x.id === media && x.kind === 'image') : null;
            if (m && !scene.refIds.includes(m.id)) onChange({ refIds: [...scene.refIds, m.id].slice(0, 12) });
            else if (e.dataTransfer.files.length) onFiles([...e.dataTransfer.files], 'ref');
          }}
        >
          {refs.map((m) => (
            <span key={m.id} className="sb-ref">
              <img src={mediaUrl(board, m.id)} alt={m.name} title={m.name} />
              <button className="icon" aria-label={`Remove ${m.name}`} onClick={() => onChange({ refIds: scene.refIds.filter((r) => r !== m.id) })}>
                <X size={11} />
              </button>
            </span>
          ))}
          {refs.length < 12 && (
            <button className="sb-ref add" onClick={() => refInput.current?.click()} aria-label="Add reference images">
              <ImagePlus size={16} />
            </button>
          )}
        </div>
        <input ref={refInput} type="file" accept="image/*" multiple hidden onChange={(e) => e.target.files?.length && onFiles([...e.target.files], 'ref')} />
      </div>

      <div className="sb-row">
        {!shot && (
          <label className="sb-field">
            <span className="sb-label">Length (s)</span>
            <input type="number" min={0.5} max={120} step={0.5} value={scene.duration} onChange={(e) => onChange({ duration: Number(e.target.value) || 5 })} />
          </label>
        )}
        <label className="sb-field">
          <span className="sb-label">Scene sound {Math.round((scene.sound ?? 1) * 100)}%</span>
          <input
            type="range"
            min={0}
            max={2}
            step={0.05}
            value={scene.sound ?? 1}
            aria-label="Scene sound level"
            title="The scene's own sound: its generated clip's, or else the raw shot's. 0% mutes it."
            onChange={(e) => onChange({ sound: Number(e.target.value) })}
          />
        </label>
        <label className="sb-field">
          <span className="sb-label">Into next scene</span>
          <select value={scene.transition} onChange={(e) => onChange({ transition: e.target.value as Scene['transition'] })}>
            <option value="cut">Cut</option>
            <option value="fade">Fade</option>
            <option value="dissolve">Dissolve</option>
          </select>
        </label>
      </div>

      <div className="sb-field sb-result">
        <span className="sb-label">
          Render <span className={`pill pill-${scene.status === 'rendering' ? 'running' : scene.status}`}>{scene.status}</span>
        </span>
        {scene.note && <p className="small muted">{scene.note}</p>}
        {scene.output && <video src={agentFileUrl(agentId, scene.output)} controls playsInline preload="metadata" />}
        {scene.output && (
          <a className="button small" href={agentFileUrl(agentId, scene.output, false)} download={sceneFileName(board, scene)}>
            <Download size={12} /> Download this scene
          </a>
        )}
        <button className="small" disabled={rendering || (!scene.prompt.trim() && !shot)} onClick={onRender} title={`Renders with ${modelName(models.list, scene.model ?? board.model ?? DEFAULT_VIDEO_MODEL)}. Uses Higgsfield credits.`}>
          <Wand2 size={12} /> {scene.output ? 'Render this scene again' : 'Render this scene'}
        </button>
      </div>
    </div>
  );
}

/** The agent's plan for a scene: the Higgsfield prompt it engineered, the settings, and what it saw. Editable. */
function PlanCard(props: {
  board: Storyboard;
  scene: Scene;
  list: VideoModelList | null;
  agentName: string;
  busy: boolean;
  planning: boolean;
  canPlan: boolean;
  onPlan: () => void;
  onChange: (plan: ScenePlan | null) => void;
}) {
  const { board, scene, list, agentName, busy, planning, canPlan, onPlan, onChange } = props;
  const plan = scene.plan;
  const stale = !!plan && plan.basis !== planBasis(scene, board);
  const options = plan ? Object.entries(plan.options ?? {}) : [];
  return (
    <div className={`sb-field sb-plan ${plan ? '' : 'empty'}`}>
      <span className="sb-label">
        <ScanEye size={13} /> Higgsfield prompt
        {plan && <span className={`pill ${stale ? 'pill-queued' : 'pill-done'}`}>{stale ? 'scene changed since' : plan.by === 'owner' ? 'edited by you' : `by ${agentName}`}</span>}
      </span>
      {!plan ? (
        <>
          <p className="small muted">
            {planning
              ? `${agentName} is studying the scenes…`
              : `${agentName} looks at frames of the footage, the reference images and your prompt, then writes the prompt and settings to send to Higgsfield. You review them here before rendering. No credits.`}
          </p>
          <button className="small" disabled={busy || !canPlan} onClick={onPlan} title={canPlan ? undefined : 'Add a raw shot, a reference image or a prompt first'}>
            <ScanEye size={12} /> Study this scene and write the prompt
          </button>
        </>
      ) : (
        <>
          <textarea rows={7} value={plan.prompt} aria-label="Prompt sent to Higgsfield" onChange={(e) => onChange({ ...plan, prompt: e.target.value, by: 'owner' })} />
          <div className="sb-plan-tags">
            <span className="sb-plan-tag">{modelName(list, plan.model)}</span>
            {options.map(([k, v]) => (
              <span key={k} className="sb-plan-tag">
                {k.replace(/_/g, ' ')}: {v === true ? 'on' : v === false ? 'off' : String(v)}
              </span>
            ))}
          </div>
          {plan.notes && (
            <details className="sb-plan-notes">
              <summary>What {agentName} saw and why</summary>
              <p className="small">{plan.notes}</p>
            </details>
          )}
          {stale && <p className="small sb-model-note">You changed the scene after this was written. Plan it again, or render and {agentName} will rework it.</p>}
          <div className="sb-plan-actions">
            <button className="small" disabled={busy} onClick={onPlan}>
              <ScanEye size={12} /> Plan again
            </button>
            <button className="small ghost" onClick={() => onChange(null)}>
              Clear
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function TrimBar({ duration, from, to, onIn, onOut }: { duration: number; from: number; to: number; onIn: (v: number) => void; onOut: (v: number) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  if (!duration) return null;
  const drag = (which: 'in' | 'out') => (e: React.PointerEvent) => {
    e.preventDefault();
    const at = (x: number) => {
      const r = bar.current!.getBoundingClientRect();
      return Math.max(0, Math.min(duration, ((x - r.left) / r.width) * duration));
    };
    const move = (ev: PointerEvent) => (which === 'in' ? onIn(at(ev.clientX)) : onOut(at(ev.clientX)));
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  };
  return (
    <div className="sb-trimbar" ref={bar}>
      <span className="sb-trim-keep" style={{ left: `${(from / duration) * 100}%`, width: `${((to - from) / duration) * 100}%` }} />
      <span
        className="sb-handle"
        role="slider"
        tabIndex={0}
        aria-label="Trim start"
        aria-valuemin={0}
        aria-valuemax={duration}
        aria-valuenow={from}
        style={{ left: `${(from / duration) * 100}%` }}
        onPointerDown={drag('in')}
        onKeyDown={(e) => (e.key === 'ArrowLeft' ? onIn(from - 0.1) : e.key === 'ArrowRight' ? onIn(from + 0.1) : undefined)}
      />
      <span
        className="sb-handle"
        role="slider"
        tabIndex={0}
        aria-label="Trim end"
        aria-valuemin={0}
        aria-valuemax={duration}
        aria-valuenow={to}
        style={{ left: `${(to / duration) * 100}%` }}
        onPointerDown={drag('out')}
        onKeyDown={(e) => (e.key === 'ArrowLeft' ? onOut(to - 0.1) : e.key === 'ArrowRight' ? onOut(to + 0.1) : undefined)}
      />
    </div>
  );
}

function Library(props: {
  board: Storyboard;
  uploads: Array<{ name: string; progress: number }>;
  selectedScene: Scene | null;
  onFiles: (files: File[]) => void;
  onUse: (m: StoryboardMedia) => void;
  onDelete: (m: StoryboardMedia) => void;
}) {
  const { board, uploads, selectedScene, onFiles, onUse, onDelete } = props;
  const input = useRef<HTMLInputElement>(null);
  const used = (m: StoryboardMedia) => (board.audio ?? []).some((a) => a.mediaId === m.id) || board.scenes.some((s) => s.shotId === m.id || s.refIds.includes(m.id));
  return (
    <section
      className="sb-library"
      aria-label="Media bin"
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        onFiles([...e.dataTransfer.files]);
      }}
    >
      <div className="sb-tl-bar">
        <strong className="small">Media bin</strong>
        <span className="muted small">
          {board.media.length} file{board.media.length === 1 ? '' : 's'}, {fmtBytes(board.media.reduce((s, m) => s + m.size, 0))}. Drag onto a scene, or use it on the selected one.
        </span>
        <span className="grow" />
        <button className="small" onClick={() => input.current?.click()}>
          <Upload size={12} /> Add files
        </button>
        <input ref={input} type="file" multiple accept="video/*,image/*,audio/*,.mov,.mkv" hidden onChange={(e) => e.target.files?.length && onFiles([...e.target.files])} />
      </div>
      <div className="sb-bin">
        {uploads.map((u) => (
          <span key={u.name} className="sb-media uploading">
            <span className="sb-media-thumb">
              <span className="sb-progress" style={{ width: `${Math.round(u.progress * 100)}%` }} />
            </span>
            <span className="clip small">{u.name}</span>
            <span className="muted small">Uploading {Math.round(u.progress * 100)}%</span>
          </span>
        ))}
        {board.media.map((m) => (
          <span
            key={m.id}
            className={`sb-media ${used(m) ? 'used' : ''}`}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData('application/x-media', m.id);
              e.dataTransfer.effectAllowed = 'copy';
            }}
          >
            <span className="sb-media-thumb">
              {m.kind === 'video' && <video src={`${mediaUrl(board, m.id)}#t=0.1`} muted preload="metadata" />}
              {m.kind === 'image' && <img src={mediaUrl(board, m.id)} alt="" />}
              {m.kind === 'audio' && <Music size={18} />}
              {m.duration ? <span className="sb-dur">{clock(m.duration)}</span> : null}
            </span>
            <span className="clip small" title={m.name}>
              {m.name}
            </span>
            <span className="sb-media-actions">
              {m.kind === 'audio' ? (
                <button className="small link" onClick={() => onUse(m)} title="Adds it to the audio track at the playhead">
                  Add to timeline
                </button>
              ) : (
                <button className="small link" disabled={!selectedScene} onClick={() => onUse(m)}>
                  {m.kind === 'video' ? 'Use as raw shot' : 'Add as reference'}
                </button>
              )}
              {m.source === 'agent' && <span className="muted small">from agent</span>}
              <button className="icon" aria-label={`Delete ${m.name}`} onClick={() => onDelete(m)}>
                <Trash2 size={11} />
              </button>
            </span>
          </span>
        ))}
        {!board.media.length && !uploads.length && (
          <button className="sb-drop wide" onClick={() => input.current?.click()}>
            <Upload size={16} />
            <span>Drop raw footage, reference images, music and voice-overs here</span>
            <small className="muted">Videos up to 1 GB each. Files stay on this machine until a render copies them to the agent's computer.</small>
          </button>
        )}
      </div>
      <p className="muted small sb-foot">Last change {fmtTime(board.updatedAt)}.</p>
    </section>
  );
}

