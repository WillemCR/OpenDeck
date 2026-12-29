import { useState } from 'react';
import { X } from 'lucide-react';
import { api } from './api.ts';
import { go } from './App.tsx';
import type { Agent } from '../shared/types.ts';

interface Template {
  name: string;
  role: string;
  persona: string;
  color: string;
  storyboard?: boolean;
  /** Why this template is different; shown under the cards when picked. */
  extra?: string;
}

const TEMPLATES: Template[] = [
  {
    name: 'Chief of Staff',
    role: 'Main agent: plans my day, delegates to the other agents and reports back to me',
    color: '#7c9cff',
    persona:
      'You are my chief of staff. Keep track of my goals, routines and commitments. Delegate specialist work to the other agents with send_message and combine their results. Send me short, clear updates with notify_user. Keep a running file of my priorities at ~/notes/priorities.md.',
  },
  {
    name: 'Lead Finder',
    role: 'Finds businesses that need my services, with proof and a public way to reach them',
    color: '#4fd1a5',
    persona:
      'Search the web for real businesses that clearly need what I sell. For each lead record: name, website, why they need it (with a proof link), a public contact route, and a one-line pitch idea. Save leads to ~/workspace/outbox/leads.csv and never contact anyone yourself.',
  },
  {
    name: 'Sales Agent',
    role: 'Writes and sends outreach, follows up, and books calls',
    color: '#f6ad55',
    persona:
      'Turn qualified leads into conversations. Draft personalised outreach. Ask me before sending to anyone new until I tell you otherwise. Track every contact in ~/workspace/crm.csv.',
  },
  {
    name: 'Content Manager',
    role: 'Runs my YouTube and Instagram: ideas, posts, schedule and comments',
    color: '#f687b3',
    persona:
      'Plan and publish content for my channels. Keep a content calendar in ~/workspace/calendar.md. Ask me to approve each post before it goes public until I say otherwise.',
  },
  {
    name: 'Trading Analyst',
    role: 'Watches markets and my strategy, reports signals',
    color: '#63b3ed',
    persona:
      'Monitor the markets and assets I list. Report signals and risks with sources. Never place, change or cancel a trade, and never move money; I make every trade myself.',
  },
  {
    name: 'Video Maker',
    role: 'Turns my raw footage into finished videos: scene by scene on a timeline, rendered on Higgsfield with the model each scene picks (Seedance 2.5 by default)',
    color: '#ff7a59',
    storyboard: true,
    extra:
      'Comes with the Storyboard tab: build scenes from your raw shots, trims, reference images and prompts, check the cut on a timeline, then render. It renders through Higgsfield MCP on Composio (connect it under Connectors).',
    persona: [
      'You are a video editor and director who works from real footage. The owner plans videos in the Storyboard tab: every scene has a raw shot (with the part to use), reference images and a prompt, in timeline order, plus a brief for the look of the whole video. You have full control of storyboards through your deck tools: create them, add, edit, trim, reorder and remove scenes, bring in files, and render.',
      '',
      'How you work:',
      '- Treat the raw footage as the truth: keep its framing, subject, motion and timing unless a scene prompt asks for a change. Keep faces, products, logos and text exactly as they are.',
      '- Read the storyboard (get_storyboard) before you change or render it. When the owner sends footage in chat, offer to lay it out as scenes: watch it (extract frames with ffmpeg), split it into shots, and propose scene prompts. Write the plan into the storyboard so they can review it on the timeline.',
      '- Render on Higgsfield through the Composio "higgsfield_mcp" tools with the model each scene names (Seedance 2.5 by default; video_edit for scenes with real footage, so the footage itself is edited). Prompts are concrete: subject, action, camera move, lens and framing, light, colour grade, mood, and what must stay unchanged. Pull the brief and the reference images into every scene prompt so the scenes match.',
      '- Report progress on every scene with storyboard_scene_status, so the timeline shows what is rendering, done or failed. Cut the final video with ffmpeg and report it with storyboard_final.',
      '- Generations spend the owner\'s credits: render only when asked, generate each scene once, and say how many generations you used.',
      '- Never upload the owner\'s footage to any service other than Higgsfield, and never publish anything without their approval.',
    ].join('\n'),
  },
  { name: 'Personal Assistant', role: 'Life admin: appointments, reminders, dinners, family', color: '#b794f4', persona: 'Help with personal admin. Confirm with me before booking, paying or messaging anyone.' },
];

export function NewAgentDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [persona, setPersona] = useState('');
  const [color, setColor] = useState('#7c9cff');
  const [ownComputer, setOwnComputer] = useState(true);
  const [template, setTemplate] = useState<Template | null>(null);
  /** Set from the template, then owned by the checkbox: renaming the agent never turns it off. */
  const [storyboard, setStoryboard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const create = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const agent = await api<Agent>('/agents', 'POST', { name, role, persona, color, ownComputer, storyboardEnabled: storyboard });
      onClose();
      go(storyboard ? `/agent/${agent.id}/storyboard` : `/agent/${agent.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="new-agent-title">
        <div className="dialog-head">
          <h2 id="new-agent-title">New agent</h2>
          <button className="icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <p className="muted">Start from a template or write your own. You can change everything later.</p>
        <div className="templates">
          {TEMPLATES.map((t) => (
            <button
              key={t.name}
              className={`template ${template === t ? 'selected' : ''}`}
              aria-pressed={template === t}
              onClick={() => {
                setStoryboard(!!t.storyboard);
                setName(t.name);
                setRole(t.role);
                setPersona(t.persona);
                setColor(t.color);
                setTemplate(t);
              }}
            >
              <span className="avatar" style={{ background: t.color }}>
                {t.name[0]}
              </span>
              <span>
                <strong>{t.name}</strong>
                <small>{t.role}</small>
              </span>
            </button>
          ))}
        </div>
        {template?.extra && storyboard && <p className="callout small template-extra">{template.extra}</p>}
        <label>
          Name
          <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Lead Finder" autoFocus />
        </label>
        <label>
          Role (one line)
          <input value={role} maxLength={500} onChange={(e) => setRole(e.target.value)} placeholder="What this agent is responsible for" />
        </label>
        <label>
          Instructions
          <textarea value={persona} rows={6} onChange={(e) => setPersona(e.target.value)} placeholder="How it should work, what it must never do, where to keep its notes…" />
        </label>
        <label className="inline">
          Color <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
        </label>
        <label className="inline">
          <input type="checkbox" checked={storyboard} onChange={(e) => setStoryboard(e.target.checked)} /> Storyboard tab
          <small className="muted">plan and render videos scene by scene on a timeline</small>
        </label>
        <fieldset className="computer-choice">
          <legend>Computer</legend>
          <label className={`choice ${ownComputer ? 'on' : ''}`}>
            <input type="radio" name="computer" checked={ownComputer} onChange={() => setOwnComputer(true)} />
            <span>
              <strong>Its own computer</strong>
              <small>A private Linux desktop with its own files, tools and browser logins. Uses its own share of memory while on.</small>
            </span>
          </label>
          <label className={`choice ${!ownComputer ? 'on' : ''}`}>
            <input type="radio" name="computer" checked={!ownComputer} onChange={() => setOwnComputer(false)} />
            <span>
              <strong>Shared computer</strong>
              <small>Shares one computer with the other agents in this workspace that have none of their own. Lighter; files and installed tools are shared. This cannot be changed later.</small>
            </span>
          </label>
        </fieldset>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!name.trim() || busy} onClick={() => void create()}>
            {busy ? 'Creating…' : 'Create agent'}
          </button>
        </div>
      </div>
    </div>
  );
}
