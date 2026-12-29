import { useEffect, useRef, useState } from 'react';
import { Check, ChevronsUpDown, Copy, Layers, Plus, Settings2, Trash2, X } from 'lucide-react';
import { api } from './api.ts';
import { go } from './App.tsx';
import { refreshWorkspaces, setWorkspace, useLive } from './live.ts';
import type { Agent, CloneOptions, Workspace, WorkspaceSummary } from '../shared/types.ts';

const COLORS = ['#9a8cff', '#3fe3c8', '#ffc46b', '#ff6b8b', '#63b3ed', '#f687b3', '#9ae66e'];

const OPTION_LABELS: { key: keyof CloneOptions; label: string; hint: string }[] = [
  { key: 'memories', label: 'Private memories', hint: 'What each agent has learned' },
  { key: 'sharedMemories', label: 'Shared memories', hint: 'What every agent in the workspace knows' },
  { key: 'skills', label: 'Skills', hint: "Each agent's own skills" },
  { key: 'schedules', label: 'Schedules', hint: 'Copied paused, so no job runs twice' },
  { key: 'teams', label: 'Teams', hint: 'Teams whose members are all copied' },
  { key: 'files', label: 'Files', hint: "Everything in each agent's workspace folder; can be large" },
];

const DEFAULT_OPTIONS: CloneOptions = { memories: true, sharedMemories: true, skills: true, schedules: true, teams: true, files: false };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function WorkspaceChip({ workspace, size = 'sm' }: { workspace: Pick<Workspace, 'name' | 'color'>; size?: 'sm' | 'md' }) {
  return (
    <span className={`ws-chip ws-chip-${size}`} style={{ background: workspace.color }} aria-hidden="true">
      {workspace.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** The workspace at the top of the sidebar, and the menu that switches between them. */
export function WorkspaceSwitcher({ onNew }: { onNew: () => void }) {
  const workspaces = useLive((s) => s.workspaces);
  const workspaceId = useLive((s) => s.workspaceId);
  const allAgents = useLive((s) => s.allAgents);
  const statuses = useLive((s) => s.statuses);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = workspaces.find((w) => w.id === workspaceId);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const away = () => setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    window.addEventListener('hashchange', away);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
      window.removeEventListener('hashchange', away);
    };
  }, [open]);

  const working = (id: string) => allAgents.filter((a) => a.workspaceId === id && statuses[a.id]?.busy).length;

  return (
    <div className="ws-switch" ref={ref}>
      <button className="ws-current" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {current && <WorkspaceChip workspace={current} />}
        <span className="grow ws-current-name">
          {current?.name ?? 'Workspace'}
          <small>{current ? plural(allAgents.filter((a) => a.workspaceId === current.id).length, 'agent') : 'Loading…'}</small>
        </span>
        <ChevronsUpDown size={14} className="faint" />
      </button>
      {open && (
        <div className="ws-menu" role="menu" aria-label="Workspaces">
          {workspaces.map((w) => {
            const busy = working(w.id);
            return (
              <button
                key={w.id}
                role="menuitemradio"
                aria-checked={w.id === workspaceId}
                className={w.id === workspaceId ? 'on' : ''}
                onClick={() => {
                  setOpen(false);
                  if (w.id !== workspaceId) {
                    setWorkspace(w.id);
                    go('/');
                  }
                }}
              >
                <WorkspaceChip workspace={w} />
                <span className="grow">
                  {w.name}
                  <small>
                    {plural(allAgents.filter((a) => a.workspaceId === w.id).length, 'agent')}
                    {busy ? `, ${busy} working` : ''}
                  </small>
                </span>
                {w.id === workspaceId && <Check size={14} />}
              </button>
            );
          })}
          <div className="ws-menu-sep" />
          <button
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onNew();
            }}
          >
            <Plus size={14} /> New workspace
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setOpen(false);
              go('/workspaces');
            }}
          >
            <Settings2 size={14} /> Manage workspaces
          </button>
        </div>
      )}
    </div>
  );
}

/** Pick a source workspace, the agents to copy from it, and what to bring along. */
function ClonePicker({
  exclude,
  value,
  onChange,
}: {
  exclude?: string;
  value: { from: string; agentIds: string[]; options: CloneOptions };
  onChange: (next: { from: string; agentIds: string[]; options: CloneOptions }) => void;
}) {
  const workspaces = useLive((s) => s.workspaces).filter((w) => w.id !== exclude);
  const allAgents = useLive((s) => s.allAgents);
  const sources = allAgents.filter((a) => a.workspaceId === value.from);
  const pickFrom = (from: string) => onChange({ ...value, from, agentIds: allAgents.filter((a) => a.workspaceId === from).map((a) => a.id) });

  if (!workspaces.length) return <p className="muted small">There is no other workspace to copy from yet.</p>;
  return (
    <div className="clone-picker">
      <label>
        Copy from
        <select value={value.from} onChange={(e) => pickFrom(e.target.value)}>
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="member-pick">
        <legend>
          Agents{' '}
          <span className="faint">
            {value.agentIds.length} of {sources.length}
          </span>
          {sources.length > 1 && (
            <button type="button" className="link small" onClick={() => onChange({ ...value, agentIds: value.agentIds.length === sources.length ? [] : sources.map((a) => a.id) })}>
              {value.agentIds.length === sources.length ? 'Select none' : 'Select all'}
            </button>
          )}
        </legend>
        {!sources.length && <p className="muted small">This workspace has no agents.</p>}
        {sources.map((a: Agent) => {
          const on = value.agentIds.includes(a.id);
          return (
            <label key={a.id} className={`member-option ${on ? 'on' : ''}`}>
              <input
                type="checkbox"
                checked={on}
                onChange={(e) => onChange({ ...value, agentIds: e.target.checked ? [...value.agentIds, a.id] : value.agentIds.filter((id) => id !== a.id) })}
              />
              <span className="avatar xs" style={{ background: a.color }}>
                {a.name.slice(0, 1)}
              </span>
              <span className="grow">
                {a.name}
                <small className="faint block">{a.role || `@${a.slug}`}</small>
              </span>
            </label>
          );
        })}
      </fieldset>
      <fieldset className="clone-options">
        <legend>Bring along</legend>
        {OPTION_LABELS.map((o) => (
          <label key={o.key} className={`clone-option ${value.options[o.key] ? 'on' : ''}`}>
            <input type="checkbox" checked={value.options[o.key]} onChange={(e) => onChange({ ...value, options: { ...value.options, [o.key]: e.target.checked } })} />
            <span>
              {o.label}
              <small className="faint block">{o.hint}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="faint small">
        Copies are new agents with their own computers. Chats, channels such as WhatsApp or Telegram, and app connections stay with the originals; connect them again in
        the copy.
      </p>
    </div>
  );
}

/** Create a workspace, empty or with copies of agents from another one. */
export function NewWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const workspaces = useLive((s) => s.workspaces);
  const workspaceId = useLive((s) => s.workspaceId);
  const allAgents = useLive((s) => s.allAgents);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState(COLORS[workspaces.length % COLORS.length]);
  const [mode, setMode] = useState<'empty' | 'clone'>('empty');
  const [clone, setClone] = useState({ from: workspaceId, agentIds: allAgents.filter((a) => a.workspaceId === workspaceId).map((a) => a.id), options: DEFAULT_OPTIONS });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const create = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await api<{ workspace: Workspace }>('/workspaces', 'POST', {
        name,
        description,
        color,
        ...(mode === 'clone' ? { clone } : {}),
      });
      await refreshWorkspaces();
      setWorkspace(result.workspace.id);
      go('/');
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div className="backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="new-ws-title">
        <div className="dialog-head">
          <h2 id="new-ws-title">New workspace</h2>
          <button className="icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <p className="muted">A separate crew with its own agents, teams and shared memory. Agents never see agents in other workspaces.</p>
        <div className="ws-form-top">
          <label className="grow">
            Name
            <input value={name} maxLength={60} autoFocus placeholder="e.g. Side business" onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="swatches" role="radiogroup" aria-label="Color">
            {COLORS.map((c) => (
              <button key={c} type="button" role="radio" aria-checked={c === color} aria-label={c} className={`swatch ${c === color ? 'on' : ''}`} style={{ background: c }} onClick={() => setColor(c)} />
            ))}
          </div>
        </div>
        <label>
          <span>
            What it is for <span className="faint">(optional)</span>
          </span>
          <input value={description} maxLength={1000} placeholder="One line, shown in the workspace list" onChange={(e) => setDescription(e.target.value)} />
        </label>
        <div className="ws-modes" role="radiogroup" aria-label="Start with">
          <button type="button" role="radio" aria-checked={mode === 'empty'} className={`template ${mode === 'empty' ? 'selected' : ''}`} onClick={() => setMode('empty')}>
            <Layers size={18} />
            <span>
              <strong>Start empty</strong>
              <small>Build a new crew from scratch.</small>
            </span>
          </button>
          <button type="button" role="radio" aria-checked={mode === 'clone'} className={`template ${mode === 'clone' ? 'selected' : ''}`} onClick={() => setMode('clone')}>
            <Copy size={18} />
            <span>
              <strong>Copy agents</strong>
              <small>Start from agents you already have in another workspace.</small>
            </span>
          </button>
        </div>
        {mode === 'clone' && <ClonePicker value={clone} onChange={setClone} />}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!name.trim() || busy || (mode === 'clone' && !clone.agentIds.length)} onClick={() => void create()}>
            {busy ? 'Creating…' : mode === 'clone' ? `Create with ${plural(clone.agentIds.length, 'agent')}` : 'Create workspace'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Copy agents from another workspace into an existing one. */
function CloneIntoDialog({ target, onClose }: { target: Workspace; onClose: () => void }) {
  const workspaces = useLive((s) => s.workspaces);
  const allAgents = useLive((s) => s.allAgents);
  const first = workspaces.find((w) => w.id !== target.id)?.id ?? '';
  const [clone, setClone] = useState({ from: first, agentIds: allAgents.filter((a) => a.workspaceId === first).map((a) => a.id), options: DEFAULT_OPTIONS });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const copy = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api(`/workspaces/${target.id}/clone`, 'POST', clone);
      await refreshWorkspaces();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div className="backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="clone-ws-title">
        <div className="dialog-head">
          <h2 id="clone-ws-title">Copy agents into {target.name}</h2>
          <button className="icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <ClonePicker exclude={target.id} value={clone} onChange={setClone} />
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !clone.agentIds.length} onClick={() => void copy()}>
            {busy ? 'Copying…' : `Copy ${plural(clone.agentIds.length, 'agent')}`}
          </button>
        </div>
      </div>
    </div>
  );
}

function WorkspaceRow({ workspace, current, onCopyInto, only }: { workspace: WorkspaceSummary; current: boolean; onCopyInto: () => void; only: boolean }) {
  const allAgents = useLive((s) => s.allAgents);
  const statuses = useLive((s) => s.statuses);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ name: workspace.name, description: workspace.description });
  const [deleting, setDeleting] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [purge, setPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const agents = allAgents.filter((a) => a.workspaceId === workspace.id);
  const working = agents.filter((a) => statuses[a.id]?.busy).length;

  const save = async (patch: Partial<Workspace>) => {
    setError(undefined);
    try {
      await api(`/workspaces/${workspace.id}`, 'PATCH', patch);
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api(`/workspaces/${workspace.id}${purge ? '?purge=1' : ''}`, 'DELETE');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <li className={`ws-row ${current ? 'current' : ''}`}>
      <div className="ws-row-main">
        <WorkspaceChip workspace={workspace} size="md" />
        <div className="grow ws-row-text">
          {editing ? (
            <div className="ws-edit">
              <input aria-label="Workspace name" value={draft.name} maxLength={60} autoFocus onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              <input aria-label="What it is for" value={draft.description} maxLength={1000} placeholder="What it is for" onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
              <div className="swatches small" role="radiogroup" aria-label="Color">
                {COLORS.map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={c === workspace.color} aria-label={c} className={`swatch ${c === workspace.color ? 'on' : ''}`} style={{ background: c }} onClick={() => void save({ color: c })} />
                ))}
              </div>
              <div className="row">
                <button className="primary small" disabled={!draft.name.trim()} onClick={() => void save(draft)}>
                  Save
                </button>
                <button className="small" onClick={() => setEditing(false)}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              <strong>
                {workspace.name}
                {current && <span className="pill ws-here">Showing</span>}
              </strong>
              {workspace.description && <span className="muted small">{workspace.description}</span>}
              <span className="ws-crew">
                {agents.slice(0, 8).map((a) => (
                  <span key={a.id} className="avatar xs" style={{ background: a.color }} title={a.name}>
                    {a.name.slice(0, 1)}
                  </span>
                ))}
                {agents.length > 8 && <span className="faint small">+{agents.length - 8}</span>}
              </span>
            </>
          )}
        </div>
        <dl className="ws-counts">
          <div>
            <dt>Agents</dt>
            <dd>{workspace.agents}</dd>
          </div>
          <div>
            <dt>Teams</dt>
            <dd>{workspace.teams}</dd>
          </div>
          <div>
            <dt>Memories</dt>
            <dd>{workspace.memories}</dd>
          </div>
          <div>
            <dt>Working</dt>
            <dd className={working ? 'ok' : ''}>{working}</dd>
          </div>
        </dl>
        <div className="ws-actions">
          {!current && (
            <button
              className="small primary"
              onClick={() => {
                setWorkspace(workspace.id);
                go('/');
              }}
            >
              Open
            </button>
          )}
          {!only && (
            <button className="small" onClick={onCopyInto}>
              <Copy size={13} /> Copy agents in
            </button>
          )}
          <button className="icon" title="Rename" aria-label={`Rename ${workspace.name}`} onClick={() => setEditing(!editing)}>
            <Settings2 size={14} />
          </button>
          {!only && (
            <button className="icon ghost" title="Delete" aria-label={`Delete ${workspace.name}`} onClick={() => setDeleting(!deleting)}>
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>
      {deleting && (
        <div className="ws-delete">
          <p>
            Deleting <strong>{workspace.name}</strong> removes {plural(agents.length, 'agent')} with their computers, chats, schedules and channels, plus the workspace teams
            and shared memories. Other workspaces are not touched.
          </p>
          <label className="inline">
            <input type="checkbox" checked={purge} onChange={(e) => setPurge(e.target.checked)} /> Also erase the agents&apos; files
          </label>
          <label>
            <span>
              Type <strong>{workspace.name}</strong> to confirm
            </span>
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="Workspace name to confirm" />
          </label>
          <div className="row">
            <button className="danger small" disabled={confirm !== workspace.name || busy} onClick={() => void remove()}>
              {busy ? 'Deleting…' : 'Delete workspace'}
            </button>
            <button className="small" onClick={() => setDeleting(false)}>
              Keep it
            </button>
          </div>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
    </li>
  );
}

export function WorkspacesPage({ onNew }: { onNew: () => void }) {
  const workspaces = useLive((s) => s.workspaces);
  const workspaceId = useLive((s) => s.workspaceId);
  const [copyInto, setCopyInto] = useState<Workspace>();
  useEffect(() => void refreshWorkspaces().catch(() => undefined), []);

  return (
    <div className="page">
      <header className="page-head">
        <h1>Workspaces</h1>
        <button className="primary" onClick={onNew}>
          <Plus size={14} /> New workspace
        </button>
      </header>
      <p className="muted small">
        Each workspace is its own crew: agents, teams and shared memory. Agents only see and message agents in their own workspace. Settings, shared skills and the agent
        image are the same everywhere.
      </p>
      <ul className="ws-list">
        {workspaces.map((w) => (
          <WorkspaceRow key={w.id} workspace={w} current={w.id === workspaceId} only={workspaces.length === 1} onCopyInto={() => setCopyInto(w)} />
        ))}
      </ul>
      {copyInto && <CloneIntoDialog target={copyInto} onClose={() => setCopyInto(undefined)} />}
    </div>
  );
}
