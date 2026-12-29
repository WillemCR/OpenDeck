import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, ExternalLink, FileText, Maximize2, Minimize2, RefreshCw, X } from 'lucide-react';
import { AgentMarkdown } from './Chat.tsx';
import { closeMarkdown, useOpenDoc } from './md-open.ts';
import { fmtBytes } from './api.ts';
import { agentFileUrl, splitFrontMatter } from '../shared/files.ts';

/** Larger files are offered as a download instead of being rendered. */
const MAX_PREVIEW_BYTES = 3 * 1024 * 1024;

type Load = { state: 'loading' } | { state: 'error'; message: string } | { state: 'big'; size: number } | { state: 'ready'; text: string };

/** A side pane that shows a Markdown file from an agent's computer, formatted or raw, with copy and download. */
export function MarkdownPane() {
  const doc = useOpenDoc();
  if (!doc) return null;
  return <Pane key={`${doc.agentId}:${doc.path}`} agentId={doc.agentId} asked={doc.path} fallbacks={doc.fallbacks} />;
}

const notFound = (status: number, message: string) => status === 404 || /No such file|not found/i.test(message);

function Pane({ agentId, asked, fallbacks }: { agentId: string; asked: string; fallbacks?: string[] }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  // Where the file turned out to be (one of the fallbacks, when the agent named it without its folder).
  const [path, setPath] = useState(asked);
  const [raw, setRaw] = useState(false);
  const [wide, setWide] = useState(false);
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const name = path.split('/').pop() || path;
  const dir = path.split('/').slice(0, -1).join('/');

  const fetchDoc = useCallback(async () => {
    setLoad({ state: 'loading' });
    const tries = [asked, ...(fallbacks ?? []).filter((f) => f !== asked)];
    const name = asked.split('/').pop() || asked;
    try {
      for (const [i, candidate] of tries.entries()) {
        const res = await fetch(agentFileUrl(agentId, candidate), { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) {
          let message = `Could not open ${name} (${res.status}).`;
          try {
            const body = (await res.json()) as { error?: string };
            if (body.error) message = body.error;
          } catch {
            // not JSON
          }
          if (notFound(res.status, message) && i < tries.length - 1) continue;
          if (notFound(res.status, message)) {
            message = tries.length > 1
              ? `Could not find ${name} on the agent's computer. Looked in: ${tries.map((t) => t.split('/').slice(0, -1).join('/').replace('/home/agent', '~') || '~').join(', ')}. Find it in the Files tab, or ask the agent for its full path.`
              : `${candidate.replace('/home/agent', '~')} is not on the agent's computer. It may have been moved or deleted.`;
          } else if (/running|No such container/i.test(message)) message += ' Start the computer first.';
          setLoad({ state: 'error', message });
          return;
        }
        setPath(candidate);
        const size = Number(res.headers.get('content-length') || 0);
        if (size > MAX_PREVIEW_BYTES) {
          void res.body?.cancel();
          setLoad({ state: 'big', size });
          return;
        }
        const text = await res.text();
        setLoad(text.length > MAX_PREVIEW_BYTES ? { state: 'big', size: text.length } : { state: 'ready', text });
        return;
      }
    } catch (e) {
      setLoad({ state: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }, [agentId, asked, fallbacks]);

  useEffect(() => void fetchDoc(), [fetchDoc]);
  useEffect(() => closeButton.current?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeMarkdown();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1600);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = async () => {
    if (load.state !== 'ready') return;
    try {
      await navigator.clipboard.writeText(load.text);
      setCopied('ok');
    } catch {
      setCopied('failed');
    }
  };

  const ready = load.state === 'ready';
  const parts = ready ? splitFrontMatter(load.text) : null;

  return (
    <div className="backdrop md-pane-backdrop" onClick={closeMarkdown}>
      <aside className={`md-pane ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={`Preview of ${name}`} onClick={(e) => e.stopPropagation()}>
        <header className="md-pane-head">
          <div className="md-pane-title">
            <FileText size={16} aria-hidden />
            <div className="ellipsis">
              <strong className="ellipsis">{name}</strong>
              <code className="md-pane-path ellipsis" title={path}>{path}</code>
            </div>
          </div>
          <div className="md-pane-tools">
            <div className="segmented" role="group" aria-label="View">
              <button className={`small ${!raw ? 'active' : ''}`} aria-pressed={!raw} onClick={() => setRaw(false)}>Formatted</button>
              <button className={`small ${raw ? 'active' : ''}`} aria-pressed={raw} onClick={() => setRaw(true)}>Raw</button>
            </div>
            <button className="small" onClick={() => void copy()} disabled={!ready} title="Copy the raw Markdown">
              {copied === 'ok' ? <Check size={12} /> : <Copy size={12} />} {copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy'}
            </button>
            <a className="button small" href={agentFileUrl(agentId, path, false)} download={name} title={`Download ${name}`}>
              <Download size={12} /> Download
            </a>
            <a className="button small ghost" href={agentFileUrl(agentId, path)} target="_blank" rel="noreferrer" title="Open the raw file in a new tab" aria-label="Open the raw file in a new tab">
              <ExternalLink size={12} />
            </a>
            <button className="small ghost" onClick={() => void fetchDoc()} title="Reload from the agent's computer" aria-label="Reload">
              <RefreshCw size={12} />
            </button>
            <button className="small ghost md-pane-wide" onClick={() => setWide((w) => !w)} title={wide ? 'Narrower' : 'Wider'} aria-label={wide ? 'Narrower' : 'Wider'}>
              {wide ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            </button>
            <button ref={closeButton} className="small ghost" onClick={closeMarkdown} title="Close (Esc)" aria-label="Close preview">
              <X size={14} />
            </button>
          </div>
        </header>
        <div className="md-pane-body">
          {load.state === 'loading' && <p className="muted">Loading…</p>}
          {load.state === 'error' && <p className="error">{load.message}</p>}
          {load.state === 'big' && (
            <p className="muted">
              {name} is {fmtBytes(load.size)}, too large to preview here. Download it to read it.
            </p>
          )}
          {parts && raw && <pre className="md-raw">{load.state === 'ready' ? load.text : ''}</pre>}
          {parts && !raw && (
            <article className="md-doc">
              {parts.frontMatter && (
                <details className="md-front">
                  <summary>Front matter</summary>
                  <pre>{parts.frontMatter}</pre>
                </details>
              )}
              {parts.body.trim() ? <AgentMarkdown agentId={agentId} base={dir}>{parts.body}</AgentMarkdown> : <p className="muted">This file is empty.</p>}
            </article>
          )}
        </div>
      </aside>
    </div>
  );
}
