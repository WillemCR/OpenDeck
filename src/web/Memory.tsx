import { useCallback, useEffect, useState } from 'react';
import { Brain, Pin, PinOff, Share2, Trash2, UserRound } from 'lucide-react';
import { api, fmtTime } from './api.ts';
import { useBusEvents, useLive } from './live.ts';
import { MEMORY_KINDS, type Agent, type Memory, type MemoryKind } from '../shared/types.ts';

const kindLabel = (k: MemoryKind) => MEMORY_KINDS.find((m) => m.kind === k)?.label ?? k;

function MemoryItem({ memory, agents, scoped }: { memory: Memory; agents: Agent[]; scoped?: Agent }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(memory.content);
  const [error, setError] = useState<string>();
  const owner = memory.agentId ? agents.find((a) => a.id === memory.agentId) : null;
  const patch = (body: Partial<Memory>) => api(`/memories/${memory.id}`, 'PATCH', body).catch((e) => setError(e instanceof Error ? e.message : String(e)));
  const author = memory.createdBy === 'owner' ? 'you' : `@${memory.createdBy}`;

  return (
    <li className={`memory ${memory.pinned ? 'pinned' : ''}`}>
      <div className="memory-main">
        {editing ? (
          <textarea
            autoFocus
            rows={2}
            value={text}
            aria-label="Memory text"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                (e.target as HTMLTextAreaElement).blur();
              }
              if (e.key === 'Escape') {
                setText(memory.content);
                setEditing(false);
              }
            }}
            onBlur={() => {
              setEditing(false);
              if (text.trim() && text.trim() !== memory.content) void patch({ content: text.trim() });
            }}
          />
        ) : (
          <button className="memory-text" onClick={() => setEditing(true)} title="Click to edit">
            {memory.content}
          </button>
        )}
        <span className="memory-meta">
          <span className={`pill kind-${memory.kind}`}>{kindLabel(memory.kind)}</span>
          {owner ? (
            !scoped && (
              <span className="row-inline">
                <span className="avatar xs" style={{ background: owner.color }}>
                  {owner.name.slice(0, 1)}
                </span>
                {owner.name} only
              </span>
            )
          ) : (
            <span className="shared-tag">Shared with every agent</span>
          )}
          <span className="faint">
            Learned from {author} {fmtTime(memory.createdAt)}
            {memory.uses ? `, recalled ${memory.uses}×` : ''}
          </span>
        </span>
        {error && <span className="error small">{error}</span>}
      </div>
      <div className="memory-actions">
        <button className="icon" title={memory.pinned ? 'Unpin' : 'Pin: always in the prompt'} aria-label={memory.pinned ? 'Unpin' : 'Pin'} onClick={() => void patch({ pinned: !memory.pinned })}>
          {memory.pinned ? <PinOff size={14} /> : <Pin size={14} />}
        </button>
        {memory.agentId ? (
          <button className="icon" title="Share with every agent" aria-label="Share with every agent" onClick={() => void patch({ agentId: null })}>
            <Share2 size={14} />
          </button>
        ) : (
          scoped && (
            <button className="icon" title={`Keep for ${scoped.name} only`} aria-label={`Keep for ${scoped.name} only`} onClick={() => void patch({ agentId: scoped.id })}>
              <UserRound size={14} />
            </button>
          )
        )}
        <button className="icon ghost" title="Forget" aria-label="Forget" onClick={() => void api(`/memories/${memory.id}`, 'DELETE')}>
          <Trash2 size={14} />
        </button>
      </div>
    </li>
  );
}

/** What agents have learned. With an agent: its own memories plus the shared ones it also sees. */
export function MemoryPanel({ agent }: { agent?: Agent }) {
  const agents = useLive((s) => s.agents);
  const [list, setList] = useState<Memory[]>();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<MemoryKind | ''>('');
  const [owner, setOwner] = useState<string>('');
  const [target, setTarget] = useState<string>('');
  const [draft, setDraft] = useState({ content: '', kind: 'preference' as MemoryKind, shared: !agent, pinned: false });
  const [error, setError] = useState<string>();

  const load = useCallback(() => {
    const params = new URLSearchParams();
    if (agent) params.set('agentId', agent.id);
    if (q.trim()) params.set('q', q.trim());
    void api<Memory[]>(`/memories?${params}`)
      .then(setList)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [agent, q]);
  useEffect(() => {
    const t = setTimeout(load, q ? 180 : 0);
    return () => clearTimeout(t);
  }, [load, q]);
  useBusEvents(
    (e) => {
      if (e.type === 'memory_deleted') setList((l) => l?.filter((m) => m.id !== e.memoryId));
      if (e.type === 'memory') {
        const visible = !agent || e.memory.agentId === null || e.memory.agentId === agent.id;
        setList((l) => {
          if (!l) return l;
          const rest = l.filter((m) => m.id !== e.memory.id);
          return visible ? (l.some((m) => m.id === e.memory.id) ? l.map((m) => (m.id === e.memory.id ? e.memory : m)) : [e.memory, ...rest]) : rest;
        });
      }
    },
    [agent?.id],
  );

  const add = async () => {
    setError(undefined);
    try {
      await api('/memories', 'POST', { agentId: agent ? (draft.shared ? null : agent.id) : target || null, kind: draft.kind, content: draft.content, pinned: draft.pinned });
      setDraft({ ...draft, content: '', pinned: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const shown = (list ?? []).filter((m) => (!kind || m.kind === kind) && (agent || !owner || (owner === 'shared' ? m.agentId === null : m.agentId === owner)));
  const counts = MEMORY_KINDS.map((k) => ({ ...k, n: (list ?? []).filter((m) => m.kind === k.kind).length }));

  return (
    <div className="memory-panel">
      <p className="muted small">
        {agent
          ? `${agent.name} remembers these in every conversation: pinned ones always, the rest when they match the request. It learns new ones when you correct it or tell it something worth keeping. Shared memories are known by every agent.`
          : 'Everything your agents have learned. Shared memories are known by every agent; the rest belong to one agent. Pin a memory to keep it in the prompt of every run.'}
      </p>
      {error && <p className="error">{error}</p>}

      <div className="memory-compose panel">
        <textarea
          rows={2}
          placeholder={agent ? `Teach ${agent.name} something, e.g. “Always reply to clients within one business day”` : 'Teach your agents something, e.g. “Invoices go out on the 1st of every month”'}
          value={draft.content}
          aria-label="New memory"
          onChange={(e) => setDraft({ ...draft, content: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && draft.content.trim()) void add();
          }}
        />
        <div className="toolbar small">
          <select value={draft.kind} aria-label="Kind" onChange={(e) => setDraft({ ...draft, kind: e.target.value as MemoryKind })}>
            {MEMORY_KINDS.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.label}: {k.hint.toLowerCase()}
              </option>
            ))}
          </select>
          {agent ? (
            <label className="inline">
              <input type="checkbox" checked={draft.shared} onChange={(e) => setDraft({ ...draft, shared: e.target.checked })} /> Share with every agent
            </label>
          ) : (
            <select value={target} aria-label="Who knows it" onChange={(e) => setTarget(e.target.value)}>
              <option value="">Every agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} only
                </option>
              ))}
            </select>
          )}
          <label className="inline">
            <input type="checkbox" checked={draft.pinned} onChange={(e) => setDraft({ ...draft, pinned: e.target.checked })} /> Pin
          </label>
          <span className="grow" />
          <button className="primary small" disabled={draft.content.trim().length < 2} onClick={() => void add()}>
            <Brain size={13} /> Remember
          </button>
        </div>
      </div>

      <div className="toolbar memory-filters">
        <input type="search" placeholder="Search memories" value={q} aria-label="Search memories" onChange={(e) => setQ(e.target.value)} />
        {!agent && (
          <select value={owner} aria-label="Whose memories" onChange={(e) => setOwner(e.target.value)}>
            <option value="">All agents</option>
            <option value="shared">Shared</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        )}
        <div className="chips" role="radiogroup" aria-label="Kind">
          <button role="radio" aria-checked={!kind} className={`chip-btn ${!kind ? 'on' : ''}`} onClick={() => setKind('')}>
            All {list?.length ?? ''}
          </button>
          {counts
            .filter((k) => k.n)
            .map((k) => (
              <button key={k.kind} role="radio" aria-checked={kind === k.kind} className={`chip-btn ${kind === k.kind ? 'on' : ''}`} onClick={() => setKind(k.kind)}>
                {k.label} {k.n}
              </button>
            ))}
        </div>
      </div>

      {list && !shown.length && (
        <div className="empty">
          <Brain size={22} />
          <p>{q || kind ? 'No memories match.' : agent ? `${agent.name} has not learned anything yet. Correct it in chat or teach it above.` : 'Nothing learned yet.'}</p>
        </div>
      )}
      <ul className="memories">
        {shown.map((m) => (
          <MemoryItem key={m.id} memory={m} agents={agents} scoped={agent} />
        ))}
      </ul>
    </div>
  );
}

export function MemoryPage() {
  return (
    <div className="page">
      <header className="page-head">
        <h1>Memory</h1>
      </header>
      <MemoryPanel />
    </div>
  );
}
