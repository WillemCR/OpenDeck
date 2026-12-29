import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Hammer, XCircle } from 'lucide-react';
import { api } from './api.ts';
import { useBusEvents } from './live.ts';
import type { SettingsView } from '../shared/types.ts';
import { AccountPanel, ComposioPanel, PeoplePanel } from './Admin.tsx';
import { useMe } from './Session.tsx';

export function SettingsPage() {
  const [settings, setSettings] = useState<SettingsView>();
  const me = useMe();
  const [message, setMessage] = useState<string>();
  const [build, setBuild] = useState<string[]>([]);
  const [building, setBuilding] = useState(false);
  const [health, setHealth] = useState<{ docker: boolean; image: boolean }>();
  const buildBox = useRef<HTMLPreElement>(null);

  const load = () => {
    void api<SettingsView>('/settings').then(setSettings);
    void api<{ docker: boolean; image: boolean }>('/health').then(setHealth);
  };
  useEffect(load, []);
  useBusEvents((e) => {
    if (e.type !== 'image_build') return;
    setBuild((b) => [...b.slice(-400), e.line]);
    if (e.done) {
      setBuilding(false);
      load();
    }
  }, []);
  useEffect(() => {
    buildBox.current?.scrollTo({ top: buildBox.current.scrollHeight });
  }, [build]);

  const save = async (patch: Record<string, unknown>, done?: () => void) => {
    setMessage(undefined);
    try {
      setSettings(await api<SettingsView>('/settings', 'PUT', patch));
      done?.();
      setMessage('Saved.');
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  if (me.user.role !== 'admin')
    return (
      <div className="page settings">
        <header className="page-head">
          <h1>Account</h1>
        </header>
        <AccountPanel />
        <ComposioPanel />
      </div>
    );
  if (!settings) return <div className="page muted">Loading…</div>;
  const Check = ({ ok }: { ok: boolean }) => (ok ? <CheckCircle2 size={16} className="ok" /> : <XCircle size={16} className="bad" />);

  return (
    <div className="page settings">
      <header className="page-head">
        <h1>Settings</h1>
        {message && <span className="muted">{message}</span>}
      </header>

      <AccountPanel />
      <ComposioPanel />
      <PeoplePanel />

      <section className="panel">
        <h3>
          <Check ok={!!health?.docker} /> Docker
        </h3>
        <p className="muted small">{health?.docker ? 'Docker is running.' : 'Docker is not reachable. Start Docker Desktop, then reload this page.'}</p>
      </section>

      <section className="panel">
        <h3>
          <Check ok={settings.imageReady} /> Agent computer image
        </h3>
        <p className="muted small">
          {settings.imageName} — Ubuntu desktop, Chromium, the Codex CLI and the browser MCP server. Rebuild to pick up new versions, then use "Recreate computer"
          on each agent.
        </p>
        <button
          className="small"
          disabled={building}
          onClick={() => {
            setBuild([]);
            setBuilding(true);
            void api('/image/build', 'POST');
          }}
        >
          <Hammer size={12} /> {building ? 'Building…' : settings.imageReady ? 'Rebuild image' : 'Build image'}
        </button>
        {build.length > 0 && (
          <pre className="logbox" ref={buildBox}>
            {build.join('\n')}
          </pre>
        )}
      </section>

      <section className="panel">
        <h3>Defaults</h3>
        <div className="grid2">
          <label>
            Default model
            <input
              defaultValue={settings.defaultModel}
              placeholder="Codex default"
              onBlur={(e) => e.target.value !== settings.defaultModel && void save({ defaultModel: e.target.value })}
            />
            <small className="muted">A model on people's ChatGPT plans, e.g. gpt-5.5. Leave empty for Codex's default. Each agent can override it.</small>
          </label>
          <label>
            Run time limit (minutes)
            <input
              type="number"
              min={1}
              defaultValue={settings.maxRunMinutes}
              onBlur={(e) => Number(e.target.value) !== settings.maxRunMinutes && void save({ maxRunMinutes: Number(e.target.value) })}
            />
          </label>
          <label>
            Memory per agent computer (MB)
            <input
              type="number"
              min={1024}
              step={512}
              defaultValue={settings.agentMemoryMb}
              onBlur={(e) => Number(e.target.value) !== settings.agentMemoryMb && void save({ agentMemoryMb: Number(e.target.value) })}
            />
            <small className="muted">Applies to computers created or recreated after the change.</small>
          </label>
          <label>
            Computers running at once
            <input type="number" min={0} defaultValue={settings.maxComputers} onBlur={(e) => Number(e.target.value) !== settings.maxComputers && void save({ maxComputers: Number(e.target.value) })} />
            <small className="muted">For the whole server. When it is full, the longest-idle computer stops to make room, or the run waits. 0 means no limit.</small>
          </label>
          <label>
            Computers per person
            <input type="number" min={0} defaultValue={settings.computersPerPerson} onBlur={(e) => Number(e.target.value) !== settings.computersPerPerson && void save({ computersPerPerson: Number(e.target.value) })} />
            <small className="muted">Running at once. Admins are not limited. 0 means no limit.</small>
          </label>
          <label>
            Stop idle computers after (minutes)
            <input type="number" min={0} defaultValue={settings.idleMinutes} onBlur={(e) => Number(e.target.value) !== settings.idleMinutes && void save({ idleMinutes: Number(e.target.value) })} />
            <small className="muted">No run and no open desktop. Files and logins are kept; the next message starts it again. 0 means never.</small>
          </label>
          <label>
            CPU cores per computer
            <input type="number" min={0.25} step={0.25} defaultValue={settings.agentCpus} onBlur={(e) => Number(e.target.value) !== settings.agentCpus && void save({ agentCpus: Number(e.target.value) })} />
            <small className="muted">Applies to computers created or recreated after the change.</small>
          </label>
          <label>
            Public URL (for webhook channels)
            <input
              type="url"
              placeholder="https://opendeck.example.com"
              defaultValue={settings.publicUrl}
              onBlur={(e) => e.target.value.trim() !== settings.publicUrl && void save({ publicUrl: e.target.value.trim() })}
            />
            <small className="muted">Where people reach this OpenDeck, e.g. a Cloudflare tunnel to this port. Needed for Messenger, Instagram and outside webhook callers.</small>
          </label>
        </div>
      </section>
    </div>
  );
}
