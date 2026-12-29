import { useCallback, useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { api, fmtDuration, fmtTime } from './api.ts';
import { useBusEvents, useLive } from './live.ts';
import { go } from './App.tsx';
import type { Agent, AgentStatus, Run, SettingsView, Team } from '../shared/types.ts';
import { Lantern, lanternState, RunPill, StatePill, type LanternState } from './Lantern.tsx';

interface Activity {
  agentId: string;
  runId: string;
  threadId: string;
  summary: string;
  type: string;
  at: number;
}

interface OverviewData {
  agents: Agent[];
  statuses: AgentStatus[];
  stats: { runs24h: number; succeeded24h: number; failed24h: number; running: number; queued: number; costUsd24h: number };
  recentRuns: Run[];
  failures: Run[];
  teams: Team[];
  memoryCount: number;
  openTasks: number;
  activity: Activity[];
}

interface FeedItem {
  key: string;
  agentId: string;
  runId: string;
  text: string;
  kind: string;
  at: number;
}

export function RunStatus({ status }: { status: Run['status'] }) {
  return <RunPill status={status} />;
}

const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
};

/** A running clock, m:ss, for something that started at `from`. */
const clock = (from: number) => {
  const s = Math.max(0, Math.round((Date.now() - from) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

const HM: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
const firstLine = (t: string, n = 120) => t.split('\n')[0].slice(0, n);
const TRIGGER: Record<string, string> = { user: 'You', schedule: 'Schedule', agent: 'Agent', system: 'System', channel: 'Channel', team: 'Team' };
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const word = (n: number) => WORDS[n] ?? String(n);

function useTick(ms = 1000) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** One card per agent. Working agents are raised and show what they are doing now. */
function CrewCard({ agent, status, runs, now, team }: { agent: Agent; status?: AgentStatus; runs: Run[]; now?: Activity; team?: Team }) {
  const state: LanternState = lanternState(status);
  const running = runs.find((r) => r.agentId === agent.id && r.status === 'running');
  const last = runs.find((r) => r.agentId === agent.id && r.finishedAt);
  const failed = last && (last.status === 'failed' || last.status === 'interrupted') ? last : undefined;
  const today = runs.filter((r) => r.agentId === agent.id && r.createdAt > Date.now() - 864e5).reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
  const sub = team ? (team.leadId === agent.id ? `Leads ${team.name}` : team.name) : agent.role || `@${agent.slug}`;
  const cls = state === 'working' ? 'alive' : state === 'attention' || failed ? 'attention' : state === 'stopped' ? 'stopped' : '';
  return (
    <article className={`lt-agent-card ${cls}`} style={{ ['--agent' as string]: agent.color }}>
      <header>
        <Lantern name={agent.name} color={agent.color} state={state} size="lg" style={{ viewTransitionName: `agent-${agent.id}` }} />
        <span>
          <a className="lt-title3" href={`#/agent/${agent.id}`}>
            {agent.name}
          </a>
          <span className="lt-foot ell">{sub}</span>
        </span>
        <StatePill state={failed && state !== 'working' ? 'attention' : state} />
      </header>
      {state === 'working' ? (
        <a className="lt-well" href={running ? `#/agent/${agent.id}/activity/${running.id}` : `#/agent/${agent.id}`}>
          <span className="lt-well-top">
            <span className="lt-cap">Now · {TRIGGER[running?.trigger ?? 'user'] ?? running?.trigger}</span>
            {running?.startedAt && <span className="lt-mono t3">{clock(running.startedAt)}</span>}
          </span>
          <p className="lt-caret">{now?.summary ? firstLine(now.summary, 160) : running ? firstLine(running.prompt) : 'Starting'}</p>
          {status?.queued ? <span className="lt-foot">{status.queued} more queued</span> : null}
        </a>
      ) : failed ? (
        <a className="lt-well" href={`#/agent/${agent.id}/activity/${failed.id}`}>
          <span className="lt-well-top">
            <span className="lt-cap" style={{ color: 'var(--bad)' }}>
              {failed.status} · {TRIGGER[failed.trigger] ?? failed.trigger} · {fmtTime(failed.finishedAt ?? failed.createdAt)}
            </span>
            <span className="lt-mono t3">{fmtDuration(failed.durationMs)}</span>
          </span>
          <p>{firstLine(failed.prompt)}</p>
          {failed.error && <code>{firstLine(failed.error, 160)}</code>}
        </a>
      ) : state === 'attention' ? (
        <div className="lt-well">
          <span className="lt-cap" style={{ color: 'var(--warn)' }}>
            Computer needs attention
          </span>
          <p>{status?.lastError ?? 'The computer reports unhealthy.'}</p>
        </div>
      ) : (
        <div className="lt-well">
          <span className="lt-well-top">
            <span className="lt-cap">{state === 'stopped' ? 'Computer stopped' : 'Ready'}</span>
            {last?.finishedAt && <span className="lt-mono t3">{ago(last.finishedAt)} ago</span>}
          </span>
          <p className="t3">{last ? `Last: ${firstLine(last.prompt)}` : state === 'stopped' ? 'It starts when a message arrives.' : 'No runs yet. Say hello in chat.'}</p>
        </div>
      )}
      <footer className="lt-agent-foot">
        {failed && state !== 'working' ? (
          <span className="actions">
            <button className="small primary" onClick={() => void api(`/runs/${failed.id}/retry`, 'POST')}>
              Retry run
            </button>
            <a className="button small" href={`#/agent/${agent.id}/activity/${failed.id}`}>
              Open trace
            </a>
          </span>
        ) : (
          <a className="lt-foot" href={`#/agent/${agent.id}/chat`}>
            Open chat
          </a>
        )}
        <span className="lt-foot num">{today > 0 ? `$${today.toFixed(2)} today` : ''}</span>
      </footer>
    </article>
  );
}

interface Need {
  key: string;
  agent?: Agent;
  state?: LanternState;
  title: string;
  detail: string;
  action?: { label: string; href?: string; run?: () => void };
  second?: { label: string; href: string };
}

export function Overview({ onNew }: { onNew: () => void }) {
  const [data, setData] = useState<OverviewData>();
  const [settings, setSettings] = useState<SettingsView>();
  const [health, setHealth] = useState<{ docker: boolean; image: boolean }>();
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [now, setNow] = useState<Record<string, Activity>>({});
  const statuses = useLive((s) => s.statuses);
  const liveAgents = useLive((s) => s.agents);

  const load = useCallback(() => {
    void api<OverviewData>('/overview').then((d) => {
      setData(d);
      setNow(Object.fromEntries(d.activity.map((a) => [a.agentId, a])));
      setFeed((current) =>
        current.length
          ? current
          : d.recentRuns.slice(0, 14).map((r) => ({
              key: `seed-${r.id}`,
              agentId: r.agentId,
              runId: r.id,
              text: `${r.status === 'succeeded' ? 'Finished' : r.status === 'running' ? 'Working on' : r.status === 'queued' ? 'Queued' : `Run ${r.status}`}: ${r.prompt.split('\n')[0].slice(0, 90)}`,
              kind: r.status === 'succeeded' ? 'result' : r.status === 'failed' ? 'error' : 'run',
              at: r.finishedAt ?? r.startedAt ?? r.createdAt,
            })),
      );
    });
  }, []);
  useEffect(() => {
    load();
    void api<SettingsView>('/settings').then(setSettings);
    void api<{ docker: boolean; image: boolean }>('/health').then(setHealth);
  }, [load]);

  useBusEvents(
    (e) => {
      if (e.type === 'run' && ['succeeded', 'failed', 'cancelled', 'interrupted', 'running', 'queued'].includes(e.run.status)) {
        load();
        if (e.run.status !== 'running')
          setFeed((f) =>
            [
              {
                key: `run-${e.run.id}-${e.run.status}`,
                agentId: e.run.agentId,
                runId: e.run.id,
                text: `${e.run.status === 'succeeded' ? 'Finished' : e.run.status === 'queued' ? 'New job' : `Run ${e.run.status}`}: ${e.run.prompt.split('\n')[0].slice(0, 90)}`,
                kind: e.run.status === 'succeeded' ? 'result' : e.run.status === 'queued' ? 'run' : 'error',
                at: Date.now(),
              },
              ...f,
            ].slice(0, 60),
          );
      }
      if (e.type === 'run_event' && ['tool_use', 'text', 'error'].includes(e.event.type)) {
        const item: Activity = { agentId: e.agentId, runId: e.event.runId, threadId: e.threadId, summary: e.event.summary, type: e.event.type, at: e.event.createdAt };
        setNow((n) => ({ ...n, [e.agentId]: item }));
        setFeed((f) =>
          [{ key: `ev-${e.event.id}`, agentId: e.agentId, runId: e.event.runId, text: e.event.summary.slice(0, 140), kind: e.event.type, at: e.event.createdAt }, ...f].slice(0, 60),
        );
      }
    },
    [load],
  );

  const setup = [
    health && !health.docker && 'Docker is not running. Start Docker Desktop.',
    health && !health.image && 'The agent computer image is not built yet. Build it in Settings.',
  ].filter(Boolean) as string[];

  const agents = liveAgents.length ? liveAgents : (data?.agents ?? []);
  const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
  const online = agents.filter((a) => statuses[a.id]?.container === 'running').length;
  const working = agents.filter((a) => statuses[a.id]?.busy).length;
  const rate = data && data.stats.succeeded24h + data.stats.failed24h ? Math.round((data.stats.succeeded24h / (data.stats.succeeded24h + data.stats.failed24h)) * 100) : null;
  const [filter, setFilter] = useState<'all' | 'failed' | 'running'>('all');
  useTick();

  // What needs the owner: setup gaps, sick computers, and runs that failed with nothing after them.
  const needs: Need[] = setup.map((s) => ({ key: s, title: s, detail: 'Setup', action: { label: 'Open settings', href: '#/settings' } }));
  for (const a of agents) {
    const st = lanternState(statuses[a.id]);
    if (st === 'attention')
      needs.push({ key: `sick-${a.id}`, agent: a, state: st, title: `${a.name}’s computer needs attention`, detail: statuses[a.id]?.lastError ?? 'Unhealthy', action: { label: 'Open', href: `#/agent/${a.id}` } });
    const last = data?.recentRuns.find((r) => r.agentId === a.id && r.finishedAt);
    if (last && (last.status === 'failed' || last.status === 'interrupted') && st !== 'working')
      needs.push({
        key: `run-${last.id}`,
        agent: a,
        state: st,
        title: `${firstLine(last.prompt, 90)} ${last.status === 'failed' ? 'failed' : 'was interrupted'}`,
        detail: `${last.error ? `${firstLine(last.error, 100)} · ` : ''}${TRIGGER[last.trigger] ?? last.trigger} · ${ago(last.finishedAt ?? last.createdAt)} ago`,
        action: { label: 'Retry', run: () => void api(`/runs/${last.id}/retry`, 'POST').then(load) },
        second: { label: 'Trace', href: `#/agent/${a.id}/activity/${last.id}` },
      });
  }
  const runs = (data?.recentRuns ?? []).filter((r) => (filter === 'all' ? true : filter === 'failed' ? r.status === 'failed' || r.status === 'interrupted' : r.status === 'running' || r.status === 'queued'));
  const today = new Date();
  const stamp = `${today.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} · ${today.toLocaleTimeString(undefined, HM)}`;

  return (
    <div className="page lt-overview">
      <header className="lt-hero">
        <div>
          <span className="lt-cap">{stamp}</span>
          <h1 className="lt-display">
            {!agents.length ? 'No agents yet.' : working ? `${word(working)} ${working === 1 ? 'agent' : 'agents'} working.` : 'All quiet.'}
            <br />
            <span className="dim">
              {needs.length ? `${word(needs.length)} ${needs.length === 1 ? 'thing needs' : 'things need'} you.` : agents.length ? 'Nothing needs you.' : 'Create one to get started.'}
            </span>
          </h1>
        </div>
        <div className="lt-hero-actions">
          <a className="button" href="#/teams">
            Open team room
          </a>
          <button className="primary" onClick={onNew}>
            <Plus size={16} /> New agent
          </button>
        </div>
      </header>

      {data && (
        <section className="lt-vitals" aria-label="Vitals">
          <div>
            <span className={`v ${working ? 'ok' : ''}`}>{working}</span>
            <span className="lt-foot">Working now</span>
          </div>
          <div>
            <span className="v">
              {online}
              <small>/{agents.length}</small>
            </span>
            <span className="lt-foot">Computers up</span>
          </div>
          <div>
            <span className="v">{data.stats.runs24h}</span>
            <span className="lt-foot">Runs today</span>
          </div>
          <div>
            <span className={`v ${rate !== null && rate < 80 ? 'bad' : ''}`}>
              {rate === null ? '—' : rate}
              {rate !== null && <small>%</small>}
            </span>
            <span className="lt-foot">
              Succeeded{rate !== null ? ` · ${data.stats.succeeded24h} of ${data.stats.succeeded24h + data.stats.failed24h}` : ''}
            </span>
          </div>
          <a href="#/teams">
            <span className="v">{data.openTasks}</span>
            <span className="lt-foot">Open tasks</span>
          </a>
          <a href="#/memory">
            <span className="v">{data.memoryCount}</span>
            <span className="lt-foot">Memories</span>
          </a>
          <div title="What these runs would cost at API prices. Your plan covers them.">
            <span className="v">${data.stats.costUsd24h.toFixed(2)}</span>
            <span className="lt-foot">API-equivalent today</span>
          </div>
        </section>
      )}

      {data && !agents.length && (
        <section className="lt-section">
          <p className="t3">Each agent gets its own computer, tools, memory and connected accounts.</p>
          <button className="primary" style={{ alignSelf: 'flex-start' }} onClick={onNew}>
            <Plus size={16} /> Create your first agent
          </button>
        </section>
      )}

      {data && agents.length > 0 && (
        <>
          <section className="lt-section" aria-labelledby="crew-h">
            <div className="lt-section-head">
              <h2 id="crew-h" className="lt-title2">
                Crew
              </h2>
              <span className="lt-foot">
                {agents.length} {agents.length === 1 ? 'agent' : 'agents'}
              </span>
            </div>
            <div className="lt-crew">
              {[...agents]
                .sort((a, b) => rank(statuses[a.id]) - rank(statuses[b.id]))
                .map((a) => (
                  <CrewCard key={a.id} agent={a} status={statuses[a.id]} runs={data.recentRuns} now={now[a.id]} team={data.teams.find((t) => t.memberIds.includes(a.id))} />
                ))}
            </div>
          </section>

          <div className="lt-split">
            <div className="lt-left">
              {needs.length > 0 && (
                <section className="lt-section lt-needs" aria-labelledby="needs-h" style={{ gap: 10 }}>
                  <div className="lt-section-head">
                    <h2 id="needs-h" className="lt-title2">
                      Needs you
                    </h2>
                    <span className="lt-pill warn num">{needs.length}</span>
                  </div>
                  <div className="lt-rows">
                    {needs.map((n) => (
                      <div key={n.key} className="lt-row">
                        {n.agent ? <Lantern name={n.agent.name} color={n.agent.color} state={n.state} size="sm" /> : <span className="lantern sm" data-state="attention" style={{ ['--agent' as string]: 'var(--warn)' }}>!</span>}
                        <span className="stack2">
                          <span>{n.title}</span>
                          <span className="lt-foot ell">{n.detail}</span>
                        </span>
                        <span className="acts">
                          {n.action &&
                            (n.action.href ? (
                              <a className="button small primary" href={n.action.href}>
                                {n.action.label}
                              </a>
                            ) : (
                              <button className="small primary" onClick={n.action.run}>
                                {n.action.label}
                              </button>
                            ))}
                          {n.second && (
                            <a className="button small" href={n.second.href}>
                              {n.second.label}
                            </a>
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section className="lt-section lt-runs" aria-labelledby="runs-h" style={{ gap: 10 }}>
                <div className="lt-section-head">
                  <h2 id="runs-h" className="lt-title2">
                    Runs
                  </h2>
                  <span className="grow" />
                  <div className="seg" role="tablist" aria-label="Filter runs">
                    {(['all', 'failed', 'running'] as const).map((f) => (
                      <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
                        {f === 'all' ? 'All' : f === 'failed' ? 'Failed' : 'Running'}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="lt-rows" role="table" aria-label="Recent runs">
                  <div className="lt-row head" role="row">
                    <span>Status</span>
                    <span>Agent</span>
                    <span>Request</span>
                    <span>Trigger</span>
                    <span>Start</span>
                    <span style={{ textAlign: 'right' }}>Time</span>
                  </div>
                  {runs.slice(0, 15).map((r) => {
                    const a = byId[r.agentId];
                    return (
                      <a key={r.id} className="lt-row" role="row" href={`#/agent/${r.agentId}/activity/${r.id}`}>
                        <span>
                          <RunPill status={r.status} />
                        </span>
                        <span className="who">
                          {a && <Lantern name={a.name} color={a.color} size="sm" />}
                          <span className="ell">{a?.name ?? '—'}</span>
                        </span>
                        <span className="ell" title={r.error ?? undefined}>
                          {firstLine(r.prompt, 160)}
                        </span>
                        <span className="t2" style={{ color: 'var(--text-2)' }}>
                          {TRIGGER[r.trigger] ?? r.trigger}
                        </span>
                        <span className="lt-mono t3">{new Date(r.startedAt ?? r.createdAt).toLocaleTimeString(undefined, HM)}</span>
                        <span className="lt-mono" style={{ textAlign: 'right' }}>
                          {r.status === 'running' && r.startedAt ? clock(r.startedAt) : fmtDuration(r.durationMs)}
                        </span>
                      </a>
                    );
                  })}
                  {!runs.length && <p className="lt-empty">{filter === 'all' ? 'No runs yet.' : filter === 'failed' ? 'Nothing failed recently.' : 'Nothing running right now.'}</p>}
                </div>
              </section>
            </div>

            <aside className="lt-right" aria-labelledby="live-h">
              <div className="lt-feed-head">
                <h2 id="live-h" className="lt-title2">
                  Live
                </h2>
                <span className="lt-live">
                  <span className="lt-dot" /> Streaming
                </span>
              </div>
              <ul className="lt-feed" aria-live="polite">
                {feed.map((f) => {
                  const a = byId[f.agentId];
                  return (
                    <li key={f.key} className={`feed-${f.kind}`} style={{ ['--agent' as string]: a?.color }}>
                      <button onClick={() => go(`/agent/${f.agentId}/activity/${f.runId}`)}>
                        <time>{new Date(f.at).toLocaleTimeString(undefined, HM)}</time>
                        <i className="tick" />
                        <span className="txt">
                          <b>{a?.name ?? 'Agent'}</b> <span>{f.text}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
                {!feed.length && <li className="lt-empty">Agent activity streams in here as it happens.</li>}
              </ul>
            </aside>
          </div>
        </>
      )}
    </div>
  );
}

/** Working first, then anything that needs attention, then running, then stopped. */
const rank = (s?: AgentStatus) => ({ working: 0, attention: 1, idle: 2, unknown: 3, stopped: 4 })[lanternState(s)];
