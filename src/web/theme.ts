import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';
const KEY = 'opendeck.theme';
const listeners = new Set<() => void>();

/** Light unless this browser chose dark. index.html applies it before the first paint. */
function read(): Theme {
  try {
    return localStorage.getItem(KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

let theme: Theme = read();

export function setTheme(next: Theme) {
  theme = next;
  document.documentElement.dataset.theme = next;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', next);
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // Storage can be blocked; the choice then lasts until the tab closes.
  }
  for (const l of listeners) l();
}

export const toggleTheme = () => setTheme(theme === 'light' ? 'dark' : 'light');

export function useTheme(): Theme {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => theme,
  );
}
