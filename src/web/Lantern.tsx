import type { CSSProperties } from 'react';
import type { AgentStatus, Run } from '../shared/types.ts';

/** What an agent is doing, as the lantern shows it. */
export type LanternState = 'working' | 'idle' | 'stopped' | 'attention' | 'unknown';

export function lanternState(s?: AgentStatus): LanternState {
  if (!s) return 'unknown';
  if (s.busy) return 'working';
  if (s.container === 'running') return s.health === 'unhealthy' ? 'attention' : 'idle';
  if (s.container === 'missing' || s.container === 'exited') return 'stopped';
  return 'attention';
}

export const STATE_WORD: Record<LanternState, string> = {
  working: 'Working',
  idle: 'Running',
  stopped: 'Stopped',
  attention: 'Needs attention',
  unknown: 'Unknown',
};

/** Every state has a distinct shape, so colour is never the only signal. */
export type GlyphKind = 'dot' | 'ring' | 'dash' | 'arc' | 'tri' | 'check' | 'cross' | 'slash' | 'pause';
export function Glyph({ kind }: { kind: GlyphKind }) {
  return <span className={`g ${kind === 'dot' ? '' : kind}`} aria-hidden="true" />;
}

const STATE_PILL: Record<LanternState, [string, GlyphKind]> = {
  working: ['ok', 'arc'],
  idle: ['idle', 'dot'],
  stopped: ['idle', 'ring'],
  attention: ['warn', 'tri'],
  unknown: ['idle', 'dash'],
};

export function StatePill({ state }: { state: LanternState }) {
  const [tone, glyph] = STATE_PILL[state];
  return (
    <span className={`lt-pill ${tone}`}>
      <Glyph kind={glyph} />
      {STATE_WORD[state]}
    </span>
  );
}

const RUN_PILL: Record<Run['status'], [string, GlyphKind, string]> = {
  queued: ['idle', 'dash', 'Queued'],
  running: ['info', 'arc', 'Running'],
  succeeded: ['ok', 'check', 'Succeeded'],
  failed: ['err', 'cross', 'Failed'],
  cancelled: ['idle', 'slash', 'Cancelled'],
  interrupted: ['idle', 'pause', 'Interrupted'],
};

export function RunPill({ status }: { status: Run['status'] }) {
  const [tone, glyph, word] = RUN_PILL[status] ?? ['idle', 'dot', status];
  return (
    <span className={`lt-pill ${tone}`}>
      <Glyph kind={glyph} />
      {word}
    </span>
  );
}

/**
 * The agent's avatar. Lit and turning while it works, a steady ring when its
 * computer is up, dark when stopped, flashing amber when it needs you.
 */
export function Lantern({
  name,
  color,
  state,
  size = 'md',
  title,
  style,
}: {
  name: string;
  color?: string;
  state?: LanternState;
  size?: 'xs' | 'sm' | 'md' | 'base' | 'lg' | 'xl';
  title?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      className={`lantern ${size}`}
      data-state={state}
      style={{ ['--agent' as string]: color ?? '#777', ...style }}
      title={title ?? (state ? `${name}: ${STATE_WORD[state]}` : name)}
      aria-hidden="true"
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
