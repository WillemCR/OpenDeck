import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play, RefreshCw } from 'lucide-react';
import { api } from './api.ts';
import { useBusEvents, useLive } from './live.ts';
import type { LogEntry } from '../shared/types.ts';

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export function Logs() {
  const agents = useLive((s) => s.allAgents);
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [level, setLevel] = useState<string>('info');
  const [agentId, setAgentId] = useState('');
  const [q, setQ] = useState('');
  const [follow, setFollow] = useState(true);
  const [open, setOpen] = useState<number>();
  const box = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    const params = new URLSearchParams({ limit: '500', level, ...(agentId ? { agentId } : {}), ...(q ? { q } : {}) });
    void api<LogEntry[]>(`/logs?${params}`).then(setEntries);
  }, [level, agentId, q]);
  useEffect(load, [load]);

  useBusEvents(
    (e) => {
      if (e.type !== 'log' || !follow) return;
      const order = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
      if (order.indexOf(e.entry.level) < order.indexOf(level)) return;
      if (agentId && e.entry.agentId !== agentId) return;
      if (q && !JSON.stringify(e.entry).toLowerCase().includes(q.toLowerCase())) return;
      setEntries((list) => [...list.slice(-999), e.entry]);
    },
    [follow, level, agentId, q],
  );
  useEffect(() => {
    if (follow) box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [entries, follow]);

  const agentName = (id?: string) => agents.find((a) => a.id === id)?.name;

  return (
    <div className="page logs-page">
      <header className="page-head">
        <h1>Logs</h1>
        <div className="toolbar">
          <select aria-label="Minimum level" value={level} onChange={(e) => setLevel(e.target.value)}>
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {l}+
              </option>
            ))}
          </select>
          <select aria-label="Agent" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            <option value="">All agents</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <input aria-label="Search logs" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="small" onClick={() => setFollow(!follow)}>
            {follow ? <Pause size={12} /> : <Play size={12} />} {follow ? 'Pause' : 'Follow'}
          </button>
          <button className="small" onClick={load}>
            <RefreshCw size={12} />
          </button>
        </div>
      </header>
      <p className="muted small">Server, run, scheduler, health and connector events. Saved to data/logs/opendeck.log.</p>
      <div className="logbox live" ref={box}>
        {entries.map((e, i) => {
          const { time, level: lvl, msg, component, agentId: aid, runId, ...rest } = e;
          const extra = Object.keys(rest).length ? rest : null;
          return (
            <div key={`${time}-${i}`} className={`log log-${lvl}`}>
              <button className="log-line" onClick={() => setOpen(open === i ? undefined : i)}>
                <span className="log-time">{new Date(time).toLocaleTimeString()}</span>
                <span className="log-level">{lvl}</span>
                {component && <span className="log-comp">{component}</span>}
                {aid && <span className="log-agent">{agentName(aid) ?? aid.slice(0, 8)}</span>}
                <span className="log-msg">{msg}</span>
                {runId && (
                  <a className="log-run" href={`#/agent/${aid}/activity/${runId}`} onClick={(ev) => ev.stopPropagation()}>
                    run
                  </a>
                )}
              </button>
              {open === i && extra && <pre>{JSON.stringify(extra, null, 2)}</pre>}
            </div>
          );
        })}
        {!entries.length && <p className="muted pad">No log entries match.</p>}
      </div>
    </div>
  );
}
