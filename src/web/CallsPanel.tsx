import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Pause, Phone, PhoneOff, Play, RefreshCw } from 'lucide-react';
import { api } from './api.ts';
import type { Agent } from '../shared/types.ts';

interface CallState {
  enabled: boolean;
  voice?: string | null;
  linked?: boolean;
  state?: string;
  error?: string;
}
interface Voice {
  id: string;
  name: string;
  description: string;
}
interface Turn {
  who: 'agent' | 'them';
  text: string;
  interrupted?: boolean;
}
interface Live {
  state: 'dialing' | 'connected' | 'ended';
  turns: Turn[];
  startedAt: number;
  connectedAt?: number;
  summary?: string;
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Agent → Channels: WhatsApp voice calls from WhatsApp Web on the agent's own computer. */
export function CallsPanel({ agent }: { agent: Agent }) {
  const [state, setState] = useState<CallState>();
  const [checking, setChecking] = useState(false);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [playing, setPlaying] = useState<string | null>(null);
  const player = useRef<HTMLAudioElement | null>(null);

  const [to, setTo] = useState('');
  const [mode, setMode] = useState<'conversation' | 'message'>('conversation');
  const [goal, setGoal] = useState('');
  const [facts, setFacts] = useState('');
  const [showFacts, setShowFacts] = useState(false);
  const [calling, setCalling] = useState(false);
  const [live, setLive] = useState<Live | null>(null);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string; recording?: string | null }>();
  const [now, setNow] = useState(Date.now());

  const check = async () => {
    setChecking(true);
    try {
      setState(await api<CallState>(`/agents/${agent.id}/calls?check=1`));
    } finally {
      setChecking(false);
    }
  };
  useEffect(() => {
    void api<CallState>(`/agents/${agent.id}/calls`).then((s) => {
      setState(s);
      if (s.enabled) void check();
    });
    void api<{ voices: Voice[] }>('/voices').then((r) => setVoices(r.voices)).catch(() => undefined);
    return () => player.current?.pause();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id]);
  useEffect(() => {
    if (state?.state !== 'linking') return;
    const t = setTimeout(() => void check(), 4000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  useEffect(() => {
    if (!calling) return;
    const t = setInterval(() => {
      setNow(Date.now());
      if (mode === 'conversation') void api<Live | null>(`/agents/${agent.id}/calls/live`).then((l) => l && setLive(l)).catch(() => undefined);
    }, 700);
    return () => clearInterval(t);
  }, [calling, mode, agent.id]);

  const update = async (patch: { enabled?: boolean; voice?: string }) => {
    const next = await api<CallState>(`/agents/${agent.id}/calls`, 'PATCH', patch);
    setState((s) => ({ ...s, ...next }));
    if (patch.enabled) void check();
  };
  const link = async () => setState({ ...state!, ...(await api<CallState>(`/agents/${agent.id}/calls/link`, 'POST')) });

  const listen = (id: string) => {
    player.current?.pause();
    if (playing === id) return setPlaying(null);
    const audio = new Audio(`/api/voices/${id}/sample`);
    player.current = audio;
    audio.onended = () => setPlaying(null);
    setPlaying(id);
    void audio.play().catch(() => setPlaying(null));
  };

  const call = async () => {
    setCalling(true);
    setOutcome(undefined);
    setLive({ state: 'dialing', turns: [], startedAt: Date.now() });
    try {
      if (mode === 'conversation') {
        const r = await api<{ report: string; turns: Turn[]; summary: string; answered: boolean }>(`/agents/${agent.id}/calls/converse`, 'POST', {
          to,
          goal,
          context: facts.trim() || undefined,
          maxMinutes: 5,
        });
        setLive((l) => ({ ...(l ?? { startedAt: Date.now() }), state: 'ended', turns: r.turns, summary: r.summary }));
        setOutcome({ ok: true, text: r.answered ? '' : 'No answer.' });
      } else {
        const r = await api<{ summary: string; recording: string | null }>(`/agents/${agent.id}/calls/test`, 'POST', { to, message: goal });
        setLive(null);
        setOutcome({ ok: true, text: r.summary, recording: r.recording });
      }
    } catch (e) {
      setLive(null);
      setOutcome({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setCalling(false);
    }
  };

  if (!state) return null;
  const voice = state.voice || 'af_heart';
  const linkState = state.state === 'linking' ? 'linking' : state.linked ? 'linked' : state.linked === false ? 'unlinked' : 'unknown';
  const canCall = state.linked && !calling && to.replace(/\D/g, '').length >= 7 && goal.trim().length >= 3;

  return (
    <section className={`panel wa-calls ${state.enabled ? 'on' : ''}`}>
      <header className="wa-head">
        <div>
          <h3>
            <Phone size={15} /> WhatsApp calls <span className="pill">beta</span>
          </h3>
          <p className="muted small">
            {agent.name} calls people from its own WhatsApp, talks with them in its voice, and tells you how it went.
          </p>
        </div>
        <label className="switch" title={state.enabled ? 'Turn off' : 'Turn on'}>
          <input type="checkbox" checked={state.enabled} onChange={(e) => void update({ enabled: e.target.checked })} aria-label="Allow WhatsApp calls" />
          <span />
        </label>
      </header>

      {state.enabled && (
        <>
          <ol className="wa-steps">
            <li>
              <span className="wa-num">1</span>
              <div className="wa-step-body">
                <strong>WhatsApp</strong>
                <span className={`wa-status ${linkState}`}>
                  <i />
                  {linkState === 'linked'
                    ? 'Linked'
                    : linkState === 'linking'
                      ? 'Waiting for the QR scan'
                      : linkState === 'unlinked'
                        ? state.state === 'outdated'
                          ? 'Needs a newer computer'
                          : state.state === 'error'
                            ? 'Could not check'
                            : 'Not linked'
                        : 'Checking…'}
                </span>
                {linkState === 'linking' && (
                  <p className="small wa-hint">
                    On your phone: WhatsApp → Settings → Linked devices → Link a device, then scan the code on {agent.name}'s{' '}
                    <a href={`#/agent/${agent.id}/desktop`}>
                      desktop <ExternalLink size={11} />
                    </a>
                    .
                  </p>
                )}
                {(state.state === 'error' || state.state === 'outdated') && state.error && <p className="error small">{state.error}</p>}
              </div>
              <div className="wa-actions">
                <button className="small ghost icon-only" title="Check again" aria-label="Check again" disabled={checking || linkState === 'linking'} onClick={() => void check()}>
                  <RefreshCw size={13} className={checking ? 'spin' : ''} />
                </button>
                {linkState !== 'linking' && state.state !== 'outdated' && (
                  <button className={`small ${linkState === 'linked' ? '' : 'primary'}`} onClick={() => void link()}>
                    {linkState === 'linked' ? 'Relink' : 'Link WhatsApp'}
                  </button>
                )}
              </div>
            </li>
            <li>
              <span className="wa-num">2</span>
              <div className="wa-step-body">
                <strong>Voice</strong>
                <span className="muted small">How {agent.name} sounds on calls, in English. Other languages use a matching voice.</span>
              </div>
              <div className="wa-actions">
                <select aria-label="Call voice" value={voice} onChange={(e) => void update({ voice: e.target.value })}>
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}: {v.description}
                    </option>
                  ))}
                </select>
                <button className="small ghost icon-only" aria-label={playing === voice ? 'Stop sample' : 'Listen'} title={playing === voice ? 'Stop' : 'Listen'} onClick={() => listen(voice)}>
                  {playing === voice ? <Pause size={13} /> : <Play size={13} />}
                </button>
              </div>
            </li>
            <li className="wa-try">
              <span className="wa-num">3</span>
              <div className="wa-step-body">
                <div className="wa-try-head">
                  <strong>Make a call</strong>
                  <div className="seg" role="radiogroup" aria-label="Call type">
                    <button role="radio" aria-checked={mode === 'conversation'} className={mode === 'conversation' ? 'on' : ''} onClick={() => setMode('conversation')}>
                      Conversation
                    </button>
                    <button role="radio" aria-checked={mode === 'message'} className={mode === 'message' ? 'on' : ''} onClick={() => setMode('message')}>
                      One message
                    </button>
                  </div>
                </div>
                <input className="wa-number" inputMode="tel" aria-label="Phone number" placeholder="Phone number, e.g. +974 5555 1234" value={to} onChange={(e) => setTo(e.target.value)} />
                <textarea
                  rows={2}
                  aria-label={mode === 'conversation' ? 'What the call should achieve' : 'What to say'}
                  placeholder={
                    mode === 'conversation'
                      ? 'What should the call achieve? e.g. Confirm Thursday at 3 pm with Sara; if that does not work, offer Friday morning.'
                      : 'What to say when they pick up. The answer is recorded and written down for you.'
                  }
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                />
                {mode === 'conversation' &&
                  (showFacts ? (
                    <textarea rows={2} aria-label="Details the call may use" placeholder="Details it may use: names, dates, options, what it must not agree to." value={facts} onChange={(e) => setFacts(e.target.value)} />
                  ) : (
                    <button className="link small wa-add" onClick={() => setShowFacts(true)}>
                      + Add details it may use
                    </button>
                  ))}
                <div className="wa-call-row">
                  {!state.linked && <span className="muted small">Link WhatsApp first.</span>}
                  <button className="primary wa-call" disabled={!canCall} onClick={() => void call()}>
                    <Phone size={14} /> {calling ? 'On the call…' : 'Call'}
                  </button>
                </div>
              </div>
            </li>
          </ol>

          {live && (
            <div className={`wa-live ${live.state}`}>
              <div className="wa-live-head">
                <span className="wa-live-state">
                  <i />
                  {live.state === 'dialing' ? 'Ringing…' : live.state === 'connected' ? 'Connected' : 'Call ended'}
                  {live.state === 'connected' && live.connectedAt && <span className="wa-clock">{clock(now - live.connectedAt)}</span>}
                </span>
                {calling && mode === 'conversation' && (
                  <button className="small danger" onClick={() => void api(`/agents/${agent.id}/calls/hangup`, 'POST')}>
                    <PhoneOff size={13} /> Hang up
                  </button>
                )}
              </div>
              {live.turns.length > 0 && (
                <div className="wa-bubbles">
                  {live.turns.map((t, i) => (
                    <div key={i} className={`wa-bubble ${t.who}`}>
                      <span className="wa-who">{t.who === 'agent' ? agent.name : 'Them'}</span>
                      {t.text}
                      {t.interrupted && <span className="wa-cut"> · interrupted</span>}
                    </div>
                  ))}
                </div>
              )}
              {live.summary && (
                <p className="wa-summary">
                  <strong>Summary</strong> {live.summary}
                </p>
              )}
            </div>
          )}
          {outcome?.text && <p className={outcome.ok ? 'small wa-outcome' : 'error'}>{outcome.text}</p>}
          {outcome?.recording && <audio controls src={`/api/agents/${agent.id}/files/download?inline=1&path=${encodeURIComponent(outcome.recording)}`} />}

          <p className="faint small wa-note">Calls come from the WhatsApp number you link. Use a spare number and only call people who expect it: WhatsApp may block numbers that place automated calls.</p>
        </>
      )}
    </section>
  );
}
