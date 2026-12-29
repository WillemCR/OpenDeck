import type { Store } from './db.ts';
import type { FeedbackAnswers, FeedbackEntry, FeedbackItemAnswer, FeedbackQuestion, FeedbackState } from '../shared/types.ts';

import { FEEDBACK_AFTER_DAYS } from '../shared/feedback.ts';

export { FEEDBACK_AFTER_DAYS };
/** If they close it without sending, it asks once more after this many further active days. */
export const FEEDBACK_REMIND_AFTER_DAYS = 2;

type Row = Record<string, unknown>;

export const EMPTY_ANSWERS: FeedbackAnswers = { items: {}, contactOk: false };

function parseAnswers(text: unknown): FeedbackAnswers {
  try {
    const raw = JSON.parse(String(text)) as Partial<FeedbackAnswers>;
    return { items: raw.items && typeof raw.items === 'object' ? raw.items : {}, contactOk: !!raw.contactOk };
  } catch {
    return { ...EMPTY_ANSWERS, items: {} };
  }
}

function parseQuestions(text: unknown): FeedbackQuestion[] {
  try {
    const raw = JSON.parse(String(text ?? '[]'));
    return Array.isArray(raw) ? (raw as FeedbackQuestion[]) : [];
  } catch {
    return [];
  }
}

const oneLine = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

/** Replies where the agent said it could not do what was asked. */
const STRUGGLED = /\b(couldn['’]t|could not|can['’]t|cannot|unable to|not able to|don['’]t have (access|live|real-time))\b/i;
/** Prompts OpenDeck writes for a button press, not the person's own words. */
const MACHINE_PROMPT = /^(Render storyboard|Plan storyboard|\[)/;
/** Greetings and "what can you do" openers: real messages, but no use as an example of a daily task. */
const SMALL_TALK = /who are you|what can you do|introduce yourself|impress me|are you (up|there|awake|ok|around)\b|how are you|^(thanks|thank you|ok|okay|cool|great)\b/i;
/** A message that opens with a greeting and says little else. */
const GREETING = /^(hi|hello|hey|yo|salut|bonjour|good (morning|evening|afternoon))\b/i;
const smallTalk = (prompt: string) => SMALL_TALK.test(prompt) || (GREETING.test(prompt) && prompt.trim().length < 40);

interface AgentUse {
  id: string;
  name: string;
  messages: number;
  lastPrompt: string;
  /** The first thing they asked it: usually the job they hired it for. */
  firstPrompt: string;
  /** Messages they wrote themselves, not ones a button sent. */
  own: number;
  struggled: boolean;
  failed: number;
}

/**
 * Beta feedback: one editable answer sheet per person, with questions written from what they
 * actually did: their agents, what they asked them, their videos, what their agents remember,
 * and what they have not tried yet. It saves as they go, and stays editable after they send it.
 */
export class Feedback {
  constructor(private store: Store) {
    const cols = store.db.prepare('PRAGMA table_info(feedback)').all() as Row[];
    // The first draft of this table (fixed questions) never left a development machine.
    if (cols.length && !cols.some((c) => c.name === 'questions')) store.db.exec('DROP TABLE feedback');
    store.db.exec(`
CREATE TABLE IF NOT EXISTS feedback (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  answers TEXT NOT NULL DEFAULT '{}',
  questions TEXT NOT NULL DEFAULT '[]',
  step INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  dismissals INTEGER NOT NULL DEFAULT 0,
  dismissed_days INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  submitted_at INTEGER
);`);
  }

  private agentFilter = 'SELECT a.id FROM agents a JOIN workspaces w ON w.id = a.workspace_id WHERE w.owner_id = ?';

  /** Chat messages they sent their agents, and on how many different days. */
  activity(userId: string): { messages: number; days: number } {
    const r = this.store.db
      .prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT date(created_at / 1000, 'unixepoch')) AS d FROM runs WHERE trigger = 'user' AND agent_id IN (${this.agentFilter})`)
      .get(userId) as Row | undefined;
    return { messages: Number(r?.n ?? 0), days: Number(r?.d ?? 0) };
  }

  private agentUse(userId: string): AgentUse[] {
    const agents = this.store.db
      .prepare(
        `SELECT a.id, a.name, COUNT(r.id) AS n, SUM(r.status = 'failed') AS failed FROM agents a JOIN workspaces w ON w.id = a.workspace_id
         JOIN runs r ON r.agent_id = a.id AND r.trigger = 'user' WHERE w.owner_id = ? GROUP BY a.id ORDER BY n DESC, MAX(r.created_at) DESC`,
      )
      .all(userId) as Row[];
    return agents.map((a) => {
      const runs = this.store.db
        .prepare("SELECT prompt, result FROM runs WHERE agent_id = ? AND trigger = 'user' ORDER BY created_at DESC LIMIT 50")
        .all(String(a.id)) as Row[];
      const own = runs.filter((r) => !MACHINE_PROMPT.test(String(r.prompt)));
      const task = own.filter((r) => !smallTalk(String(r.prompt)) && String(r.prompt).trim().length >= 12).at(-1);
      return {
        id: String(a.id),
        name: String(a.name),
        messages: Number(a.n),
        lastPrompt: own[0] ? oneLine(String(own[0].prompt), 90) : '',
        firstPrompt: task ? oneLine(String(task.prompt), 70) : '',
        own: own.length,
        struggled: runs.some((r) => STRUGGLED.test(String(r.result ?? ''))),
        failed: Number(a.failed ?? 0),
      };
    });
  }

  /** The questions for this person, written from their own activity. Ids stay stable so answers carry over. */
  questions(userId: string): FeedbackQuestion[] {
    const db = this.store.db;
    const user = db.prepare('SELECT name, email, composio_key FROM users WHERE id = ?').get(userId) as Row | undefined;
    const given = String(user?.name || '').trim().split(/\s+/)[0] || '';
    const first = given ? given[0].toUpperCase() + given.slice(1) : '';
    const { messages, days } = this.activity(userId);
    const agents = this.agentUse(userId);
    const count = (sql: string) => Number((db.prepare(sql).get(userId) as Row | undefined)?.n ?? 0);
    const schedules = count(`SELECT COUNT(*) AS n FROM schedules WHERE agent_id IN (${this.agentFilter})`);
    const channels = count(`SELECT COUNT(*) AS n FROM channels WHERE agent_id IN (${this.agentFilter})`);
    const allAgents = count(`SELECT COUNT(*) AS n FROM (${this.agentFilter})`);
    const boards = (
      db
        .prepare(`SELECT data FROM storyboards WHERE agent_id IN (${this.agentFilter}) ORDER BY updated_at DESC LIMIT 5`)
        .all(userId) as Row[]
    )
      .map((r) => {
        try {
          return JSON.parse(String(r.data)) as { id: string; title?: string; scenes?: unknown[]; final?: unknown; updatedAt?: number };
        } catch {
          return null;
        }
      })
      .filter((b): b is NonNullable<typeof b> => !!b && !!b.final);
    const memories = db
      .prepare('SELECT content FROM memories WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_id = ?) ORDER BY pinned DESC, updated_at DESC')
      .all(userId) as Row[];
    const talked = agents.filter((x) => x.own > 0);
    const lead = talked[0]?.name ?? agents[0]?.name ?? 'your agent';

    const qs: FeedbackQuestion[] = [];
    qs.push({
      id: 'overall',
      kind: 'scale',
      title: `${first ? `${first}, how` : 'How'} much is OpenDeck helping you so far?`,
      context: messages ? `${messages} ${messages === 1 ? 'message' : 'messages'} to ${agents.length === 1 ? agents[0].name : `${agents.length} agents`} over ${days} ${days === 1 ? 'day' : 'days'}.` : undefined,
      scale: ['Not yet', 'A little', 'Some', 'A lot', "Can't do without it"],
    });

    // Agents they only used through a button (a video render) are covered by the questions about that work.
    for (const a of agents.filter((x) => x.own > 0).slice(0, 2)) {
      const options: Array<[string, string]> = [
        ['nailed', 'It did what I needed'],
        ['generic', 'Answers were too generic'],
        ...(a.struggled ? ([['live-data', "It couldn't get the information I needed"]] as Array<[string, string]>) : []),
        ['questions', 'It asked me too many questions'],
        ['slow', 'It was too slow'],
        ['memory', "It didn't remember what I'd told it"],
        ...(a.failed ? ([['errors', 'It stopped with an error']] as Array<[string, string]>) : []),
      ];
      qs.push({
        id: `agent:${a.id}`,
        kind: 'scale',
        title: `How is ${a.name} doing for you?`,
        context: `Most recently you asked it: “${a.lastPrompt}”`,
        scale: ['Missed', 'Weak', 'OK', 'Good', 'Spot on'],
        options,
        placeholder: `What should ${a.name} have done differently?`,
      });
    }

    for (const b of boards.slice(0, 1)) {
      const scenes = Array.isArray(b.scenes) ? b.scenes.length : 0;
      qs.push({
        id: `video:${b.id}`,
        kind: 'scale',
        title: b.title && !/^untitled/i.test(String(b.title)) ? `How did your video “${b.title}” turn out?` : 'How did your latest video turn out?',
        context: `${scenes} ${scenes === 1 ? 'scene' : 'scenes'}, cut into one finished video.`,
        scale: ['Unusable', 'Weak', 'OK', 'Good', 'Great'],
        options: [
          ['great', 'It looks great'],
          ['prompt', "It didn't match what I asked for"],
          ['footage', 'It changed my footage too much'],
          ['slow', 'It took too long'],
          ['play', "I couldn't play or download it"],
          ['credits', 'It used too many credits'],
        ],
        placeholder: 'What would make the next video better?',
      });
    }

    if (memories.length)
      qs.push({
        id: 'memory',
        kind: 'single',
        title: `Your agents remember ${memories.length} ${memories.length === 1 ? 'thing' : 'things'} about you. Is that helping?`,
        context: memories
          .slice(0, 2)
          .map((m) => `“${oneLine(String(m.content), 100)}”`)
          .join('\n'),
        options: [
          ['helps', 'Yes, I repeat myself less'],
          ['wrong', 'Some of it is wrong or out of date'],
          ['edit', "I'd like to see and edit it more easily"],
          ['unaware', "I didn't know they remembered things"],
        ],
        placeholder: 'Anything they should remember, or forget?',
      });
    else
      qs.push({
        id: 'memory',
        kind: 'single',
        title: `${lead} hasn't saved anything about you yet. Should your agents remember your preferences?`,
        options: [
          ['yes', 'Yes, I hate repeating myself'],
          ['approve', 'Only what I approve'],
          ['no', 'No, start fresh each time'],
        ],
      });

    const ideas: Array<[string, string]> = [];
    if (!schedules) ideas.push(['briefing', `${lead} sends me a briefing every morning`]);
    if (!channels) ideas.push(['messaging', `Talk to ${lead} on WhatsApp or Telegram`]);
    if (!user?.composio_key) ideas.push(['email-calendar', `${lead} works with my email and calendar`]);
    if (allAgents < 2) ideas.push(['second-agent', `A second agent that works alongside ${lead}`]);
    else ideas.push(['team', 'My agents hand work to each other']);
    if (!boards.length) ideas.push(['video', 'Turn my footage into finished videos']);
    ideas.push(['phone', 'A phone app'], ['voice', 'Talk to my agents by voice'], ['examples', 'Ideas for what to ask']);
    qs.push({
      id: 'next',
      kind: 'choice',
      title: `What would make ${lead} more useful to you?`,
      context: 'Pick up to three.',
      options: ideas,
      max: 3,
    });

    const withTask = talked.find((x) => x.firstPrompt);
    const example = withTask
      ? `${withTask.name} runs “${withTask.firstPrompt}” every morning and sends you only what's new.`
      : boards.length
        ? `${lead} turns the clips you drop in overnight into a finished video.`
        : `${lead} sends you your plan for the day before you ask.`;
    qs.push({
      id: 'daily',
      kind: 'text',
      title: 'What would make you open OpenDeck every day?',
      context: `For example: ${example}`,
      placeholder: 'I would use it every day if…',
    });
    return qs;
  }

  private row(userId: string): Row | undefined {
    return this.store.db.prepare('SELECT * FROM feedback WHERE user_id = ?').get(userId) as Row | undefined;
  }

  private entry(r: Row): FeedbackEntry {
    return {
      answers: parseAnswers(r.answers),
      questions: parseQuestions(r.questions),
      step: Number(r.step) || 0,
      status: r.status === 'submitted' ? 'submitted' : 'draft',
      updatedAt: Number(r.updated_at),
      submittedAt: r.submitted_at == null ? null : Number(r.submitted_at),
    };
  }

  state(userId: string): FeedbackState {
    const { messages, days } = this.activity(userId);
    const r = this.row(userId);
    const dismissals = Number(r?.dismissals ?? 0);
    const submitted = r?.status === 'submitted';
    const prompt =
      !submitted &&
      days >= FEEDBACK_AFTER_DAYS &&
      (dismissals === 0 || (dismissals === 1 && days >= Number(r?.dismissed_days ?? 0) + FEEDBACK_REMIND_AFTER_DAYS));
    const entry = r ? this.entry(r) : null;
    // Questions they already answered keep their wording; new activity can add new ones.
    const fresh = this.questions(userId);
    const kept = (entry?.questions ?? []).filter((q) => entry?.answers.items[q.id] && !fresh.some((f) => f.id === q.id));
    return { messages, activeDays: days, threshold: FEEDBACK_AFTER_DAYS, prompt, questions: [...fresh, ...kept], feedback: entry };
  }

  save(userId: string, input: { answers: FeedbackAnswers; step: number; submit?: boolean }): FeedbackState {
    const now = Date.now();
    const existing = this.row(userId);
    const questions = this.state(userId).questions;
    const byId = new Map(questions.map((q) => [q.id, q]));
    const items: Record<string, FeedbackItemAnswer> = {};
    for (const [id, a] of Object.entries(input.answers.items)) {
      const q = byId.get(id);
      if (!q) continue;
      // Picks must be this question's own options, within its limit.
      const allowed = new Set((q.options ?? []).map(([k]) => k));
      const picks = (a.picks ?? []).filter((p) => allowed.has(p)).slice(0, q.kind === 'single' ? 1 : (q.max ?? 12));
      items[id] = { ...(q.kind === 'scale' ? { rating: a.rating ?? null } : {}), ...(picks.length ? { picks } : {}), ...(a.text ? { text: a.text } : {}) };
    }
    const answers = JSON.stringify({ items, contactOk: input.answers.contactOk });
    // Keep the wording they saw next to their answers, for whoever reads them later.
    const snapshot = JSON.stringify(questions.filter((q) => items[q.id]));
    if (!existing) {
      this.store.db
        .prepare('INSERT INTO feedback (user_id, answers, questions, step, status, created_at, updated_at, submitted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(userId, answers, snapshot, input.step, input.submit ? 'submitted' : 'draft', now, now, input.submit ? now : null);
    } else {
      const status = input.submit || existing.status === 'submitted' ? 'submitted' : 'draft';
      this.store.db
        .prepare(
          'UPDATE feedback SET answers = ?, questions = ?, step = ?, status = ?, updated_at = ?, submitted_at = CASE WHEN ? THEN ? ELSE submitted_at END WHERE user_id = ?',
        )
        .run(answers, snapshot, input.step, status, now, input.submit ? 1 : 0, now, userId);
    }
    return this.state(userId);
  }

  /** Closing the wizard: it stays saved and asks again only once, a couple of active days later. */
  dismiss(userId: string): FeedbackState {
    const now = Date.now();
    const { days } = this.activity(userId);
    if (!this.row(userId)) this.store.db.prepare('INSERT INTO feedback (user_id, created_at, updated_at) VALUES (?, ?, ?)').run(userId, now, now);
    this.store.db.prepare('UPDATE feedback SET dismissals = dismissals + 1, dismissed_days = ? WHERE user_id = ?').run(days, userId);
    return this.state(userId);
  }

  /** Every answer sheet with any answers, for admins. Newest first. */
  all(): Array<FeedbackEntry & { userId: string; name: string; email: string; messages: number; activeDays: number }> {
    const rows = this.store.db
      .prepare("SELECT f.*, u.name AS u_name, u.email AS u_email FROM feedback f JOIN users u ON u.id = f.user_id WHERE f.questions <> '[]' ORDER BY f.updated_at DESC")
      .all() as Row[];
    return rows.map((r) => {
      const { messages, days } = this.activity(String(r.user_id));
      return { ...this.entry(r), userId: String(r.user_id), name: String(r.u_name ?? ''), email: String(r.u_email ?? ''), messages, activeDays: days };
    });
  }
}
