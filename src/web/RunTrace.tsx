import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { api, fmtDuration, fmtTime } from './api.ts';
import { useBusEvents } from './live.ts';
import { RunStatus } from './Overview.tsx';
import type { Run, RunEvent } from '../shared/types.ts';

const ICON: Record<RunEvent['type'], string> = {
  init: '◆',
  text: '✎',
  thinking: '…',
  tool_use: '▶',
  tool_result: '↳',
  result: '■',
  stderr: '!',
  status: '•',
  error: '✕',
};

function EventRow({ event }: { event: RunEvent }) {
  const [open, setOpen] = useState(false);
  const isError =
    event.type === 'error' ||
    (event.type === 'tool_result' && (event.data as { isError?: boolean } | null)?.isError) ||
    event.type === 'stderr';
  return (
    <li className={`ev ev-${event.type} ${isError ? 'ev-bad' : ''}`}>
      <button className="ev-row" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="ev-icon">{ICON[event.type]}</span>
        <span className="ev-summary">{event.summary}</span>
        <span className="ev-time">{new Date(event.createdAt).toLocaleTimeString()}</span>
        {event.data !== null && <ChevronRight size={12} className={open ? 'rot' : ''} />}
      </button>
      {open && event.data !== null && <pre className="ev-data">{JSON.stringify(event.data, null, 2)}</pre>}
    </li>
  );
}

/** Every step of one run: tools called, results, errors, cost. */
export function RunTrace({ runId, onRetry }: { runId: string; onRetry?: () => void }) {
  const [run, setRun] = useState<Run>();
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [error, setError] = useState<string>();

  useEffect(() => {
    setEvents([]);
    void api<{ run: Run; events: RunEvent[] }>(`/runs/${runId}`)
      .then((d) => {
        setRun(d.run);
        setEvents(d.events);
      })
      .catch((e) => setError(e.message));
  }, [runId]);

  useBusEvents(
    (e) => {
      if (e.type === 'run_event' && e.event.runId === runId)
        setEvents((list) => (list.some((x) => x.id === e.event.id) ? list : [...list, e.event]));
      if (e.type === 'run' && e.run.id === runId) setRun(e.run);
    },
    [runId],
  );

  if (error) return <p className="error">{error}</p>;
  if (!run) return <p className="muted pad">Loading…</p>;
  const live = run.status === 'running' || run.status === 'queued';
  return (
    <div className="trace">
      <div className="trace-head">
        <RunStatus status={run.status} />
        <span className="muted small">
          {run.trigger} · started {fmtTime(run.startedAt ?? run.createdAt)} · {fmtDuration(run.durationMs)}
          {run.numTurns !== null && ` · ${run.numTurns} turns`}
          {run.outputTokens !== null && ` · ${run.inputTokens ?? 0}/${run.outputTokens} tokens`}
          {run.costUsd !== null && ` · $${run.costUsd.toFixed(4)} API-equivalent`}
        </span>
        <span className="grow" />
        {live && (
          <button className="danger small" onClick={() => void api(`/runs/${run.id}/cancel`, 'POST')}>
            Stop
          </button>
        )}
        {!live && run.status !== 'succeeded' && (
          <button
            className="small"
            onClick={() =>
              void api(`/runs/${run.id}/retry`, 'POST').then(() => onRetry?.())
            }
          >
            Retry
          </button>
        )}
      </div>
      {run.error && <p className="error small">{run.error}</p>}
      <details className="prompt">
        <summary>Request sent to the agent</summary>
        <pre>{run.prompt}</pre>
      </details>
      <ol className="events">
        {events.map((e) => (
          <EventRow key={e.id} event={e} />
        ))}
        {live && <li className="ev muted">Working…</li>}
      </ol>
      <p className="muted small">Run id: {run.id}</p>
    </div>
  );
}
