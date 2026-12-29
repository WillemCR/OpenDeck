import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, ImageIcon, XCircle } from 'lucide-react';
import { api } from './api.ts';
import type { ImageGenStatus } from '../shared/types.ts';

/** Settings → Image generation: sign in with ChatGPT (Codex device code) and try it out. */
export function ImageGenSection() {
  const [status, setStatus] = useState<ImageGenStatus>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [prompt, setPrompt] = useState('A cozy isometric illustration of a tiny robot team working at a desk, soft pastel colors');
  const [result, setResult] = useState<{ image: string; seconds: number }>();

  const load = useCallback(async () => {
    try {
      setStatus(await api<ImageGenStatus>('/imagegen'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // While a sign-in is waiting for approval, check every few seconds so the page updates by itself.
  useEffect(() => {
    if (!status?.login) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [status?.login, load]);

  const act = async (label: string, fn: () => Promise<ImageGenStatus | void>) => {
    setBusy(label);
    setError(undefined);
    try {
      const next = await fn();
      if (next) setStatus(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void load();
    } finally {
      setBusy(undefined);
    }
  };

  const test = () =>
    act('test', async () => {
      setResult(undefined);
      setResult(await api<{ image: string; seconds: number }>('/imagegen/test', 'POST', { prompt }));
    });

  const ok = !!status?.signedIn;
  return (
    <section className="panel imagegen">
      <h3>
        {ok ? <CheckCircle2 size={16} className="ok" /> : <XCircle size={16} className="bad" />} Image generation with ChatGPT (optional)
      </h3>
      <p className="muted small">
        Agents get a <code>generate_image</code> tool that uses your ChatGPT plan's image model through the Codex CLI. Images land in the agent's outbox and show in
        the chat. The sign-in stays in one dedicated AgentDeck computer and is never copied into agents.
      </p>
      {!status && <p className="muted small">Checking…</p>}
      {status && !status.available && (
        <p className="error">
          The image generation computer is not ready: {status.error ?? 'unknown error'}
        </p>
      )}
      {status?.available && ok && (
        <p className="small">
          Signed in{status.account ? ` as ${status.account}` : ''}.{status.busy ? ` ${status.busy} image${status.busy > 1 ? 's' : ''} in progress.` : ''}
        </p>
      )}
      {status?.login && (
        <div className="login-steps">
          <p className="small">
            1. Open{' '}
            <a href={status.login.url} target="_blank" rel="noreferrer">
              {status.login.url} <ExternalLink size={12} />
            </a>{' '}
            and sign in to ChatGPT.
          </p>
          <p className="small">
            2. Enter this code: <code className="device-code">{status.login.code}</code>
          </p>
          <p className="muted small">This page updates when you approve it. The code expires in 15 minutes.</p>
          <p className="muted small">
            If ChatGPT says to enable device code sign-in: open{' '}
            <a href="https://chatgpt.com/#settings/Security" target="_blank" rel="noreferrer">
              ChatGPT → Settings → Security
            </a>
            , turn on device code sign-in for Codex, then cancel here and start again.
          </p>
        </div>
      )}
      <div className="toolbar">
        {status?.available && !ok && !status.login && (
          <button className="primary small" disabled={!!busy} onClick={() => void act('login', () => api<ImageGenStatus>('/imagegen/login', 'POST'))}>
            {busy === 'login' ? 'Starting…' : 'Sign in with ChatGPT'}
          </button>
        )}
        {status?.login && (
          <button className="small" disabled={!!busy} onClick={() => void act('cancel', () => api<ImageGenStatus>('/imagegen/cancel', 'POST'))}>
            Cancel sign-in
          </button>
        )}
        {ok && (
          <button className="small ghost" disabled={!!busy} onClick={() => void act('logout', () => api<ImageGenStatus>('/imagegen/logout', 'POST'))}>
            {busy === 'logout' ? 'Signing out…' : 'Sign out'}
          </button>
        )}
      </div>
      {(error || (status?.available && status.error)) && <p className="error">{error ?? status?.error}</p>}
      {ok && (
        <div className="imagegen-test">
          <label className="small">
            Try it
            <textarea rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </label>
          <div className="toolbar">
            <button className="small" disabled={!!busy || prompt.trim().length < 3} onClick={() => void test()}>
              <ImageIcon size={12} /> {busy === 'test' ? 'Generating… (30s to a few minutes)' : 'Generate test image'}
            </button>
            {result && <span className="muted small">Made in {result.seconds}s</span>}
          </div>
          {result && <img className="imagegen-result" src={result.image} alt="Test result" />}
        </div>
      )}
    </section>
  );
}
