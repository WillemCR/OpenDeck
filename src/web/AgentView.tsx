import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ExternalLink, Play, Power, RefreshCw, RotateCcw } from 'lucide-react';
import { api, fmtDuration, fmtTime } from './api.ts';
import { useBusEvents, useLive } from './live.ts';
import { go } from './App.tsx';
import { Lantern, lanternState, StatePill } from './Lantern.tsx';
import { Chat } from './Chat.tsx';
import { RunTrace } from './RunTrace.tsx';
import { RunStatus } from './Overview.tsx';
import { Connectors, Files, Schedules, Setup, Skills, Terminal } from './AgentTabs.tsx';
import { Channels } from './Channels.tsx';
import { MemoryPanel } from './Memory.tsx';
import { StoryboardTab } from './Storyboard.tsx';
import type { Run } from '../shared/types.ts';

const TABS = [
  ['chat', 'Chat'],
  ['storyboard', 'Storyboard'],
  ['desktop', 'Desktop'],
  ['activity', 'Activity'],
  ['files', 'Files'],
  ['terminal', 'Terminal'],
  ['connectors', 'Connectors & MCP'],
  ['skills', 'Skills'],
  ['memory', 'Memory'],
  ['channels', 'Channels'],
  ['schedules', 'Schedules'],
  ['setup', 'Setup'],
] as const;

function Desktop({ agentId }: { agentId: string }) {
  const status = useLive((s) => s.statuses[agentId]);
  const [key, setKey] = useState(0);
  if (!status || status.container !== 'running' || !status.desktopPort)
    return (
      <div className="empty">
        <p>The computer is not running. Start it to see its desktop.</p>
        <button className="primary" onClick={() => void api(`/agents/${agentId}/start`, 'POST')}>
          <Play size={14} /> Start computer
        </button>
      </div>
    );
  // Desktops are reached through OpenDeck itself, so they work from anywhere the dashboard does.
  const url = `/desk/${agentId}/vnc.html?autoconnect=1&resize=scale&reconnect=1&reconnect_delay=1500&view_only=0&path=${encodeURIComponent(`desk/${agentId}/websockify`)}`;
  return (
    <div className="desktop">
      <div className="desktop-bar">
        <span className="muted small">
          Live desktop. Right-click the desktop for Terminal and Browser. The Browser shares the agent's profile, so sites you sign in to are signed in for the
          agent too; close it when you are done so the agent can use its browser.
        </span>
        <span className="grow" />
        <button className="small" onClick={() => setKey(key + 1)}>
          <RefreshCw size={12} /> Reconnect
        </button>
        <a className="button small" href={url} target="_blank" rel="noreferrer">
          <ExternalLink size={12} /> Open in new tab
        </a>
      </div>
      <iframe key={key} title="Agent desktop" src={url} className="desktop-frame" />
    </div>
  );
}

function ActivityTab({ agentId, runId }: { agentId: string; runId?: string }) {
  const [runs, setRuns] = useState<Run[]>([]);
  const load = useCallback(() => void api<Run[]>(`/runs?agentId=${agentId}&limit=200`).then(setRuns), [agentId]);
  useEffect(load, [load]);
  useBusEvents(
    (e) => {
      if (e.type === 'run' && e.run.agentId === agentId)
        setRuns((list) => (list.some((r) => r.id === e.run.id) ? list.map((r) => (r.id === e.run.id ? e.run : r)) : [e.run, ...list]));
    },
    [agentId],
  );
  return (
    <div className={`split ${runId ? 'has-detail' : ''}`}>
      <div className="run-list">
        {!runs.length && <p className="muted pad">No runs yet.</p>}
        <ul>
          {runs.map((r) => (
            <li key={r.id} className={r.id === runId ? 'active' : ''}>
              <button onClick={() => go(`/agent/${agentId}/activity/${r.id}`)}>
                <span className="row">
                  <RunStatus status={r.status} />
                  <span className="muted small">{r.trigger}</span>
                  <span className="grow" />
                  <span className="muted small">{fmtTime(r.createdAt)}</span>
                </span>
                <span className="clip small">{r.prompt.slice(0, 160)}</span>
                <span className="muted small">{fmtDuration(r.durationMs)}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="run-detail">
        {runId && (
          <a className="back-link" href={`#/agent/${agentId}/activity`}>
            ← All runs
          </a>
        )}
        {runId ? <RunTrace runId={runId} onRetry={load} /> : <p className="muted pad">Pick a run to see every step it took.</p>}
      </div>
    </div>
  );
}

const MAIN_TABS = ['chat', 'storyboard', 'desktop', 'activity'];

/** The four places people live in sit in a segmented control; the rest are one click away under More. */
function AgentTabNav({ agentId, tab, storyboard }: { agentId: string; tab: string; storyboard?: boolean }) {
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [tab]);
  const tabs = TABS.filter(([id]) => id !== 'storyboard' || storyboard);
  const main = tabs.filter(([id]) => MAIN_TABS.includes(id));
  const more = tabs.filter(([id]) => !MAIN_TABS.includes(id));
  const current = more.find(([id]) => id === tab);
  return (
    <nav className="agent-tabs" aria-label="Agent sections">
      <div className="seg" role="tablist">
        {main.map(([id, label]) => (
          <a key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} href={`#/agent/${agentId}/${id}`}>
            {label}
          </a>
        ))}
        {current && (
          <a role="tab" aria-selected className="on" href={`#/agent/${agentId}/${current[0]}`}>
            {current[1]}
          </a>
        )}
      </div>
      <details className="lt-more" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary>
          More <ChevronDown size={14} />
        </summary>
        <div className="lt-more-menu">
          {more.map(([id, label]) => (
            <a key={id} className={tab === id ? 'active' : ''} href={`#/agent/${agentId}/${id}`}>
              {label}
            </a>
          ))}
        </div>
      </details>
    </nav>
  );
}

export function AgentView({ agentId, tab, sub }: { agentId: string; tab: string; sub?: string }) {
  const agent = useLive((s) => s.allAgents.find((a) => a.id === agentId));
  const status = useLive((s) => s.statuses[agentId]);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const onThread = useCallback((id: string) => go(`/agent/${agentId}/chat/${id}`), [agentId]);

  if (!agent) return <div className="page muted">Loading agent…</div>;

  const act = async (action: string) => {
    setBusy(action);
    setError(undefined);
    try {
      await api(`/agents/${agent.id}/${action}`, 'POST');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };
  const running = status?.container === 'running';

  return (
    <div className="agent-page" style={{ ['--agent' as string]: agent.color }}>
      <header className="agent-head">
        <Lantern name={agent.name} color={agent.color} state={lanternState(status)} size="lg" style={{ viewTransitionName: `agent-${agent.id}` }} />
        <div className="grow">
          <h1>
            {agent.name} <span className="muted small">@{agent.slug}</span>
          </h1>
          <p className="muted small">{agent.role || 'No role set'}</p>
        </div>
        <div
          className="computer-state"
          title={`${agent.ownComputer ? 'Own computer' : 'Shared computer'}: ${status?.container ?? 'unknown'}${status?.health && status.health !== 'none' ? ` (${status.health})` : ''}`}
        >
          <StatePill state={lanternState(status)} />
          <span className="small muted">
            {agent.ownComputer ? 'Computer' : 'Shared computer'} {status?.container ?? '…'}
            {status?.health && status.health !== 'none' ? ` · ${status.health}` : ''}
          </span>
        </div>
        {running ? (
          <>
            <button className="small" disabled={!!busy} onClick={() => void act('restart')} title="Restart the computer">
              <RotateCcw size={14} /> {busy === 'restart' ? 'Restarting…' : 'Restart'}
            </button>
            <button className="small danger" disabled={!!busy} onClick={() => void act('stop')} title="Stop the computer">
              <Power size={14} /> {busy === 'stop' ? 'Stopping…' : 'Stop'}
            </button>
          </>
        ) : (
          <button className="primary small" disabled={!!busy} onClick={() => void act('start')}>
            <Play size={14} /> {busy === 'start' ? 'Starting…' : 'Start computer'}
          </button>
        )}
      </header>
      {(error || status?.lastError) && <p className="error">{error ?? `Last computer error: ${status?.lastError}`}</p>}
      <AgentTabNav agentId={agent.id} tab={tab} storyboard={agent.storyboardEnabled} />
      <div className="tab-body">
        {tab === 'chat' && <Chat agent={agent} threadId={sub} onThread={onThread} />}
        {tab === 'storyboard' && <StoryboardTab agent={agent} boardId={sub} />}
        {tab === 'desktop' && <Desktop agentId={agent.id} />}
        {tab === 'activity' && <ActivityTab agentId={agent.id} runId={sub} />}
        {tab === 'files' && <Files agent={agent} />}
        {tab === 'terminal' && <Terminal agent={agent} />}
        {tab === 'connectors' && <Connectors agent={agent} />}
        {tab === 'skills' && <Skills agent={agent} />}
        {tab === 'channels' && <Channels agent={agent} />}
        {tab === 'memory' && (
          <div className="page-section">
            <MemoryPanel agent={agent} />
          </div>
        )}
        {tab === 'schedules' && <Schedules agent={agent} />}
        {tab === 'setup' && <Setup agent={agent} />}
      </div>
    </div>
  );
}
