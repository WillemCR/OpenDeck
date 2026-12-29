import { useRef, useState } from 'react';
import { FileArchive, FolderOpen, Terminal, Upload, X } from 'lucide-react';
import { api, fmtBytes } from './api.ts';
import { useLive } from './live.ts';

interface Preview {
  name: string;
  description: string;
  files: string[];
  size: number;
  scripts: string[];
  notes: string[];
  sharedExists: boolean;
}

interface Picked {
  path: string;
  file: File;
}

type Result = { skill: string; target: string; ok: boolean; error?: string };

/** Reads a dropped folder, keeping each file's path inside it. */
async function readEntry(entry: FileSystemEntry, prefix = ''): Promise<Picked[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    return [{ path: `${prefix}${entry.name}`, file }];
  }
  if (!entry.isDirectory) return [];
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const children: FileSystemEntry[] = [];
  // readEntries returns the folder in batches until it returns none.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    children.push(...batch);
  }
  return (await Promise.all(children.map((c) => readEntry(c, `${prefix}${entry.name}/`)))).flat();
}

/**
 * Adds skills from files: a .skill or .zip file, a SKILL.md, or a whole folder with references
 * and scripts. Shows what was found, then installs to every agent or to the agents chosen.
 */
export function SkillImportDialog({ agentId, onClose, onDone }: { agentId?: string; onClose: () => void; onDone: (summary: string) => void }) {
  const agents = useLive((s) => s.agents);
  const [preview, setPreview] = useState<{ id: string; skills: Preview[] }>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [shared, setShared] = useState(!agentId);
  const [agentIds, setAgentIds] = useState<string[]>(agentId ? [agentId] : []);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [results, setResults] = useState<Result[]>();
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const upload = async (picked: Picked[]) => {
    if (!picked.length) return;
    setBusy('Reading the skill…');
    setError(undefined);
    setResults(undefined);
    try {
      const form = new FormData();
      for (const p of picked) {
        form.append('files', p.file, p.file.name);
        form.append('paths', p.path);
      }
      const read = await api<{ id: string; skills: Preview[] }>('/skills/import', 'POST', form);
      setPreview(read);
      setChosen(read.skills.map((s) => s.name));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  const fromInput = (list: FileList | null) =>
    void upload(Array.from(list ?? []).map((file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, file })));

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const entries = Array.from(e.dataTransfer.items)
      .map((item) => item.webkitGetAsEntry?.())
      .filter((x): x is FileSystemEntry => !!x);
    if (entries.length) void upload((await Promise.all(entries.map((entry) => readEntry(entry)))).flat());
    else fromInput(e.dataTransfer.files);
  };

  const install = async () => {
    if (!preview) return;
    setBusy('Adding…');
    setError(undefined);
    try {
      const { results: done } = await api<{ results: Result[] }>(`/skills/import/${preview.id}/install`, 'POST', { names: chosen, shared, agentIds });
      const failed = done.filter((r) => !r.ok);
      if (!failed.length) {
        const where = [shared && 'every agent', agentIds.length && `${agentIds.length} agent${agentIds.length === 1 ? '' : 's'}`].filter(Boolean).join(' and ');
        onDone(`Added ${chosen.join(', ')} for ${where}. Agents use ${chosen.length === 1 ? 'it' : 'them'} from their next message.`);
        onClose();
      } else setResults(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const toggle = (list: string[], value: string) => (list.includes(value) ? list.filter((x) => x !== value) : [...list, value]);
  const replacing = preview?.skills.filter((s) => chosen.includes(s.name) && s.sharedExists && shared) ?? [];

  return (
    <div className="backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog skill-import" role="dialog" aria-modal="true" aria-labelledby="skill-import-title">
        <div className="dialog-head">
          <h2 id="skill-import-title">Add skills</h2>
          <button className="icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {!preview && (
          <>
            <p className="muted">
              A skill is a folder with a SKILL.md and, often, reference files and scripts. Add one as a <code>.skill</code> or <code>.zip</code> file, a whole folder, or a single SKILL.md.
            </p>
            <div
              className={`dropzone ${dragging ? 'over' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => void onDrop(e)}
            >
              <Upload size={22} />
              <p>{busy ?? 'Drop a skill file or folder here'}</p>
              <div className="toolbar">
                <button type="button" className="small" disabled={!!busy} onClick={() => fileInput.current?.click()}>
                  <FileArchive size={13} /> Choose files
                </button>
                <button type="button" className="small" disabled={!!busy} onClick={() => folderInput.current?.click()}>
                  <FolderOpen size={13} /> Choose a folder
                </button>
              </div>
              <input ref={fileInput} type="file" hidden multiple accept=".skill,.zip,.md,.markdown" onChange={(e) => fromInput(e.target.files)} />
              <input
                ref={folderInput}
                type="file"
                hidden
                multiple
                {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
                onChange={(e) => fromInput(e.target.files)}
              />
            </div>
          </>
        )}

        {preview && (
          <>
            <p className="muted">
              Found {preview.skills.length} skill{preview.skills.length === 1 ? '' : 's'}. Choose which to add and where.
            </p>
            <ul className="skill-found">
              {preview.skills.map((s) => (
                <li key={s.name} className={chosen.includes(s.name) ? 'on' : ''}>
                  <label className="check">
                    <input type="checkbox" checked={chosen.includes(s.name)} onChange={() => setChosen(toggle(chosen, s.name))} />
                    <span className="grow">
                      <strong>{s.name}</strong>
                      <span className="muted small">{s.description || 'No description'}</span>
                      <span className="faint small">
                        {s.files.length} file{s.files.length === 1 ? '' : 's'}, {fmtBytes(s.size)}
                        {s.files.length > 1 && `: ${s.files.slice(0, 6).join(', ')}${s.files.length > 6 ? ', …' : ''}`}
                      </span>
                      {s.scripts.length > 0 && (
                        <span className="skill-scripts small">
                          <Terminal size={12} /> Includes scripts the agent can run on its computer: {s.scripts.join(', ')}
                        </span>
                      )}
                      {s.notes.map((n) => (
                        <span key={n} className="faint small">
                          {n}
                        </span>
                      ))}
                    </span>
                  </label>
                </li>
              ))}
            </ul>

            <fieldset className="skill-targets">
              <legend>Add to</legend>
              <label className="check">
                <input type="checkbox" checked={shared} onChange={() => setShared(!shared)} />
                <span>
                  Every agent <span className="faint">(shared skills, in every workspace)</span>
                </span>
              </label>
              {!shared && (
                <div className="agent-picks">
                  {agents.map((a) => (
                    <label key={a.id} className="check">
                      <input type="checkbox" checked={agentIds.includes(a.id)} onChange={() => setAgentIds(toggle(agentIds, a.id))} />
                      <span className="avatar xs" style={{ background: a.color }}>
                        {a.name.slice(0, 1)}
                      </span>
                      <span>{a.name}</span>
                    </label>
                  ))}
                  {!agents.length && <span className="muted small">No agents in this workspace yet.</span>}
                </div>
              )}
            </fieldset>
            {replacing.length > 0 && <p className="warn small">Replaces the shared skill{replacing.length === 1 ? '' : 's'} {replacing.map((s) => s.name).join(', ')}.</p>}
            {!shared && agentIds.length > 0 && <p className="faint small">An agent's skill with the same name is replaced. Agents that are off get started to receive it.</p>}
          </>
        )}

        {results && (
          <ul className="list small">
            {results
              .filter((r) => !r.ok)
              .map((r) => (
                <li key={`${r.skill}-${r.target}`} className="error">
                  {r.skill} for {r.target === 'shared' ? 'every agent' : agentName(r.target)}: {r.error}
                </li>
              ))}
          </ul>
        )}
        {error && <p className="error">{error}</p>}

        <div className="dialog-actions">
          {preview && (
            <button className="small" disabled={!!busy} onClick={() => setPreview(undefined)}>
              Choose other files
            </button>
          )}
          <span className="grow" />
          <button className="small" onClick={onClose}>
            Cancel
          </button>
          {preview && (
            <button className="primary small" disabled={!!busy || !chosen.length || (!shared && !agentIds.length)} onClick={() => void install()}>
              {busy ?? `Add ${chosen.length === 1 ? 'skill' : `${chosen.length} skills`}`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
