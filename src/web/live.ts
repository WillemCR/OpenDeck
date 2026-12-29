import { useEffect, useSyncExternalStore } from 'react';
import { api, setApiWorkspace } from './api.ts';
import type { Agent, AgentStatus, BusEvent, Notification, WorkspaceSummary } from '../shared/types.ts';

/** App-wide live state, fed by the server's event stream. */
interface State {
  connected: boolean;
  /** The workspace the dashboard is showing. */
  workspaceId: string;
  workspaces: WorkspaceSummary[];
  /** Agents in every workspace. */
  allAgents: Agent[];
  /** Agents in the current workspace. */
  agents: Agent[];
  statuses: Record<string, AgentStatus>;
  notifications: Notification[];
}

const STORAGE_KEY = 'opendeck.workspace';
const stored = (() => {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
})();
setApiWorkspace(stored);

let state: State = { connected: false, workspaceId: stored, workspaces: [], allAgents: [], agents: [], statuses: {}, notifications: [] };
const listeners = new Set<() => void>();
const eventListeners = new Set<(event: BusEvent) => void>();

function set(patch: Partial<State>) {
  const next = { ...state, ...patch };
  // Fall back to the first workspace when the remembered one no longer exists.
  if (next.workspaces.length && !next.workspaces.some((w) => w.id === next.workspaceId)) next.workspaceId = next.workspaces[0].id;
  if (next.workspaceId !== state.workspaceId) remember(next.workspaceId);
  if (patch.allAgents || next.workspaceId !== state.workspaceId) next.agents = next.allAgents.filter((a) => a.workspaceId === next.workspaceId);
  state = next;
  for (const l of listeners) l();
}

function remember(id: string) {
  setApiWorkspace(id);
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Private windows may refuse storage; the choice then lasts for this tab only.
  }
}

export function useLive<T>(select: (s: State) => T): T {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => select(state),
  );
}

/** Subscribe a component to raw server events (run steps, messages, logs). */
export function useBusEvents(handler: (event: BusEvent) => void, deps: unknown[]) {
  useEffect(() => {
    eventListeners.add(handler);
    return () => {
      eventListeners.delete(handler);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** Show another workspace. Pages remount, so everything reloads for it. */
export function setWorkspace(id: string) {
  if (id !== state.workspaceId) set({ workspaceId: id });
}

export const currentWorkspace = () => state.workspaces.find((w) => w.id === state.workspaceId);

export async function refreshWorkspaces() {
  set({ workspaces: await api<WorkspaceSummary[]>('/workspaces') });
}

export async function refreshAgents() {
  const [agents, notifications, workspaces] = await Promise.all([
    api<Agent[]>('/agents'),
    api<Notification[]>('/notifications?limit=100'),
    api<WorkspaceSummary[]>('/workspaces'),
  ]);
  set({ allAgents: agents, notifications, workspaces });
  const statuses = await Promise.all(agents.map((a) => api<AgentStatus>(`/agents/${a.id}/status`).catch(() => null)));
  const map: Record<string, AgentStatus> = {};
  for (const s of statuses) if (s) map[s.agentId] = s;
  set({ statuses: map });
}

let countsTimer: ReturnType<typeof setTimeout> | undefined;
/** Agent, team and memory counts per workspace, refreshed shortly after a burst of changes. */
function refreshCountsSoon() {
  clearTimeout(countsTimer);
  countsTimer = setTimeout(() => void refreshWorkspaces().catch(() => undefined), 400);
}

function handle(event: BusEvent) {
  switch (event.type) {
    case 'agent': {
      const exists = state.allAgents.some((a) => a.id === event.agent.id);
      set({ allAgents: exists ? state.allAgents.map((a) => (a.id === event.agent.id ? event.agent : a)) : [...state.allAgents, event.agent] });
      if (!exists) refreshCountsSoon();
      break;
    }
    case 'agent_deleted':
      set({ allAgents: state.allAgents.filter((a) => a.id !== event.agentId) });
      refreshCountsSoon();
      break;
    case 'workspace': {
      const exists = state.workspaces.some((w) => w.id === event.workspace.id);
      set({
        workspaces: exists
          ? state.workspaces.map((w) => (w.id === event.workspace.id ? { ...w, ...event.workspace } : w))
          : [...state.workspaces, { ...event.workspace, agents: 0, teams: 0, memories: 0 }],
      });
      break;
    }
    case 'workspace_deleted':
      set({ workspaces: state.workspaces.filter((w) => w.id !== event.workspaceId) });
      break;
    case 'team':
    case 'team_deleted':
    case 'memory':
    case 'memory_deleted':
      refreshCountsSoon();
      break;
    case 'status':
      set({ statuses: { ...state.statuses, [event.status.agentId]: event.status } });
      break;
    case 'notification':
      set({ notifications: [event.notification, ...state.notifications].slice(0, 200) });
      notifyBrowser(event.notification);
      break;
  }
  for (const l of eventListeners) l(event);
}

function notifyBrowser(n: Notification) {
  if (document.visibilityState === 'visible' || !('Notification' in window)) return;
  if (window.Notification.permission === 'granted') new window.Notification(n.title, { body: n.body.slice(0, 200) });
}

export function markRead(ids?: string[]) {
  set({ notifications: state.notifications.map((n) => (!ids || ids.includes(n.id) ? { ...n, read: true } : n)) });
  void api('/notifications/read', 'POST', { ids });
}

let started = false;
export function startLive() {
  if (started) return;
  started = true;
  const connect = () => {
    const source = new EventSource('/api/stream');
    source.addEventListener('ready', () => {
      set({ connected: true });
      void refreshAgents();
    });
    source.addEventListener('bus', (e) => handle(JSON.parse((e as MessageEvent).data) as BusEvent));
    source.onerror = () => {
      set({ connected: false });
      source.close();
      setTimeout(connect, 2000);
    };
  };
  connect();
  void refreshAgents().catch(() => undefined);
}
