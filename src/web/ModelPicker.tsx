import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from './api.ts';
import {
  DEFAULT_VIDEO_MODEL,
  durationText,
  editableParams,
  GROUP_LABELS,
  modelGroup,
  takesFootage,
  takesImages,
  type VideoModel,
  type VideoModelGroup,
  type VideoModelList,
} from '../shared/video-models.ts';

type Options = Record<string, string | number | boolean>;
const GROUP_ORDER: VideoModelGroup[] = ['generate', 'edit', 'sound', 'enhance', 'ads'];

/** Higgsfield's video models for an agent: the saved list at once, Higgsfield's fresh one when it arrives. */
export function useVideoModels(agentId: string) {
  const [list, setList] = useState<(VideoModelList & { refreshing?: boolean }) | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const load = (tries: number) =>
      api<VideoModelList & { refreshing: boolean }>(`/agents/${agentId}/video-models`)
        .then((r) => {
          if (!live) return;
          setList(r);
          if (r.refreshing && tries > 0) timer = window.setTimeout(() => void load(tries - 1), 15_000);
        })
        .catch(() => undefined);
    void load(4);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [agentId]);
  const refresh = async () => {
    setBusy(true);
    try {
      setList(await api<VideoModelList>(`/agents/${agentId}/video-models?refresh=1`));
    } finally {
      setBusy(false);
    }
  };
  return { list, refresh, busy };
}

/** Distinct labels: Higgsfield has a few models with the same name. */
function labels(models: VideoModel[]) {
  const count = new Map<string, number>();
  for (const m of models) count.set(m.name, (count.get(m.name) ?? 0) + 1);
  return new Map(models.map((m) => [m.id, `${m.name}${(count.get(m.name) ?? 0) > 1 ? ` (${m.id.replace(/_/g, ' ')})` : ''}${m.provider && !m.name.toLowerCase().includes(m.provider.toLowerCase()) ? ` · ${m.provider}` : ''}`]));
}

export function modelName(list: VideoModelList | null, id: string) {
  return list?.models.find((m) => m.id === id)?.name ?? id.replace(/_/g, ' ');
}

/** A <select> of every model, grouped by what it does. `inherit` adds a first option that follows the default. */
export function ModelSelect(props: { list: VideoModelList | null; value: string | null; inherit?: string; onChange: (id: string | null) => void; label: string; className?: string }) {
  const { list, value, inherit, onChange, label, className } = props;
  const models = list?.models ?? [];
  const names = useMemo(() => labels(models), [models]);
  const groups = useMemo(() => {
    const by = new Map<VideoModelGroup, VideoModel[]>();
    for (const m of models) by.set(modelGroup(m), [...(by.get(modelGroup(m)) ?? []), m]);
    return GROUP_ORDER.filter((g) => by.has(g)).map((g) => ({ group: g, models: by.get(g)! }));
  }, [models]);
  const known = !value || models.some((m) => m.id === value);
  return (
    <select className={className} aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
      {inherit !== undefined && <option value="">Storyboard default ({modelName(list, inherit)})</option>}
      {inherit === undefined && !value && <option value="">{modelName(list, DEFAULT_VIDEO_MODEL)} (default)</option>}
      {!known && <option value={value!}>{value}</option>}
      {groups.map(({ group, models: ms }) => (
        <optgroup key={group} label={GROUP_LABELS[group]}>
          {ms.map((m) => (
            <option key={m.id} value={m.id}>
              {names.get(m.id)}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 2 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

/** The scene's model: which one, what it does with this scene's footage and references, and its settings. */
export function SceneModel(props: {
  list: VideoModelList | null;
  busy: boolean;
  onRefresh: () => void;
  boardModel: string | null;
  model: string | null;
  options: Options;
  hasShot: boolean;
  refs: number;
  length: number;
  onChange: (model: string | null, options: Options) => void;
}) {
  const { list, busy, onRefresh, boardModel, model, options, hasShot, refs, length, onChange } = props;
  const inherit = boardModel ?? DEFAULT_VIDEO_MODEL;
  const id = model ?? inherit;
  const m = list?.models.find((x) => x.id === id) ?? null;
  const params = m ? editableParams(m) : [];
  const lengths = m ? durationText(m) : null;

  const notes: string[] = [];
  if (m) {
    if (hasShot) notes.push(takesFootage(m) ? 'Works from your footage (keeps its motion and timing).' : 'Does not take video: starts from a frame of your shot.');
    if (refs && !takesImages(m)) notes.push('Ignores reference images.');
    const range = m.durationRange ?? (m.durations?.length ? { min: Math.min(...m.durations), max: Math.max(...m.durations) } : null);
    if (range && length < range.min - 0.05) notes.push(`Makes at least ${range.min} s; the clip is trimmed to this scene's ${length.toFixed(1)} s.`);
    if (range && length > range.max + 0.05) notes.push(`Makes at most ${range.max} s; a ${length.toFixed(1)} s scene is made in parts.`);
  }

  const setOption = (name: string, raw: string) => {
    const next = { ...options };
    if (raw === '') delete next[name];
    else next[name] = raw === 'true' ? true : raw === 'false' ? false : /^-?\d+(\.\d+)?$/.test(raw) && typeof m?.params.find((p) => p.name === name)?.options?.[0] === 'number' ? Number(raw) : raw;
    onChange(model, next);
  };

  return (
    <div className="sb-field sb-model">
      <span className="sb-label">
        Model
        <span className="grow" />
        <button className="icon tiny" title={list?.source === 'higgsfield' ? `Higgsfield list, updated ${ago(list.fetchedAt)}. Refresh.` : 'Built-in list. Get the latest from Higgsfield.'} aria-label="Refresh the model list" disabled={busy} onClick={onRefresh}>
          <RefreshCw size={11} className={busy ? 'spin' : ''} />
        </button>
      </span>
      <ModelSelect
        list={list}
        value={model}
        inherit={inherit}
        label="Model for this scene"
        onChange={(next) => {
          const target = list?.models.find((x) => x.id === (next ?? inherit));
          const keep = target ? Object.fromEntries(Object.entries(options).filter(([k]) => editableParams(target).some((p) => p.name === k))) : {};
          onChange(next, keep);
        }}
      />
      {m && (
        <p className="small muted sb-model-about">
          {m.description}
          {lengths ? ` · ${lengths}` : ''}
        </p>
      )}
      {notes.map((n) => (
        <p key={n} className="small sb-model-note">
          {n}
        </p>
      ))}
      {params.length > 0 && (
        <div className="sb-model-params">
          {params.map((p) => {
            const current = options[p.name];
            const isBool = p.type === 'bool' || p.type === 'boolean';
            const fallback = p.default === undefined ? '' : ` (${p.default === true ? 'on' : p.default === false ? 'off' : p.default})`;
            return (
              <label key={p.name} className="sb-field" title={p.description}>
                <span className="sb-label">{p.name.replace(/_/g, ' ')}</span>
                <select value={current === undefined ? '' : String(current)} onChange={(e) => setOption(p.name, e.target.value)}>
                  <option value="">Default{fallback}</option>
                  {isBool ? (
                    <>
                      <option value="true">On</option>
                      <option value="false">Off</option>
                    </>
                  ) : (
                    p.options!.map((o) => (
                      <option key={String(o)} value={String(o)}>
                        {String(o)}
                      </option>
                    ))
                  )}
                </select>
              </label>
            );
          })}
        </div>
      )}
      {list?.error && <p className="small error">Could not refresh the list: {list.error}</p>}
    </div>
  );
}
