import { useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { api } from './api.ts';
import { setWorkspace, useLive } from './live.ts';
import { toggleTheme, useTheme } from './theme.ts';
import { go } from './App.tsx';
import type { Team } from '../shared/types.ts';

interface Item {
  id: string;
  label: string;
  hint: string;
  color?: string;
  /** Only shown when searching. */
  deep?: boolean;
  run: () => void;
}

/** ⌘K: jump to any agent, agent tab, team or page by typing. */
export function Palette({ onClose, onNew, onNewWorkspace }: { onClose: () => void; onNew: () => void; onNewWorkspace: () => void }) {
  const agents = useLive((s) => s.agents);
  const workspaces = useLive((s) => s.workspaces);
  const workspaceId = useLive((s) => s.workspaceId);
  const theme = useTheme();
  const [teams, setTeams] = useState<Team[]>([]);
  const [q, setQ] = useState('');
  const [index, setIndex] = useState(0);
  useEffect(() => void api<Team[]>('/teams').then(setTeams).catch(() => undefined), []);

  const items = useMemo<Item[]>(() => {
    const pages: Item[] = [
      { id: 'p-home', label: 'Overview', hint: 'Page', run: () => go('/') },
      { id: 'p-teams', label: 'Teams', hint: 'Page', run: () => go('/teams') },
      { id: 'p-memory', label: 'Memory', hint: 'Page', run: () => go('/memory') },
      { id: 'p-skills', label: 'Shared skills', hint: 'Page', run: () => go('/skills') },
      { id: 'p-logs', label: 'Logs', hint: 'Page', run: () => go('/logs') },
      { id: 'p-settings', label: 'Settings', hint: 'Page', run: () => go('/settings') },
      { id: 'p-workspaces', label: 'Workspaces', hint: 'Page', run: () => go('/workspaces') },
      { id: 'p-new', label: 'New agent', hint: 'Action', run: onNew },
      { id: 'p-new-ws', label: 'New workspace', hint: 'Action', run: onNewWorkspace },
      { id: 'p-theme', label: theme === 'light' ? 'Dark mode' : 'Light mode', hint: 'Appearance', run: toggleTheme },
    ];
    const switches: Item[] = workspaces
      .filter((w) => w.id !== workspaceId)
      .map((w) => ({
        id: `ws-${w.id}`,
        label: `Switch to ${w.name}`,
        hint: 'Workspace',
        color: w.color,
        run: () => {
          setWorkspace(w.id);
          go('/');
        },
      }));
    const tabs = ['chat', 'desktop', 'activity', 'memory', 'channels', 'schedules', 'files', 'terminal', 'setup'];
    return [
      ...agents.map((a) => ({ id: a.id, label: a.name, hint: a.role || `@${a.slug}`, color: a.color, run: () => go(`/agent/${a.id}/chat`) })),
      ...teams.map((t) => ({ id: t.id, label: t.name, hint: `Team of ${t.memberIds.length}`, run: () => go(`/teams/${t.id}`) })),
      ...switches,
      ...pages,
      ...agents.flatMap((a) => tabs.map((tab) => ({ id: `${a.id}-${tab}`, label: `${a.name} ${tab}`, hint: 'Agent tab', color: a.color, deep: true, run: () => go(`/agent/${a.id}/${tab}`) }))),
    ];
  }, [agents, teams, workspaces, workspaceId, theme, onNew, onNewWorkspace]);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = items.filter((i) => (words.length ? words.every((w) => `${i.label} ${i.hint}`.toLowerCase().includes(w)) : !i.deep)).slice(0, 12);
  const pick = (item?: Item) => {
    if (!item) return;
    item.run();
    onClose();
  };

  return (
    <div className="backdrop palette-backdrop" onClick={onClose}>
      <div className="palette" role="dialog" aria-label="Jump to" onClick={(e) => e.stopPropagation()}>
        <div className="palette-input">
          <Search size={15} />
          <input
            autoFocus
            value={q}
            placeholder="Agent, team, workspace, page or “flash desktop”"
            aria-label="Search"
            onChange={(e) => {
              setQ(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIndex((i) => Math.min(i + 1, shown.length - 1));
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIndex((i) => Math.max(i - 1, 0));
              }
              if (e.key === 'Enter') pick(shown[index]);
            }}
          />
        </div>
        <ul role="listbox">
          {shown.map((item, i) => (
            <li key={item.id} role="option" aria-selected={i === index}>
              <button className={i === index ? 'on' : ''} onMouseEnter={() => setIndex(i)} onClick={() => pick(item)}>
                {item.color ? (
                  <span className="avatar xs" style={{ background: item.color }}>
                    {item.label.slice(0, 1)}
                  </span>
                ) : (
                  <span className="avatar xs palette-glyph">{item.label.slice(0, 1)}</span>
                )}
                <span className="grow">{item.label}</span>
                <span className="faint small">{item.hint}</span>
              </button>
            </li>
          ))}
          {!shown.length && <li className="muted pad">Nothing matches.</li>}
        </ul>
      </div>
    </div>
  );
}
