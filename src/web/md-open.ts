import { useSyncExternalStore } from 'react';

/** Which Markdown file the preview pane shows, if any. Shared so chat, teams and the Files tab can all open it. */
export interface OpenDoc {
  agentId: string;
  path: string;
  /** Other places to look when `path` is not there (for a file the agent named without its folder). */
  fallbacks?: string[];
}

let current: OpenDoc | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function openMarkdown(agentId: string, path: string, fallbacks?: string[]) {
  current = { agentId, path, fallbacks };
  emit();
}

export function closeMarkdown() {
  current = null;
  emit();
}

export function useOpenDoc(): OpenDoc | null {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => current,
  );
}
