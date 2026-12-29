import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeAuth, harness, testApi, type Harness } from './helpers/harness.ts';
import type { FeedbackState } from '../src/shared/types.ts';

let h: Harness;
afterEach(() => h?.cleanup());

const DAY = 86_400_000;

function setup() {
  h = harness();
  const app = testApi(h.platform);
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(path, { method, headers: { 'x-agentdeck': '1', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: (await res.json()) as FeedbackState };
  };
  const workspaceId = h.platform.accounts.workspaceIds(h.ownerId)[0];
  const agent = (name: string) => {
    const a = h.platform.store.createAgent({ name, workspaceId });
    return { agent: a, thread: h.platform.store.createThread(a.id, 'chat') };
  };
  const finder = agent('Lead Finder');
  /** A chat message the person sent, `daysAgo` days back. */
  const message = (daysAgo: number, prompt = 'hello', opts: { result?: string; trigger?: string; status?: string; to?: typeof finder } = {}) => {
    const to = opts.to ?? finder;
    h.platform.store.db
      .prepare('INSERT INTO runs (id, agent_id, thread_id, trigger, prompt, status, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), to.agent.id, to.thread.id, opts.trigger ?? 'user', prompt, opts.status ?? 'succeeded', opts.result ?? 'Done.', Date.now() - daysAgo * DAY);
  };
  return { call, message, agent, finder };
}

describe('beta feedback', () => {
  it('asks once they have used their agents on three different days', async () => {
    const { call, message } = setup();
    for (let i = 0; i < 6; i++) message(0);
    message(1);
    message(2, 'scheduled', { trigger: 'schedule' });
    expect((await call('/api/feedback')).json).toMatchObject({ messages: 7, activeDays: 2, threshold: 3, prompt: false });
    message(3);
    expect((await call('/api/feedback')).json).toMatchObject({ activeDays: 3, prompt: true });
  });

  it('writes the questions from what the person actually did', async () => {
    const { call, message, agent, finder } = setup();
    message(2, 'find me the best trip to Lebanon from 18 December', { result: "I couldn't verify a live fare for those dates." });
    message(1, 'from Lagos to Beirut', { result: 'Middle East Airlines is the best option.' });
    const chief = agent('Chief of Staff');
    message(0, 'plan my day', { to: chief });
    h.platform.store.db
      .prepare("INSERT INTO memories (id, agent_id, kind, content, created_at, updated_at, workspace_id) VALUES (?, ?, 'fact', ?, ?, ?, ?)")
      .run(randomUUID(), finder.agent.id, 'The trip departs from Lagos (LOS).', Date.now(), Date.now(), finder.agent.workspaceId);

    const { questions } = (await call('/api/feedback')).json;
    const byId = Object.fromEntries(questions.map((q) => [q.id, q]));
    expect(byId.overall.context).toBe('3 messages to 2 agents over 3 days.');
    const lf = byId[`agent:${finder.agent.id}`];
    expect(lf.title).toBe('How is Lead Finder doing for you?');
    expect(lf.context).toContain('“from Lagos to Beirut”');
    expect(lf.options!.map(([id]) => id)).toContain('live-data');
    expect(byId[`agent:${chief.agent.id}`].options!.map(([id]) => id)).not.toContain('live-data');
    expect(byId.memory.title).toBe('Your agents remember 1 thing about you. Is that helping?');
    expect(byId.memory.context).toContain('departs from Lagos');
    expect(byId.next.options!.map(([, label]) => label)).toContain('Lead Finder sends me a briefing every morning');
    expect(byId.next.max).toBe(3);
    expect(byId.daily.context).toContain('Lead Finder');
    expect(questions.some((q) => q.id.startsWith('video:'))).toBe(false);
  });

  it('skips small talk in the daily example and counts one message as one', async () => {
    const { call, message } = setup();
    h.platform.store.db.prepare("UPDATE users SET name = 'joseph hamawi' WHERE id = ?").run(h.ownerId);
    message(0, 'Hi, give me summary who are you and what can you do');
    const byId = Object.fromEntries((await call('/api/feedback')).json.questions.map((q) => [q.id, q]));
    expect(byId.overall.title).toBe('Joseph, how much is OpenDeck helping you so far?');
    expect(byId.overall.context).toBe('1 message to Lead Finder over 1 day.');
    message(0, 'Hi Sola, are you up?');
    message(0, 'Hey there');
    const after = Object.fromEntries((await call('/api/feedback')).json.questions.map((q) => [q.id, q]));
    expect(after.daily.context).not.toMatch(/who are you|are you up|Hey there/);
  });

  it('saves drafts, keeps them across closes, and asks again only once, two active days later', async () => {
    const { call, message, finder } = setup();
    for (const d of [5, 4, 3]) message(d);
    const draft = await call('/api/feedback', 'PUT', { answers: { items: { overall: { rating: 4 }, [`agent:${finder.agent.id}`]: { rating: 2, picks: ['generic', 'not-an-option'], text: 'More detail' } }, contactOk: false }, step: 2 });
    expect(draft.json.feedback).toMatchObject({ status: 'draft', step: 2 });
    expect(draft.json.feedback!.answers.items[`agent:${finder.agent.id}`]).toEqual({ rating: 2, picks: ['generic'], text: 'More detail' });
    expect(draft.json.feedback!.questions.map((q) => q.id)).toEqual(['overall', `agent:${finder.agent.id}`]);

    expect((await call('/api/feedback/dismiss', 'POST')).json.prompt).toBe(false);
    message(2);
    expect((await call('/api/feedback')).json.prompt).toBe(false);
    message(1);
    const reminded = (await call('/api/feedback')).json;
    expect(reminded.prompt).toBe(true);
    expect(reminded.feedback!.answers.items.overall.rating).toBe(4);

    await call('/api/feedback/dismiss', 'POST');
    for (let d = 0; d < 1; d++) message(d);
    message(-1);
    expect((await call('/api/feedback')).json.prompt).toBe(false);
  });

  it('caps picks at the question limit and stays sent while they keep editing', async () => {
    const { call, message } = setup();
    for (const d of [2, 1, 0]) message(d);
    const sent = await call('/api/feedback', 'PUT', { answers: { items: { next: { picks: ['phone', 'voice', 'examples', 'briefing'] }, daily: { text: 'Morning leads' } }, contactOk: true }, step: 6, submit: true });
    expect(sent.json).toMatchObject({ prompt: false, feedback: { status: 'submitted', answers: { contactOk: true } } });
    expect(sent.json.feedback!.answers.items.next.picks).toEqual(['phone', 'voice', 'examples']);
    const first = sent.json.feedback!.submittedAt;
    const edited = await call('/api/feedback', 'PUT', { answers: { items: { daily: { text: 'Changed my mind' } }, contactOk: true }, step: 4 });
    expect(edited.json.feedback).toMatchObject({ status: 'submitted', step: 4, submittedAt: first });
    expect(edited.json.feedback!.answers.items.daily.text).toBe('Changed my mind');
  });

  it('rejects bad answers', async () => {
    const { call } = setup();
    expect((await call('/api/feedback', 'PUT', { answers: { items: { overall: { rating: 9 } }, contactOk: false }, step: 0 })).status).toBe(400);
    expect((await call('/api/feedback', 'PUT', { answers: { items: { overall: { text: 'x'.repeat(5001) } }, contactOk: false }, step: 0 })).status).toBe(400);
  });

  it('shows everyone’s feedback, with the questions they saw, to admins only', async () => {
    const { call, message } = setup();
    for (const d of [2, 1, 0]) message(d);
    await call('/api/feedback', 'PUT', { answers: { items: { daily: { text: 'More examples please' } }, contactOk: true }, step: 6, submit: true });
    const list = (await call('/api/admin/feedback')).json as unknown as Array<{ messages: number; activeDays: number; status: string; questions: Array<{ id: string; title: string }> }>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ messages: 3, activeDays: 3, status: 'submitted' });
    expect(list[0].questions).toEqual([expect.objectContaining({ id: 'daily', title: 'What would make you open OpenDeck every day?' })]);
    const admin = (await call('/api/admin')).json as unknown as { users: Array<{ id: string; activeDays: number }> };
    expect(admin.users.find((u) => u.id === h.ownerId)?.activeDays).toBe(3);

    const other = h.platform.accounts.upsertFromAuth(fakeAuth('tester'));
    h.platform.store.db.prepare("UPDATE users SET status = 'active', role = 'user' WHERE id = ?").run(other.id);
    const theirs = testApi(h.platform, h.platform.accounts.createSession(other.id));
    expect((await theirs.request('/api/admin/feedback')).status).toBe(403);
    expect(await (await theirs.request('/api/feedback')).json()).toMatchObject({ messages: 0, activeDays: 0, feedback: null });
  });
});
