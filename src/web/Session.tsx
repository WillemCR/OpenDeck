import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, ExternalLink, LogOut, RefreshCw } from 'lucide-react';
import { api } from './api.ts';
import type { Me } from '../shared/types.ts';

const MeContext = createContext<Me | null>(null);
/** The signed-in person. Only used below the session gate, so it is always set there. */
export const useMe = () => useContext(MeContext)!;

export async function signOut() {
  await api('/auth/logout', 'POST').catch(() => undefined);
  location.href = '/';
}

type Loaded = { state: 'loading' } | { state: 'signed-out' } | { state: 'pending' } | { state: 'in'; me: Me };

/** Shows the sign-in page until the person has continued with OpenAI, then the dashboard. */
export function SessionGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Loaded>({ state: 'loading' });
  const load = async () => {
    const response = await fetch('/api/auth/me');
    if (response.status === 401) return setSession({ state: 'signed-out' });
    const data = (await response.json()) as Me & { signedIn: boolean };
    if (data.user.status === 'pending') return setSession({ state: 'pending' });
    setSession({ state: 'in', me: data });
  };
  useEffect(() => {
    void load().catch(() => setSession({ state: 'signed-out' }));
  }, []);
  if (session.state === 'loading') return <div className="signin" aria-busy="true" />;
  if (session.state === 'signed-out') return <SignIn onDone={() => void load()} />;
  if (session.state === 'pending') return <Pending onCheck={() => void load()} />;
  return <MeContext.Provider value={session.me}>{children}</MeContext.Provider>;
}

function Mark() {
  return (
    <svg className="signin-mark" viewBox="0 0 24 24" aria-hidden="true">
      <ellipse cx="12" cy="12" rx="10.5" ry="5" fill="none" style={{ stroke: 'var(--accent)' }} strokeWidth="0.9" transform="rotate(-24 12 12)" />
      <circle cx="12" cy="12" r="3.6" style={{ fill: 'var(--text)' }} />
      <circle className="signin-moon" cx="21" cy="8.2" r="1.9" style={{ fill: 'var(--plasma)' }} />
    </svg>
  );
}

interface Login {
  id: string;
  url: string;
  code: string;
  expiresAt: number;
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [login, setLogin] = useState<Login>();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const start = async () => {
    setError(undefined);
    setStarting(true);
    try {
      setLogin(await api<Login>('/auth/login', 'POST'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  useEffect(() => {
    if (!login) return;
    let stopped = false;
    const poll = async () => {
      try {
        const state = await api<{ state: string; error?: string }>(`/auth/login/${login.id}`);
        if (stopped) return;
        if (state.state === 'done') return onDone();
        if (state.state !== 'pending') {
          setLogin(undefined);
          setError(state.error ?? 'The sign-in did not finish. Start again.');
          return;
        }
      } catch {
        /* keep polling through brief network trouble */
      }
      timer.current = setTimeout(() => void poll(), 2000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer.current);
    };
  }, [login, onDone]);

  const cancel = () => {
    if (login) void api(`/auth/login/${login.id}/cancel`, 'POST').catch(() => undefined);
    setLogin(undefined);
  };

  return (
    <div className="signin">
      <main className="signin-card">
        <Mark />
        <h1 className="signin-name">OpenDeck</h1>
        {!login ? (
          <>
            <p className="signin-lede">Autonomous agents, each with a computer of its own, running on your ChatGPT plan.</p>
            <button className="primary signin-go" disabled={starting} onClick={() => void start()}>
              {starting ? 'Preparing your sign-in code…' : 'Continue with OpenAI'}
            </button>
            {error && (
              <p className="error signin-error" role="alert">
                {error}
              </p>
            )}
            <p className="signin-fine">You sign in on OpenAI's own page. OpenDeck never sees your password; it keeps your ChatGPT sign-in encrypted and uses it only to run your agents.</p>
          </>
        ) : (
          <>
            <p className="signin-lede">Enter this code on OpenAI's sign-in page.</p>
            <button
              className="signin-code"
              title="Copy code"
              onClick={() => {
                void navigator.clipboard?.writeText(login.code).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
            >
              <span>{login.code}</span>
              <small>
                <Copy size={12} /> {copied ? 'Copied' : 'Copy'}
              </small>
            </button>
            <ol className="signin-steps">
              <li>
                Open{' '}
                <a href={login.url} target="_blank" rel="noreferrer">
                  OpenAI's device sign-in <ExternalLink size={12} />
                </a>{' '}
                and sign in with your ChatGPT account.
              </li>
              <li>Enter the code above and approve.</li>
              <li>Come back here. This page continues by itself.</li>
            </ol>
            <p className="signin-wait">
              <RefreshCw size={13} className="spin" /> Waiting for OpenAI…
            </p>
            <p className="signin-fine">
              If OpenAI says device codes are off, turn on "Device code authorization for Codex" in ChatGPT → Settings → Security, then start again.
            </p>
            <button className="link" onClick={cancel}>
              Start over
            </button>
          </>
        )}
      </main>
    </div>
  );
}

function Pending({ onCheck }: { onCheck: () => void }) {
  return (
    <div className="signin">
      <main className="signin-card">
        <Mark />
        <h1 className="signin-name">OpenDeck</h1>
        <p className="signin-lede">You're signed in. An admin needs to approve your account before you can create agents.</p>
        <div className="signin-row">
          <button className="primary" onClick={onCheck}>
            Check again
          </button>
          <button onClick={() => void signOut()}>
            <LogOut size={14} /> Sign out
          </button>
        </div>
      </main>
    </div>
  );
}
