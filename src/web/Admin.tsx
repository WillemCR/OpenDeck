import { Fragment, useEffect, useState } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import { LogOut } from 'lucide-react';
import { api, fmtTime } from './api.ts';
import { signOut, useMe } from './Session.tsx';
import type { AdminFeedback, AdminView } from '../shared/types.ts';
import { FeedbackAnswers } from './Feedback.tsx';
import { FEEDBACK_AFTER_DAYS } from '../shared/feedback.ts';

interface ComposioView {
  set: boolean;
  hint: string | null;
  mode: 'connect' | 'project' | null;
}

/** The person's own Composio key: their agents' route to Gmail, Calendar, Slack and 250+ apps. */
export function ComposioPanel() {
  const [view, setView] = useState<ComposioView>();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string }>();
  useEffect(() => void api<ComposioView>('/account/composio').then(setView), []);
  const save = async (value: string | null) => {
    setBusy(true);
    setNote(undefined);
    try {
      const next = await api<ComposioView>('/account/composio', 'PUT', { key: value });
      setView(next);
      setKey('');
      setNote({ ok: true, text: value ? 'Key checked with Composio and saved.' : 'Key removed.' });
    } catch (e) {
      setNote({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel">
      <h3>
        {view?.set ? <CheckCircle2 size={16} className="ok" /> : <XCircle size={16} className="bad" />} Composio API key (optional)
      </h3>
      <p className="muted small">
        Lets your agents use Gmail, Calendar, Instagram, YouTube, Slack and 250+ other apps. Your key is yours alone: it is stored encrypted and only your agents use it.
      </p>
      <ul className="muted small">
        <li>
          <b>Connect key</b> (starts with <code>ck_</code>): composio.dev → Connect → Settings → Sessions &amp; API Key. All your agents share your connected accounts.
        </li>
        <li>
          <b>Project key</b> (starts with <code>ak_</code>): Composio developer dashboard → your project → Settings → API keys. Each of your agents gets its own accounts.
        </li>
      </ul>
      {view?.set && (
        <p className="small">
          Current: {view.hint} · {view.mode === 'connect' ? 'Connect key' : 'project key'}
        </p>
      )}
      <div className="toolbar">
        <input type="password" autoComplete="off" aria-label="Composio API key" placeholder="ck_… or ak_…" value={key} onChange={(e) => setKey(e.target.value)} />
        <button className="primary small" disabled={!key.trim() || busy} onClick={() => void save(key)}>
          {busy ? 'Checking…' : 'Save key'}
        </button>
        {view?.set && (
          <button className="small ghost" disabled={busy} onClick={() => void save(null)}>
            Remove
          </button>
        )}
      </div>
      {note && <p className={note.ok ? 'ok small' : 'error'}>{note.text}</p>}
    </section>
  );
}

/** The signed-in person's own account. */
export function AccountPanel() {
  const me = useMe();
  return (
    <section className="panel">
      <h3>Your account</h3>
      <p className="small">
        {me.user.name || me.user.email}
        {me.user.name && me.user.email && <span className="muted"> · {me.user.email}</span>}
      </p>
      <p className="muted small">
        Signed in with OpenAI{me.user.plan ? ` (ChatGPT ${me.user.plan})` : ''}. Your agents run Codex on your own ChatGPT plan, so their work counts toward your plan's
        limits. {me.agentLimit ? `You can have up to ${me.agentLimit} agents (${me.agentCount} now).` : `${me.agentCount} agents.`}
      </p>
      <button className="small" onClick={() => void signOut()}>
        <LogOut size={12} /> Sign out
      </button>
    </section>
  );
}

const MODES: Array<[AdminView['signupMode'], string]> = [
  ['open', 'Anyone with an OpenAI account can sign up'],
  ['approval', 'New people wait for an admin to approve them'],
  ['closed', 'No new sign-ups'],
];

/** Admins: who can sign in, how many agents each person gets, and the people on this OpenDeck. */
export function PeoplePanel() {
  const me = useMe();
  const [view, setView] = useState<AdminView>();
  const [error, setError] = useState<string>();
  const [feedback, setFeedback] = useState<Map<string, AdminFeedback>>(new Map());
  const [reading, setReading] = useState<string | null>(null);
  const load = () => {
    void api<AdminView>('/admin').then(setView, (e) => setError(String(e.message ?? e)));
    void api<AdminFeedback[]>('/admin/feedback').then((list) => setFeedback(new Map(list.map((f) => [f.userId, f]))), () => undefined);
  };
  useEffect(load, []);
  const act = async (path: string, method: string, body?: unknown) => {
    setError(undefined);
    try {
      setView(await api<AdminView>(path, method, body));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  if (!view) return <section className="panel muted small">{error ?? 'Loading people…'}</section>;
  const waiting = view.users.filter((u) => u.status === 'pending').length;
  const sent = [...feedback.values()].filter((f) => f.status === 'submitted');
  const scores = sent.map((f) => f.answers.items.overall?.rating).filter((n): n is number => n != null);
  const avg = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1) : null;
  return (
    <section className="panel people">
      <h3>
        People{waiting > 0 && <span className="pill warn">{waiting} waiting</span>}
        {sent.length > 0 && <span className="pill">{sent.length} feedback sent</span>}
        {avg && <span className="pill ok">helping {avg} of 5</span>}
      </h3>
      <div className="grid2">
        <label>
          Sign-ups
          <select value={view.signupMode} onChange={(e) => void act('/admin/policy', 'PUT', { signupMode: e.target.value })}>
            {MODES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Agents per person
          <input
            type="number"
            min={0}
            max={100}
            defaultValue={view.agentLimit}
            onBlur={(e) => Number(e.target.value) !== view.agentLimit && void act('/admin/policy', 'PUT', { agentLimit: Number(e.target.value) })}
          />
          <small className="muted">0 means no limit. Admins have no limit. Every agent computer runs on this Mac.</small>
        </label>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Person</th>
              <th>Plan</th>
              <th>Agents</th>
              <th>Last seen</th>
              <th>Status</th>
              <th>Feedback</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {view.users.map((u) => {
              const f = feedback.get(u.id);
              const rating = f?.answers.items.overall?.rating;
              return (
              <Fragment key={u.id}>
              <tr>
                <td>
                  {u.name || u.email || 'Unnamed'}
                  {u.name && u.email && <div className="muted small">{u.email}</div>}
                  {u.role === 'admin' && <span className="pill">admin</span>}
                  {u.id === me.user.id && <span className="pill">you</span>}
                </td>
                <td className="muted">{u.plan || '—'}</td>
                <td>{u.agents}</td>
                <td className="muted">{fmtTime(u.lastSeenAt)}</td>
                <td>
                  <span className={`pill ${u.status === 'active' ? 'ok' : u.status === 'pending' ? 'warn' : 'bad'}`}>{u.status === 'pending' ? 'waiting' : u.status}</span>
                </td>
                <td>
                  {f ? (
                    <button className={`small ${reading === u.id ? '' : 'ghost'} people-fb`} aria-expanded={reading === u.id} onClick={() => setReading(reading === u.id ? null : u.id)}>
                      <span className={`pill ${f.status === 'submitted' ? 'ok' : 'warn'}`}>{f.status === 'submitted' ? 'sent' : 'draft'}</span>
                      {rating ? `${rating}/5` : ''} {reading === u.id ? 'Hide' : 'Read'}
                    </button>
                  ) : u.status === 'active' && u.role !== 'admin' ? (
                    <span className="muted small" title={`Asked after ${FEEDBACK_AFTER_DAYS} active days`}>
                      {u.activeDays >= FEEDBACK_AFTER_DAYS ? 'asked, no answers yet' : `day ${u.activeDays} of ${FEEDBACK_AFTER_DAYS}`}
                    </span>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td>
                  {u.id !== me.user.id && (
                    <div className="people-actions">
                      {u.status !== 'active' && (
                        <button className="small primary" onClick={() => void act(`/admin/users/${u.id}`, 'PATCH', { status: 'active' })}>
                          Approve
                        </button>
                      )}
                      {u.status === 'active' && (
                        <button className="small" onClick={() => void act(`/admin/users/${u.id}`, 'PATCH', { status: 'disabled' })}>
                          Disable
                        </button>
                      )}
                      <button className="small ghost" onClick={() => void act(`/admin/users/${u.id}`, 'PATCH', { role: u.role === 'admin' ? 'user' : 'admin' })}>
                        {u.role === 'admin' ? 'Remove admin' : 'Make admin'}
                      </button>
                      <button
                        className="small ghost danger"
                        onClick={() => {
                          if (confirm(`Remove ${u.email || 'this person'}? Their agents, computers and files are deleted. This cannot be undone.`))
                            void act(`/admin/users/${u.id}`, 'DELETE');
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </td>
              </tr>
              {f && reading === u.id && (
                <tr className="people-feedback">
                  <td colSpan={7}>
                    <FeedbackAnswers entry={f} />
                  </td>
                </tr>
              )}
              </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
