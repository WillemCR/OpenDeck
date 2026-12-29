import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, LogOut, RefreshCw, Trash2, X, Zap } from 'lucide-react';
import { api, fmtTime } from './api.ts';
import { CallsPanel } from './CallsPanel.tsx';
import { useBusEvents } from './live.ts';
import { CHANNEL_KINDS, channelKind, voiceMode, VOICE_KINDS, type Channel, type ChannelKind, type VoiceMode } from '../shared/channels.ts';
import { VoicePicker, DEFAULT_VOICE } from './VoicePicker.tsx';
import type { Agent, SettingsView } from '../shared/types.ts';

const STATE_LABEL: Record<Channel['state'], string> = {
  starting: 'Connecting',
  connected: 'Live',
  needs_login: 'Needs sign-in',
  error: 'Problem',
  stopped: 'Off',
};

const lines = (value: string) =>
  value
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

function CopyText({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <span className="copy-text">
      <code>{value}</code>
      <button
        className="small ghost"
        aria-label="Copy"
        onClick={() => {
          void navigator.clipboard?.writeText(value);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        }}
      >
        {done ? <Check size={12} /> : <Copy size={12} />}
      </button>
    </span>
  );
}

/** Agent → Channels: instant triggers from Telegram, WhatsApp, email, Messenger, Instagram and webhooks. */
export function Channels({ agent }: { agent: Agent }) {
  const [channels, setChannels] = useState<Channel[]>();
  const [publicUrl, setPublicUrl] = useState('');
  const [error, setError] = useState<string>();
  const [kind, setKind] = useState<ChannelKind>('telegram');
  const blankForm = { name: '', config: {}, allowFrom: '', allowAll: false, autoReply: true, voice: 'mirror' as VoiceMode, voiceId: DEFAULT_VOICE };
  const [form, setForm] = useState<{ name: string; config: Record<string, string>; allowFrom: string; allowAll: boolean; autoReply: boolean; voice: VoiceMode; voiceId: string }>(blankForm);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setChannels(await api<Channel[]>(`/channels?agentId=${agent.id}`));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [agent.id]);
  useEffect(() => {
    void load();
    void api<SettingsView>('/settings').then((s) => setPublicUrl(s.publicUrl)).catch(() => undefined);
  }, [load]);
  useBusEvents(
    (event) => {
      if (event.type === 'channel' && event.channel.agentId === agent.id)
        setChannels((list) => {
          if (!list) return list;
          const i = list.findIndex((c) => c.id === event.channel.id);
          return i < 0 ? [...list, event.channel] : list.map((c) => (c.id === event.channel.id ? event.channel : c));
        });
      if (event.type === 'channel_deleted') setChannels((list) => list?.filter((c) => c.id !== event.channelId));
    },
    [agent.id],
  );

  const info = channelKind(kind);
  const base = publicUrl || window.location.origin;

  const create = async () => {
    setSaving(true);
    setError(undefined);
    try {
      await api(`/agents/${agent.id}/channels`, 'POST', {
        kind,
        name: form.name.trim() || `${info.label}`,
        config: form.config,
        allowFrom: lines(form.allowFrom),
        allowAll: form.allowAll,
        autoReply: form.autoReply,
        ...((VOICE_KINDS as readonly string[]).includes(kind) ? { voice: form.voice, voiceId: form.voiceId } : {}),
      });
      setForm(blankForm);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const act = async (fn: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="page-section channels">
      <p className="muted">
        Channels wake {agent.name} the moment a message arrives, with no schedule and no polling. OpenDeck holds the live connection, starts a run right away
        (you see “typing…” in the app), and sends {agent.name}'s reply back to the sender. Each conversation keeps its own chat here, so {agent.name}{' '}
        remembers it. {agent.name} can also set these up itself when you ask in chat.
      </p>
      {error && <p className="error">{error}</p>}
      <CallsPanel agent={agent} />

      {channels?.map((c) => {
        const k = channelKind(c.kind);
        const hookUrl = c.hookPath ? `${base}${c.hookPath}` : null;
        return (
          <section key={c.id} className="panel channel-card">
            <header className="row">
              <h3 className="grow">
                <Zap size={14} /> {c.name} <span className="muted small">· {k.label}</span>
              </h3>
              <span className={`pill state-${c.state}`}>{STATE_LABEL[c.state]}</span>
            </header>
            <p className="small">
              {c.account && <strong>{c.account} · </strong>}
              <span className={c.state === 'error' ? 'error' : 'muted'}>{c.detail}</span>
              {c.lastMessageAt && <span className="muted"> · last message {fmtTime(c.lastMessageAt)}</span>}
            </p>
            {c.qr && (
              <div className="qr">
                <img src={c.qr} alt="WhatsApp QR code" width={240} height={240} />
                <p className="small">Open WhatsApp on the phone → Settings → Linked devices → Link a device, and scan this. It refreshes by itself.</p>
              </div>
            )}
            {hookUrl && (
              <div className="small hook">
                <p>
                  {c.kind === 'webhook' ? 'POST URL' : 'Callback URL'}: <CopyText value={hookUrl} />
                </p>
                <p>
                  {c.kind === 'webhook' ? 'Key (header X-AgentDeck-Key or ?key=)' : 'Verify token'}: <CopyText value={c.config.key ?? ''} />
                </p>
                {!publicUrl && (
                  <p className="muted">
                    {c.kind === 'webhook' ? 'Callers on this Mac can use it as is.' : 'Meta must reach this URL from the internet.'} For outside services, set a
                    public URL in Settings (for example a Cloudflare tunnel to port {window.location.port || 80}).
                  </p>
                )}
                {c.kind === 'webhook' && (
                  <p className="muted">
                    Try it: <code>{`curl -X POST '${hookUrl}?wait=1' -H 'X-AgentDeck-Key: …' -H 'Content-Type: application/json' -d '{"text":"hello","from":"me"}'`}</code>
                  </p>
                )}
              </div>
            )}

            {c.pending.length > 0 && (
              <div className="pending">
                <h4>Waiting for your approval</h4>
                {c.pending.map((p) => (
                  <div key={p.id} className="row small">
                    <span className="grow">
                      <strong>{p.name}</strong> <code>{p.id}</code> · “{p.preview}” <span className="muted">{fmtTime(p.at)}</span>
                    </span>
                    <button className="small primary" onClick={() => void act(() => api(`/channels/${c.id}/allow`, 'POST', { sender: p.id }))}>
                      <Check size={12} /> Allow
                    </button>
                    <button className="small ghost" aria-label={`Ignore ${p.name}`} onClick={() => void act(() => api(`/channels/${c.id}/dismiss`, 'POST', { sender: p.id }))}>
                      <X size={12} />
                    </button>
                  </div>
                ))}
                <p className="muted small">Messages from these senders were not shown to {agent.name}. Allowed senders reach it from their next message.</p>
              </div>
            )}

            {(VOICE_KINDS as readonly string[]).includes(c.kind) && (
              <VoicePicker
                mode={voiceMode(c.config)}
                voiceId={c.config.voiceId ?? ''}
                onChange={(patch) => void act(() => api(`/channels/${c.id}`, 'PATCH', patch))}
              />
            )}
            <label className="small">
              Who can wake {agent.name} ({k.senderHint}; one per line)
              <textarea
                rows={2}
                defaultValue={c.allowFrom.join('\n')}
                disabled={c.allowAll}
                aria-label={`Allowed senders for ${c.name}`}
                onBlur={(e) => {
                  const next = lines(e.target.value);
                  if (next.join('\n') !== c.allowFrom.join('\n')) void act(() => api(`/channels/${c.id}`, 'PATCH', { allowFrom: next }));
                }}
              />
            </label>
            <div className="toolbar small">
              <label className="inline">
                <input type="checkbox" checked={c.enabled} onChange={(e) => void act(() => api(`/channels/${c.id}`, 'PATCH', { enabled: e.target.checked }))} /> On
              </label>
              <label className="inline">
                <input type="checkbox" checked={c.autoReply} onChange={(e) => void act(() => api(`/channels/${c.id}`, 'PATCH', { autoReply: e.target.checked }))} />{' '}
                Send replies automatically
              </label>
              <label className="inline" title="Anyone who finds this bot or number can wake the agent">
                <input type="checkbox" checked={c.allowAll} onChange={(e) => void act(() => api(`/channels/${c.id}`, 'PATCH', { allowAll: e.target.checked }))} />{' '}
                Anyone can write
              </label>
              <span className="grow" />
              <button className="small" onClick={() => void act(() => api(`/channels/${c.id}/restart`, 'POST'))}>
                <RefreshCw size={12} /> Reconnect
              </button>
              {c.kind === 'whatsapp' && c.state === 'connected' && (
                <button
                  className="small"
                  onClick={() => confirm('Unlink this WhatsApp device? You will need to scan a new QR code.') && void act(() => api(`/channels/${c.id}/logout`, 'POST'))}
                >
                  <LogOut size={12} /> Unlink
                </button>
              )}
              <button
                className="small ghost"
                aria-label={`Delete ${c.name}`}
                onClick={() => confirm(`Delete the channel ${c.name}?`) && void act(() => api(`/channels/${c.id}`, 'DELETE'))}
              >
                <Trash2 size={12} />
              </button>
            </div>
            {c.allowAll && <p className="small warning">Anyone can write to this channel. {agent.name} is told such senders are not you.</p>}
          </section>
        );
      })}
      {channels && !channels.length && <p className="muted">No channels yet.</p>}

      <section className="panel">
        <h3>New channel</h3>
        <div className="kind-picker" role="radiogroup" aria-label="Channel type">
          {CHANNEL_KINDS.map((k) => (
            <button
              key={k.kind}
              role="radio"
              aria-checked={kind === k.kind}
              className={`small ${kind === k.kind ? 'primary' : ''}`}
              onClick={() => {
                setKind(k.kind);
                setForm({ ...form, config: {} });
              }}
            >
              {k.label}
            </button>
          ))}
        </div>
        <p className="muted small">
          <strong>{info.transport}.</strong> {info.setup}
        </p>
        <div className="grid2">
          <label>
            Name
            <input value={form.name} placeholder={`${info.label}`} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          {info.fields.map((f) => (
            <label key={f.key}>
              {f.label}
              {f.required ? ' *' : ''}
              <input
                type={f.secret ? 'password' : 'text'}
                autoComplete="off"
                placeholder={f.placeholder}
                value={form.config[f.key] ?? ''}
                onChange={(e) => setForm({ ...form, config: { ...form.config, [f.key]: e.target.value } })}
              />
            </label>
          ))}
        </div>
        {(VOICE_KINDS as readonly string[]).includes(kind) && (
          <VoicePicker mode={form.voice} voiceId={form.voiceId} onChange={(patch) => setForm({ ...form, ...patch })} />
        )}
        <label>
          Who can wake {agent.name} ({info.senderHint}; one per line)
          <textarea rows={2} value={form.allowFrom} onChange={(e) => setForm({ ...form, allowFrom: e.target.value })} />
          <small className="muted">Leave empty and write once yourself: you will show up under “Waiting for your approval” with an Allow button.</small>
        </label>
        <div className="toolbar small">
          <label className="inline">
            <input type="checkbox" checked={form.autoReply} onChange={(e) => setForm({ ...form, autoReply: e.target.checked })} /> Send replies automatically
          </label>
          <label className="inline">
            <input type="checkbox" checked={form.allowAll} onChange={(e) => setForm({ ...form, allowAll: e.target.checked })} /> Anyone can write
          </label>
          <span className="grow" />
          <button className="primary small" disabled={saving || info.fields.some((f) => f.required && !form.config[f.key]?.trim())} onClick={() => void create()}>
            {saving ? 'Connecting…' : `Add ${info.label} channel`}
          </button>
        </div>
      </section>
    </div>
  );
}
