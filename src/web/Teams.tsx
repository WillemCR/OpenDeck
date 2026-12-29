import { useCallback, useEffect, useRef, useState } from 'react';
import { Crown, ListTodo, Plus, Send, Settings2, Square, Trash2, Users, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, fmtTime } from './api.ts';
import { useBusEvents, useLive } from './live.ts';
import { go, StatusDot } from './App.tsx';
import { AgentMarkdown } from './Chat.tsx';
import type { Agent, Task, Team, TeamMessage } from '../shared/types.ts';

function TeamForm({ team, onClose }: { team?: Team; onClose: () => void }) {
  const agents = useLive((s) => s.agents);
  const [name, setName] = useState(team?.name ?? '');
  const [goal, setGoal] = useState(team?.goal ?? '');
  const [leadId, setLeadId] = useState(team?.leadId ?? agents[0]?.id ?? '');
  const [members, setMembers] = useState<string[]>(team?.memberIds.filter((id) => id !== team.leadId) ?? []);
  const [error, setError] = useState<string>();
  const save = async () => {
    setError(undefined);
    try {
      const body = { name, goal, leadId, memberIds: members.filter((m) => m !== leadId) };
      const saved = team ? await api<Team>(`/teams/${team.id}`, 'PATCH', body) : await api<Team>('/teams', 'POST', body);
      onClose();
      go(`/teams/${saved.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="dialog" role="dialog" aria-label={team ? 'Edit team' : 'New team'} onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{team ? `Edit ${team.name}` : 'New team'}</h2>
          <button className="icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <p className="muted small">
          A team shares a room you can watch. The lead plans the work, hands tasks to the members whose role fits, and gets each result back automatically to carry
          on. Your messages go to the lead, and to any member you address by starting a line or sentence with their @name.
        </p>
        <label>
          Name
          <input autoFocus value={name} placeholder="Growth crew" onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Goal
          <textarea rows={2} value={goal} placeholder="Find and close 10 new cafe clients in Doha this month" onChange={(e) => setGoal(e.target.value)} />
        </label>
        <label>
          Lead
          <select value={leadId} onChange={(e) => setLeadId(e.target.value)}>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.role ? `: ${a.role}` : ''}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="member-pick">
          <legend>Members</legend>
          {agents
            .filter((a) => a.id !== leadId)
            .map((a) => (
              <label key={a.id} className={`member-option ${members.includes(a.id) ? 'on' : ''}`}>
                <input
                  type="checkbox"
                  checked={members.includes(a.id)}
                  onChange={(e) => setMembers(e.target.checked ? [...members, a.id] : members.filter((m) => m !== a.id))}
                />
                <span className="avatar xs" style={{ background: a.color }}>
                  {a.name.slice(0, 1)}
                </span>
                <span className="grow">
                  {a.name}
                  <small className="faint block">{a.role || `@${a.slug}`}</small>
                </span>
              </label>
            ))}
        </fieldset>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!name.trim() || !leadId} onClick={() => void save()}>
            {team ? 'Save team' : 'Create team'}
          </button>
        </div>
      </div>
    </div>
  );
}

function TaskCard({ task, agents }: { task: Task; agents: Agent[] }) {
  const assignee = agents.find((a) => a.id === task.assigneeId);
  const [open, setOpen] = useState(false);
  return (
    <li className={`task task-${task.status}`}>
      <button className="task-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="avatar xs" style={{ background: assignee?.color ?? '#555' }}>
          {assignee?.name.slice(0, 1) ?? '?'}
        </span>
        <span className="grow task-title">{task.title}</span>
        <span className={`pill pill-${task.status}`}>{task.status}</span>
      </button>
      <span className="faint small">
        {task.fromName} → {assignee?.name ?? 'deleted agent'}, {fmtTime(task.updatedAt)}
      </span>
      {open && (
        <div className="task-body small">
          <p className="muted pre">{task.brief}</p>
          {task.result && (
            <div className="task-result">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{task.result}</ReactMarkdown>
            </div>
          )}
          <div className="row">
            {task.runId && assignee && (
              <a className="button small" href={`#/agent/${assignee.id}/activity/${task.runId}`}>
                See every step
              </a>
            )}
            {['open', 'working'].includes(task.status) && (
              <button className="small" onClick={() => void api(`/tasks/${task.id}/cancel`, 'POST')}>
                <Square size={11} /> Stop task
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function Room({ team }: { team: Team }) {
  const agents = useLive((s) => s.agents);
  const statuses = useLive((s) => s.statuses);
  const [messages, setMessages] = useState<TeamMessage[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [text, setText] = useState('');
  const [assign, setAssign] = useState<{ to: string; title: string; brief: string } | null>(null);
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const members = team.memberIds.map((id) => agents.find((a) => a.id === id)).filter(Boolean) as Agent[];

  const load = useCallback(() => {
    void api<{ messages: TeamMessage[]; tasks: Task[] }>(`/teams/${team.id}/feed`).then((f) => {
      setMessages(f.messages);
      setTasks(f.tasks);
    });
  }, [team.id]);
  useEffect(load, [load]);
  useEffect(() => {
    void end.current?.scrollIntoView({ block: 'end' });
  }, [messages.length]);
  useBusEvents(
    (e) => {
      if (e.type === 'team_message' && e.message.teamId === team.id) setMessages((m) => (m.some((x) => x.id === e.message.id) ? m : [...m, e.message]));
      if (e.type === 'task' && e.task.teamId === team.id)
        setTasks((list) => (list.some((t) => t.id === e.task.id) ? list.map((t) => (t.id === e.task.id ? e.task : t)) : [e.task, ...list]));
    },
    [team.id],
  );

  const send = async () => {
    if (!text.trim()) return;
    setError(undefined);
    try {
      await api(`/teams/${team.id}/messages`, 'POST', { text });
      setText('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const sendTask = async () => {
    if (!assign) return;
    setError(undefined);
    try {
      await api(`/teams/${team.id}/tasks`, 'POST', { assigneeId: assign.to, title: assign.title, brief: assign.brief });
      setAssign(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const working = members.filter((a) => statuses[a.id]?.busy);
  const columns: [string, Task['status'][]][] = [
    ['Working', ['open', 'working']],
    ['Done', ['done']],
    ['Stopped or failed', ['failed', 'cancelled']],
  ];

  return (
    <div className="room">
      <div className="room-main">
        <header className="room-head">
          <div className="grow">
            <h1>{team.name}</h1>
            {team.goal && <p className="muted small clamp">{team.goal}</p>}
          </div>
          <div className="crew" aria-label="Members">
            {members.map((a) => (
              <a key={a.id} href={`#/agent/${a.id}/chat`} className={`crew-member ${statuses[a.id]?.busy ? 'busy' : ''}`} title={`${a.name}${a.role ? `: ${a.role}` : ''}`}>
                <span className="avatar" style={{ background: a.color }}>
                  {a.name.slice(0, 1)}
                </span>
                {a.id === team.leadId && <Crown size={10} className="crown" />}
                <StatusDot status={statuses[a.id]} />
              </a>
            ))}
          </div>
          <button className="icon" title="Edit team" aria-label="Edit team" onClick={() => setEditing(true)}>
            <Settings2 size={15} />
          </button>
          <button
            className="icon ghost"
            title="Delete team"
            aria-label="Delete team"
            onClick={() => confirm(`Delete the team ${team.name}? Agents and their chats stay.`) && void api(`/teams/${team.id}`, 'DELETE').then(() => go('/teams'))}
          >
            <Trash2 size={15} />
          </button>
        </header>

        <div className="room-feed">
          {!messages.length && (
            <div className="empty">
              <Users size={22} />
              <p>
                Give the team a job. {agents.find((a) => a.id === team.leadId)?.name ?? 'The lead'} plans it and hands parts to the others; you watch it happen here.
              </p>
            </div>
          )}
          {messages.map((m) => {
            const author = m.authorId ? agents.find((a) => a.id === m.authorId) : null;
            const handoff = m.taskId && m.content.startsWith('→');
            return (
              <div key={m.id} className={`room-msg from-${m.authorKind} ${handoff ? 'handoff' : ''} ${m.taskId && !handoff ? 'task-report' : ''}`}>
                {m.authorKind === 'system' ? (
                  <p className="faint small">{m.content}</p>
                ) : (
                  <>
                    <span className="avatar" style={{ background: author?.color ?? (m.authorKind === 'owner' ? '#9a8cff' : '#555') }}>
                      {m.authorName.slice(0, 1)}
                    </span>
                    <div className="room-bubble">
                      <span className="msg-meta">
                        <strong>{m.authorName}</strong>
                        {author?.id === team.leadId && <span className="faint">lead</span>}
                        <span className="faint">{fmtTime(m.createdAt)}</span>
                        {m.runId && author && (
                          <a className="faint" href={`#/agent/${author.id}/activity/${m.runId}`}>
                            steps
                          </a>
                        )}
                      </span>
                      <div className="msg-body">{author ? <AgentMarkdown agentId={author.id}>{m.content}</AgentMarkdown> : <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>}</div>
                    </div>
                  </>
                )}
              </div>
            );
          })}
          {working.length > 0 && (
            <div className="working small">
              <span className="spinner" /> {working.map((a) => a.name).join(', ')} {working.length === 1 ? 'is' : 'are'} working…
            </div>
          )}
          <div ref={end} />
        </div>

        {error && <p className="error">{error}</p>}
        <div className="composer">
          {assign ? (
            <div className="assign">
              <div className="row">
                <select value={assign.to} aria-label="Assign to" onChange={(e) => setAssign({ ...assign, to: e.target.value })}>
                  {members.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <input placeholder="Task title" value={assign.title} aria-label="Task title" onChange={(e) => setAssign({ ...assign, title: e.target.value })} />
              </div>
              <textarea rows={3} placeholder="What to do, what to use, and what to hand back" value={assign.brief} aria-label="Task brief" onChange={(e) => setAssign({ ...assign, brief: e.target.value })} />
              <div className="composer-bar">
                <button className="small" onClick={() => setAssign(null)}>
                  Cancel
                </button>
                <span className="grow" />
                <button className="primary small" disabled={assign.title.trim().length < 2 || assign.brief.trim().length < 2} onClick={() => void sendTask()}>
                  <ListTodo size={13} /> Assign task
                </button>
              </div>
            </div>
          ) : (
            <>
              <textarea
                rows={2}
                value={text}
                placeholder={`Message the team. It goes to ${agents.find((a) => a.id === team.leadId)?.name ?? 'the lead'}; start with @${members[1]?.slug ?? 'slug'} to talk to a member directly, or @team for everyone.`}
                aria-label="Team message"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <div className="composer-bar">
                <span className="faint small">
                  {members.map((a) => (
                    <button key={a.id} className="mention" onClick={() => setText(`${text}${text && !text.endsWith(' ') ? ' ' : ''}@${a.slug} `)}>
                      @{a.slug}
                    </button>
                  ))}
                </span>
                <span className="grow" />
                <button className="small" onClick={() => setAssign({ to: members[1]?.id ?? members[0]?.id ?? '', title: '', brief: '' })}>
                  <ListTodo size={13} /> Assign a task
                </button>
                <button className="primary small" disabled={!text.trim()} onClick={() => void send()}>
                  <Send size={13} /> Send
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      <aside className="board" aria-label="Task board">
        {columns.map(([label, states]) => {
          const list = tasks.filter((t) => states.includes(t.status));
          if (!list.length && label !== 'Working') return null;
          return (
            <section key={label}>
              <h2>
                {label} <span className="faint">{list.length}</span>
              </h2>
              <ul className="tasks">
                {list.map((t) => (
                  <TaskCard key={t.id} task={t} agents={agents} />
                ))}
                {!list.length && <li className="faint small pad">No tasks in progress.</li>}
              </ul>
            </section>
          );
        })}
      </aside>
      {editing && <TeamForm team={team} onClose={() => setEditing(false)} />}
    </div>
  );
}

export function TeamsPage({ teamId }: { teamId?: string }) {
  const agents = useLive((s) => s.agents);
  const statuses = useLive((s) => s.statuses);
  const [teams, setTeams] = useState<Team[]>();
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => void api<Team[]>('/teams').then(setTeams), []);
  useEffect(load, [load]);
  useBusEvents(
    (e) => {
      if (e.type === 'team') setTeams((l) => (l ? (l.some((t) => t.id === e.team.id) ? l.map((t) => (t.id === e.team.id ? e.team : t)) : [...l, e.team]) : l));
      if (e.type === 'team_deleted') setTeams((l) => l?.filter((t) => t.id !== e.teamId));
    },
    [],
  );
  const current = teams?.find((t) => t.id === teamId) ?? (teamId ? undefined : teams?.[0]);

  return (
    <div className="teams-layout">
      <nav className="team-list" aria-label="Teams">
        <div className="section-head">
          <span>Teams</span>
          <button className="icon" aria-label="New team" title="New team" disabled={agents.length < 2} onClick={() => setCreating(true)}>
            <Plus size={15} />
          </button>
        </div>
        <ul>
          {teams?.map((t) => {
            const busy = t.memberIds.filter((id) => statuses[id]?.busy).length;
            return (
              <li key={t.id}>
                <a href={`#/teams/${t.id}`} className={current?.id === t.id ? 'active' : ''}>
                  <span className="stack">
                    {t.memberIds.slice(0, 4).map((id) => {
                      const a = agents.find((x) => x.id === id);
                      return (
                        <span key={id} className="avatar xs" style={{ background: a?.color ?? '#555' }}>
                          {a?.name.slice(0, 1)}
                        </span>
                      );
                    })}
                  </span>
                  <span className="agent-name">
                    {t.name}
                    <small>{busy ? `${busy} working` : `${t.memberIds.length} agents`}</small>
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
        {teams && !teams.length && <p className="muted small pad">No teams yet.</p>}
      </nav>
      {current ? (
        <Room key={current.id} team={current} />
      ) : teams ? (
        <div className="empty grow">
          <Users size={28} />
          <h3>Put agents to work together</h3>
          <p className="muted">
            A lead agent plans the job, hands parts to specialists, gets their results back and reports to you. You watch the handoffs live and only answer the
            judgment calls.
          </p>
          {agents.length < 2 ? (
            <p className="muted small">Create at least two agents first.</p>
          ) : (
            <button className="primary" onClick={() => setCreating(true)}>
              <Plus size={14} /> New team
            </button>
          )}
        </div>
      ) : null}
      {creating && <TeamForm onClose={() => setCreating(false)} />}
    </div>
  );
}
