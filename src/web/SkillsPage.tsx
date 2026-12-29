import { useCallback, useEffect, useState } from 'react';
import { Download, Plus, Terminal, Trash2, Upload } from 'lucide-react';
import { SkillImportDialog } from './SkillImport.tsx';
import { api } from './api.ts';
import type { Skill } from '../shared/types.ts';

/** Files and scripts in a skill folder, in one line. */
export function SkillMeta({ skill }: { skill: Skill }) {
  const files = skill.files ?? [];
  if (files.length <= 1 && !skill.scripts?.length) return null;
  const others = files.filter((f) => f !== 'SKILL.md');
  return (
    <div className="skill-meta faint small">
      <span title={others.join('\n')}>
        {others.length} more file{others.length === 1 ? '' : 's'}: {others.slice(0, 4).join(', ')}
        {others.length > 4 ? ', …' : ''}
      </span>
      {!!skill.scripts?.length && (
        <span className="tag warn" title={skill.scripts.join('\n')}>
          <Terminal size={11} /> {skill.scripts.length} script{skill.scripts.length === 1 ? '' : 's'}
        </span>
      )}
    </div>
  );
}

export const SKILL_TEMPLATE = (name: string) => `---
name: ${name}
description: One sentence on when to use this skill.
---

# ${name}

Steps, rules and examples the agent should follow.
`;

/** Skills every agent can use. */
export function SkillsPage() {
  const [skills, setSkills] = useState<Skill[]>();
  const [editing, setEditing] = useState<{ name: string; content: string; isNew: boolean }>();
  const [newName, setNewName] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  const [importing, setImporting] = useState(false);

  const load = useCallback(async () => setSkills(await api<Skill[]>('/skills')), []);
  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!editing) return;
    try {
      await api(`/skills/${editing.name}`, 'PUT', { content: editing.content });
      setMessage({ ok: true, text: `Saved ${editing.name}. Agents get it on their next message.` });
      setEditing(undefined);
      await load();
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  };

  const create = () => {
    const name = newName.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!name) return;
    if (skills?.some((s) => s.name === name)) {
      setMessage({ ok: false, text: `A shared skill called ${name} already exists.` });
      return;
    }
    setEditing({ name, content: SKILL_TEMPLATE(name), isNew: true });
    setNewName('');
  };

  return (
    <div className="page">
      <header className="page-head">
        <h1>Shared skills</h1>
      </header>
      <p className="muted">
        Skills here are available to every agent, as <code>shared:&lt;name&gt;</code>. They are copied into each agent's computer before its next message. Each agent can
        still have its own skills (agent → Skills), and you can share one of those with everyone from there.
      </p>
      <div className="toolbar">
        <button className="primary small" onClick={() => setImporting(true)}>
          <Upload size={12} /> Add skills from files
        </button>
        <span className="faint small">or write one:</span>
        <input
          aria-label="New skill name"
          placeholder="new-skill-name"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && create()}
        />
        <button className="small" disabled={!newName.trim()} onClick={create}>
          <Plus size={12} /> New shared skill
        </button>
      </div>
      {message && <p className={message.ok ? 'ok small' : 'error'}>{message.text}</p>}
      {importing && (
        <SkillImportDialog
          onClose={() => setImporting(false)}
          onDone={(text) => {
            setMessage({ ok: true, text });
            void load();
          }}
        />
      )}
      {editing && (
        <div className="panel">
          <h3>
            {editing.isNew ? 'New shared skill: ' : ''}
            {editing.name}
          </h3>
          <textarea className="code" rows={20} aria-label="Skill content" value={editing.content} onChange={(e) => setEditing({ ...editing, content: e.target.value })} />
          <div className="toolbar">
            <button className="primary small" onClick={() => void save()}>
              Save
            </button>
            <button className="small" onClick={() => setEditing(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {!skills && <p className="muted">Loading…</p>}
      <ul className="list">
        {skills?.map((s) => (
          <li key={s.name} className="panel row">
            <div className="grow">
              <strong>{s.name}</strong>
              <p className="muted small">{s.description || 'No description'}</p>
              <SkillMeta skill={s} />
            </div>
            <a className="button small" href={`/api/skills/${s.name}/download`} title="Download as a .zip you can add to Codex or another agent">
              <Download size={12} />
            </a>
            <button className="small" onClick={() => setEditing({ name: s.name, content: s.content, isNew: false })}>
              Edit SKILL.md
            </button>
            <button
              className="small ghost"
              aria-label={`Delete ${s.name}`}
              onClick={async () => {
                if (!confirm(`Delete the shared skill ${s.name}? Agents lose it on their next message.`)) return;
                await api(`/skills/${s.name}`, 'DELETE');
                setMessage({ ok: true, text: `Deleted ${s.name}.` });
                await load();
              }}
            >
              <Trash2 size={12} />
            </button>
          </li>
        ))}
        {skills && !skills.length && <li className="muted">No shared skills yet. Add one from a file or folder, write one above, or share an agent's skill from its Skills tab.</li>}
      </ul>
    </div>
  );
}
