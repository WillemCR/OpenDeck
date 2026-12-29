import { useEffect, useState } from 'react';
import { MarkdownPane } from './MarkdownPane.tsx';
import { Bell, Brain, LayoutDashboard, Menu, MessageSquareHeart, Moon, Plus, ScrollText, Search, Sparkles, Settings as SettingsIcon, Sun, Users } from 'lucide-react';
import { markRead, setWorkspace, startLive, useLive } from './live.ts';
import { fmtTime } from './api.ts';
import { Overview } from './Overview.tsx';
import { AgentView } from './AgentView.tsx';
import { Logs } from './Logs.tsx';
import { SettingsPage } from './Settings.tsx';
import { SkillsPage } from './SkillsPage.tsx';
import { NewAgentDialog } from './NewAgent.tsx';
import { TeamsPage } from './Teams.tsx';
import { MemoryPage } from './Memory.tsx';
import { Palette } from './Palette.tsx';
import { toggleTheme, useTheme } from './theme.ts';
import { NewWorkspaceDialog, WorkspaceSwitcher, WorkspacesPage } from './Workspaces.tsx';
import type { AgentStatus } from '../shared/types.ts';
import { Glyph, Lantern, lanternState } from './Lantern.tsx';
import { signOut, useMe } from './Session.tsx';
import { LogOut } from 'lucide-react';
import { FeedbackWizard, useFeedback } from './Feedback.tsx';

export function useRoute() {
  const [hash, setHash] = useState(location.hash.slice(1) || '/');
  useEffect(() => {
    const onChange = () => setHash(location.hash.slice(1) || '/');
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return hash.split('/').filter(Boolean);
}

export const go = (path: string) => {
  location.hash = path;
};

export function StatusDot({ status }: { status?: AgentStatus }) {
  const state = !status
    ? 'unknown'
    : status.busy
      ? 'busy'
      : status.container === 'running'
        ? status.health === 'unhealthy'
          ? 'bad'
          : 'on'
        : status.container === 'missing' || status.container === 'exited'
          ? 'off'
          : 'bad';
  const label = { unknown: 'Unknown', busy: 'Working', on: 'Running', off: 'Stopped', bad: 'Needs attention' }[state];
  return <span className={`dot dot-${state}`} title={label} aria-label={label} />;
}

/** The line under an agent's name in the sidebar: what it is doing, in its state's colour. */
function CrewLine({ status, fallback }: { status?: AgentStatus; fallback: string }) {
  const state = lanternState(status);
  if (state === 'working')
    return <small className="working">Working{status?.queued ? ` · ${status.queued} queued` : ''}</small>;
  if (state === 'attention') return <small className="attention">Needs you · {status?.lastError ? 'computer error' : 'unhealthy'}</small>;
  return <small>{fallback}</small>;
}

function Notifications({ onClose }: { onClose: () => void }) {
  const notifications = useLive((s) => s.notifications);
  const agents = useLive((s) => s.allAgents);
  const workspaces = useLive((s) => s.workspaces);
  const workspaceId = useLive((s) => s.workspaceId);
  return (
    <div className="popover notifications" role="dialog" aria-label="Notifications">
      <div className="popover-head">
        <strong>Notifications</strong>
        <button className="link" onClick={() => markRead()}>
          Mark all read
        </button>
      </div>
      {!notifications.length && <p className="muted pad">Nothing yet. Agents notify you here.</p>}
      <ul>
        {notifications.map((n) => {
          const agent = agents.find((a) => a.id === n.agentId);
          const elsewhere = agent && agent.workspaceId !== workspaceId ? workspaces.find((w) => w.id === agent.workspaceId) : undefined;
          return (
            <li key={n.id} className={`note note-${n.level} ${n.read ? '' : 'unread'}`}>
              <button
                onClick={() => {
                  markRead([n.id]);
                  if (agent) setWorkspace(agent.workspaceId);
                  if (agent) go(n.runId ? `/agent/${agent.id}/activity/${n.runId}` : `/agent/${agent.id}`);
                  onClose();
                }}
              >
                <span className="note-title">{n.title}</span>
                <span className="note-body">{n.body}</span>
                <span className="note-meta">
                  {agent?.name ?? 'OpenDeck'}
                  {elsewhere ? ` in ${elsewhere.name}` : ''} · {fmtTime(n.createdAt)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function App() {
  const route = useRoute();
  const me = useMe();
  const admin = me.user.role === 'admin';
  const agents = useLive((s) => s.agents);
  const statuses = useLive((s) => s.statuses);
  const connected = useLive((s) => s.connected);
  const unread = useLive((s) => s.notifications.filter((n) => !n.read).length);
  const [showNew, setShowNew] = useState(false);
  const [showNotes, setShowNotes] = useState<'side' | 'bar' | null>(null);
  // On phones and narrow tablets the sidebar is a drawer opened from the top bar.
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const [showNewWorkspace, setShowNewWorkspace] = useState(false);
  const theme = useTheme();
  const workspaceId = useLive((s) => s.workspaceId);
  const allAgents = useLive((s) => s.allAgents);
  const working = Object.values(statuses).filter((s) => s.busy).length;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    startLive();
    if ('Notification' in window && window.Notification.permission === 'default') void window.Notification.requestPermission();
  }, []);

  const [page, id] = route;
  const routeKey = route.join('/');
  useEffect(() => {
    setMenu(false);
    setShowNotes(null);
  }, [routeKey, workspaceId]);
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu]);
  // Opening an agent from another workspace (a link or notification) switches to its workspace.
  const routeAgent = page === 'agent' && id ? allAgents.find((a) => a.id === id) : undefined;
  useEffect(() => {
    if (routeAgent && routeAgent.workspaceId !== workspaceId) setWorkspace(routeAgent.workspaceId);
  }, [routeAgent, workspaceId]);

  const feedback = useFeedback();
  const feedbackDraft = feedback.state?.feedback?.status === 'draft' && Object.keys(feedback.state.feedback.answers.items).length > 0;

  let body;
  if (page === 'agent' && id) body = <AgentView key={id} agentId={id} tab={route[2] ?? 'chat'} sub={route[3]} />;
  else if (page === 'logs' && admin) body = <Logs />;
  else if (page === 'settings') body = <SettingsPage />;
  else if (page === 'skills') body = <SkillsPage />;
  else if (page === 'teams') body = <TeamsPage teamId={id} />;
  else if (page === 'memory') body = <MemoryPage />;
  else if (page === 'workspaces') body = <WorkspacesPage onNew={() => setShowNewWorkspace(true)} />;
  else body = <Overview onNew={() => setShowNew(true)} />;
  const title =
    page === 'agent' ? (routeAgent?.name ?? 'Agent') : ({ logs: 'Logs', settings: admin ? 'Settings' : 'Account', skills: 'Shared skills', teams: 'Teams', memory: 'Memory', workspaces: 'Workspaces' } as Record<string, string>)[page ?? ''] ?? 'Overview';

  return (
    <div className={`shell ${menu ? 'menu-open' : ''}`}>
      <header className="mobile-bar">
        <button className="icon" aria-label="Open menu" aria-expanded={menu} onClick={() => setMenu(true)}>
          <Menu size={20} />
        </button>
        <span className="mobile-title">{title}</span>
        <span className={`lt-live ${connected ? '' : 'reconnecting'}`} title={connected ? 'Live' : 'Reconnecting…'}>
          <span className="lt-dot" />
        </span>
        <div className="bell-wrap">
          <button className="icon" aria-label={`Notifications (${unread} unread)`} onClick={() => setShowNotes(showNotes === 'bar' ? null : 'bar')}>
            <Bell size={18} />
            {unread > 0 && <span className="badge">{unread > 99 ? '99+' : unread}</span>}
          </button>
          {showNotes === 'bar' && <Notifications onClose={() => setShowNotes(null)} />}
        </div>
      </header>
      {menu && <div className="drawer-backdrop" onClick={() => setMenu(false)} />}
      <aside className="sidebar" aria-label="Menu">
        <div className="brand">
          <svg className="brand-mark" viewBox="0 0 26 26" aria-hidden="true">
            <circle cx="13" cy="13" r="11.5" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="1.5" />
            <circle cx="13" cy="13" r="7" fill="currentColor" />
            <circle cx="13" cy="13" r="3" style={{ fill: 'var(--surface)' }} />
          </svg>
          OpenDeck
        </div>
        <WorkspaceSwitcher onNew={() => setShowNewWorkspace(true)} />
        <button className="search-trigger" onClick={() => setPalette(true)}>
          <span className="row">
            <Search size={13} /> Jump to…
          </span>
          <kbd>⌘K</kbd>
        </button>
        <nav>
          <a className={!page ? 'active' : ''} href="#/">
            <LayoutDashboard size={15} /> Overview
            {working > 0 && (
              <span className="nav-count ok">
                <Glyph kind="arc" /> {working}
              </span>
            )}
          </a>
          <a className={page === 'teams' ? 'active' : ''} href="#/teams">
            <Users size={15} /> Teams
          </a>
          <a className={page === 'memory' ? 'active' : ''} href="#/memory">
            <Brain size={15} /> Memory
          </a>
          <a className={page === 'skills' ? 'active' : ''} href="#/skills">
            <Sparkles size={15} /> Shared skills
          </a>
          {admin && (
            <a className={page === 'logs' ? 'active' : ''} href="#/logs">
              <ScrollText size={15} /> Logs
            </a>
          )}
        </nav>
        <div className="section-head">
          <span>Agents</span>
          <button className="icon" aria-label="New agent" title="New agent" onClick={() => setShowNew(true)}>
            <Plus size={16} />
          </button>
        </div>
        <ul className="agent-list">
          {agents.map((a) => (
            <li key={a.id}>
              <a className={page === 'agent' && id === a.id ? 'active' : ''} href={`#/agent/${a.id}`}>
                <Lantern name={a.name} color={a.color} state={lanternState(statuses[a.id])} />
                <span className="agent-name">
                  {a.name}
                  <CrewLine status={statuses[a.id]} fallback={a.role || `@${a.slug}`} />
                </span>
              </a>
            </li>
          ))}
          {!agents.length && <li className="muted pad">No agents yet.</li>}
        </ul>
        <div className="account-row">
          <span className="avatar account-avatar" aria-hidden="true">
            {(me.user.name || me.user.email || '?').slice(0, 1).toUpperCase()}
          </span>
          <span className="account-who">
            {me.user.name || me.user.email || 'Signed in'}
            <small>{me.user.plan ? `ChatGPT ${me.user.plan}` : 'OpenAI account'}{admin ? ' · admin' : ''}</small>
          </span>
          <button className="icon" aria-label="Sign out" title="Sign out" onClick={() => void signOut()}>
            <LogOut size={15} />
          </button>
        </div>
        <div className="sidebar-foot">
          <span className={`lt-live ${connected ? '' : 'reconnecting'}`}>
            <span className="lt-dot" /> {connected ? 'Live' : 'Reconnecting…'}
          </span>
          <span className="foot-actions">
            <a className={`icon-link ${page === 'settings' ? 'active' : ''}`} href="#/settings" aria-label={admin ? 'Settings' : 'Account'} title={admin ? 'Settings' : 'Account'}>
              <SettingsIcon size={16} />
            </a>
            <button
              className="icon fb-trigger"
              aria-label={feedbackDraft ? 'Feedback (unsent draft)' : 'Feedback'}
              title={feedbackDraft ? 'Feedback: you have an unsent draft' : feedback.state?.feedback?.status === 'submitted' ? 'Feedback: sent, open to edit' : 'Feedback'}
              onClick={() => {
                setMenu(false);
                feedback.setOpen(true);
              }}
            >
              <MessageSquareHeart size={16} />
              {feedbackDraft && <span className="fb-dot" aria-hidden="true" />}
            </button>
            <button
              className="icon"
              aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
              title={theme === 'light' ? 'Dark mode' : 'Light mode'}
              onClick={toggleTheme}
            >
              {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
            </button>
            <div className="bell-wrap">
              <button className="icon" aria-label={`Notifications (${unread} unread)`} onClick={() => setShowNotes(showNotes === 'side' ? null : 'side')}>
                <Bell size={16} />
                {unread > 0 && <span className="badge">{unread > 99 ? '99+' : unread}</span>}
              </button>
              {showNotes === 'side' && <Notifications onClose={() => setShowNotes(null)} />}
            </div>
          </span>
        </div>
      </aside>
      <main className="main" key={workspaceId}>
        {body}
      </main>
      {showNew && <NewAgentDialog onClose={() => setShowNew(false)} />}
      {feedback.open && feedback.state && <FeedbackWizard state={feedback.state} onState={feedback.setState} onClose={() => feedback.setOpen(false)} />}
      {showNewWorkspace && <NewWorkspaceDialog onClose={() => setShowNewWorkspace(false)} />}
      <MarkdownPane />
      {palette && <Palette onClose={() => setPalette(false)} onNew={() => setShowNew(true)} onNewWorkspace={() => setShowNewWorkspace(true)} />}
    </div>
  );
}
