import type { Logger } from 'pino';
import type { Bus } from './bus.ts';
import type { Store } from './db.ts';
import type { RunManager } from './runner.ts';
import { taskDonePrompt, taskPrompt, teamRoomPrompt } from './prompt.ts';
import type { Agent, Run, Task, Team, TeamMessage, Thread } from '../shared/types.ts';

const FINAL = ['succeeded', 'failed', 'cancelled', 'interrupted'];
const NO_REPLY = 'NO_REPLY';
/** Replies stop waking teammates once an agent-to-agent exchange is this many hops deep. */
export const REPLY_WAKE_DEPTH = 6;

export type Author = { kind: 'owner' } | { kind: 'agent'; agent: Agent; runId: string | null };

/** @slugs in a message that belong to members of the team. */
export function mentions(text: string, team: Team, agents: Agent[]): Agent[] {
  const slugs = new Set((text.match(/@([a-z0-9][a-z0-9-]*)/gi) ?? []).map((m) => m.slice(1).toLowerCase()));
  if (slugs.has('all') || slugs.has('team')) return agents.filter((a) => team.memberIds.includes(a.id));
  return agents.filter((a) => team.memberIds.includes(a.id) && slugs.has(a.slug));
}

/** Members addressed at the start of the message, a line or a sentence ("@sales, how many?"). */
export function addressed(text: string, team: Team, agents: Agent[]): Agent[] {
  const heads = [...text.matchAll(/(?:^|[\n.!?])[\s>*_-]*((?:@[a-z0-9][a-z0-9-]*[\s,:]*)+)/gi)].map((m) => m[1]).join(' ');
  return mentions(heads, team, agents);
}

/**
 * Who an owner's room message wakes. Members addressed at the start of the message, a line or a
 * sentence ("@sales, how many?") get it; naming a member mid-sentence ("ask @sales for X") is an
 * instruction for the lead. Mentioning the lead anywhere always reaches the lead.
 */
export function ownerTargets(text: string, team: Team, agents: Agent[]): Agent[] {
  const targets = addressed(text, team, agents);
  const lead = mentions(text, team, agents).find((a) => a.id === team.leadId);
  if (lead && !targets.some((a) => a.id === lead.id)) targets.unshift(lead);
  return targets;
}

/**
 * Teams of agents: a shared room the owner and members write in, and tasks that members hand
 * each other. A task's result goes back to whoever delegated it, which wakes them to carry on,
 * so a lead can run a multi-step job across specialists without the owner in the loop.
 */
export class TeamManager {
  /** Tasks whose delegator is blocked waiting on the result, so they are not woken again. */
  private waiting = new Set<string>();
  /** Teammates each run already woke with team_post, so its final reply does not wake them twice. */
  private wokeBy = new Map<string, Set<string>>();
  private unsubscribe: () => void;

  constructor(private deps: { store: Store; bus: Bus; runs: RunManager; log: Logger }) {
    this.unsubscribe = deps.bus.subscribe((event) => {
      if (event.type === 'run') this.onRun(event.run);
    });
  }

  stop() {
    this.unsubscribe();
  }

  private thread(agent: Agent, team: Team): Thread {
    const { store, bus } = this.deps;
    const existing = store.findThread(agent.id, 'team', team.id);
    if (existing) return existing;
    const thread = store.createThread(agent.id, `Team: ${team.name}`, 'team', team.id);
    bus.emit({ type: 'thread', thread });
    return thread;
  }

  private say(team: Team, input: Omit<TeamMessage, 'id' | 'createdAt' | 'teamId'>) {
    const message = this.deps.store.addTeamMessage({ ...input, teamId: team.id });
    this.deps.bus.emit({ type: 'team_message', message });
    return message;
  }

  private emitTask(task: Task) {
    this.deps.bus.emit({ type: 'task', task });
    return task;
  }

  /** A message in the team room. The owner's messages go to the lead and to members they address. */
  post(teamId: string, author: Author, content: string): { message: TeamMessage; woke: string[] } {
    const { store, log } = this.deps;
    const team = store.team(teamId);
    if (!team) throw new Error('Team not found.');
    const agents = store.agents(team.workspaceId);
    const authorAgent = author.kind === 'agent' ? author.agent : null;
    const message = this.say(team, {
      authorKind: author.kind,
      authorId: authorAgent?.id ?? null,
      authorName: authorAgent?.name ?? 'You',
      content,
      taskId: null,
      runId: author.kind === 'agent' ? author.runId : null,
    });
    // Agents wake whoever they mention. The owner talks to the lead, plus anyone they address.
    let targets = author.kind === 'owner' ? ownerTargets(content, team, agents) : mentions(content, team, agents).filter((a) => a.id !== authorAgent?.id);
    if (!targets.length && author.kind === 'owner') targets = agents.filter((a) => a.id === team.leadId);
    const parent = author.kind === 'agent' && author.runId ? store.getRun(author.runId) : null;
    const woke = this.wake(team, targets, authorAgent, message, parent);
    log.info({ component: 'teams', teamId: team.id, woke }, `Team message in ${team.name}`);
    return { message, woke };
  }

  /** Recent room messages for context, excluding the one being delivered. */
  private recent(teamId: string, excludeId?: string) {
    return this.deps.store.teamMessages(teamId, 13).filter((m) => m.id !== excludeId).slice(-12);
  }

  private note(team: Team, content: string, taskId: string | null = null) {
    return this.say(team, { authorKind: 'system', authorId: null, authorName: 'AgentDeck', content, taskId, runId: null });
  }

  /** Hand a task to an agent. With a team, it runs in the agent's team chat and shows on the team board. */
  delegate(input: {
    team: Team | null;
    from: Agent | null;
    fromRunId?: string | null;
    assignee: Agent;
    title: string;
    brief: string;
    wait?: boolean;
  }): { task: Task; run: Run } {
    const { store, runs, bus, log } = this.deps;
    const { team, from, assignee } = input;
    if (from && from.id === assignee.id) throw new Error('You cannot delegate a task to yourself.');
    const parent = input.fromRunId ? store.getRun(input.fromRunId) : null;
    let task = store.createTask({
      teamId: team?.id ?? null,
      fromId: from?.id ?? null,
      fromName: from?.name ?? 'You',
      assigneeId: assignee.id,
      title: input.title,
      brief: input.brief,
    });
    let thread: Thread;
    if (team) thread = this.thread(assignee, team);
    else {
      const peer = from?.id ?? 'owner';
      thread = store.findThread(assignee.id, 'agent', peer) ?? store.createThread(assignee.id, `From ${from?.name ?? 'you'}`, 'agent', peer);
      bus.emit({ type: 'thread', thread });
    }
    const agents = store.agents(assignee.workspaceId);
    let run: Run;
    try {
      run = runs.enqueue({
        agentId: assignee.id,
        threadId: thread.id,
        prompt: taskPrompt(task, team, assignee, agents, team ? this.recent(team.id) : []),
        display: { role: from ? 'agent' : 'user', author: from?.name ?? 'You', content: `**Task: ${task.title}**\n\n${task.brief}` },
        trigger: from ? 'agent' : 'team',
        triggerRef: from?.id ?? team?.id ?? null,
        parentRunId: parent?.id ?? null,
        depth: parent ? parent.depth + 1 : 0,
      });
    } catch (error) {
      store.updateTask(task.id, { status: 'failed', result: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    task = this.emitTask(store.updateTask(task.id, { runId: run.id }));
    if (input.wait) this.waiting.add(task.id);
    if (team)
      this.say(team, {
        authorKind: from ? 'agent' : 'owner',
        authorId: from?.id ?? null,
        authorName: from?.name ?? 'You',
        content: `→ @${assignee.slug}: **${task.title}**\n\n${task.brief}`,
        taskId: task.id,
        runId: parent?.id ?? null,
      });
    log.info({ component: 'teams', taskId: task.id, from: from?.slug ?? 'owner', to: assignee.slug, runId: run.id }, `Task delegated: ${task.title}`);
    return { task, run };
  }

  release(taskId: string) {
    this.waiting.delete(taskId);
  }

  async cancelTask(taskId: string) {
    const task = this.deps.store.task(taskId);
    if (!task) throw new Error('Task not found.');
    if (task.runId) await this.deps.runs.cancel(task.runId);
    else this.emitTask(this.deps.store.updateTask(task.id, { status: 'cancelled' }));
    return this.deps.store.task(taskId)!;
  }

  /** Starts a run for each target in its team chat, carrying the room message. */
  private wake(team: Team, targets: Agent[], authorAgent: Agent | null, message: TeamMessage, parent: Run | null): string[] {
    const { store, runs } = this.deps;
    const agents = store.agents(team.workspaceId);
    const woke: string[] = [];
    for (const target of targets) {
      const thread = this.thread(target, team);
      try {
        runs.enqueue({
          agentId: target.id,
          threadId: thread.id,
          prompt: teamRoomPrompt(team, target, agents, authorAgent ? `${authorAgent.name} (@${authorAgent.slug})` : 'The owner', message.content, this.recent(team.id, message.id)),
          display: { role: authorAgent ? 'agent' : 'user', author: authorAgent?.name ?? 'You', content: message.content },
          trigger: 'team',
          triggerRef: team.id,
          parentRunId: parent?.id ?? null,
          depth: parent ? parent.depth + 1 : 0,
        });
        woke.push(target.slug);
        if (parent) this.wokeBy.set(parent.id, (this.wokeBy.get(parent.id) ?? new Set()).add(target.id));
      } catch (error) {
        this.note(team, `Could not wake @${target.slug}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return woke;
  }

  private onRun(run: Run) {
    try {
      const final = FINAL.includes(run.status) && run.status !== 'running';
      const already = (final && this.wokeBy.get(run.id)) || new Set<string>();
      if (final) this.wokeBy.delete(run.id);
      const task = this.deps.store.taskByRun(run.id);
      if (task) return this.onTaskRun(task, run);
      if (run.status === 'running' || !FINAL.includes(run.status)) return;
      const thread = this.deps.store.thread(run.threadId);
      if (thread?.kind !== 'team' || !thread.peer) return;
      const team = this.deps.store.team(thread.peer);
      const agent = this.deps.store.agent(run.agentId);
      if (!team || !agent) return;
      const reply = run.status === 'succeeded' ? (run.result ?? '').trim() : `(${run.status}: ${run.error ?? 'no details'})`;
      if (!reply || reply === NO_REPLY) return;
      const message = this.say(team, { authorKind: 'agent', authorId: agent.id, authorName: agent.name, content: reply, taskId: null, runId: run.id });
      if (run.status !== 'succeeded') return;
      // A reply that addresses a teammate ("@cat, please send…") reaches them, like a team_post would.
      const targets = addressed(reply, team, this.deps.store.agents(team.workspaceId)).filter((a) => a.id !== agent.id && !already.has(a.id));
      if (!targets.length) return;
      if (run.depth + 1 > REPLY_WAKE_DEPTH) {
        this.note(team, `${targets.map((a) => `@${a.slug}`).join(', ')} ${targets.length === 1 ? 'was' : 'were'} not woken: the agents have gone back and forth ${run.depth + 1} times without you. Reply here to keep it going.`);
        return;
      }
      const woke = this.wake(team, targets, agent, message, run);
      this.deps.log.info({ component: 'teams', teamId: team.id, runId: run.id, woke }, `Reply in ${team.name} woke ${woke.join(', ')}`);
    } catch (error) {
      this.deps.log.error({ component: 'teams', err: error, runId: run.id }, 'Team update failed');
    }
  }

  private onTaskRun(task: Task, run: Run) {
    const { store, runs, bus, log } = this.deps;
    if (run.status === 'running' && task.status === 'open') {
      this.emitTask(store.updateTask(task.id, { status: 'working' }));
      return;
    }
    if (!FINAL.includes(run.status) || ['done', 'failed', 'cancelled'].includes(task.status)) return;
    const status = run.status === 'succeeded' ? 'done' : run.status === 'cancelled' ? 'cancelled' : 'failed';
    const result = run.status === 'succeeded' ? (run.result ?? '').trim() : (run.error ?? `Run ${run.status}`);
    const done = this.emitTask(store.updateTask(task.id, { status, result }));
    const team = task.teamId ? store.team(task.teamId) : null;
    const assignee = store.agent(task.assigneeId);
    if (team && assignee)
      this.say(team, {
        authorKind: 'agent',
        authorId: assignee.id,
        authorName: assignee.name,
        content: `${status === 'done' ? '✓' : '✗'} **${task.title}**${status === 'done' ? '' : ` (${status})`}\n\n${result || '(no result text)'}`,
        taskId: task.id,
        runId: run.id,
      });
    log.info({ component: 'teams', taskId: task.id, status }, `Task ${status}: ${task.title}`);

    if (this.waiting.delete(task.id)) return;
    if (!task.fromId) {
      const notification = store.addNotification({
        agentId: task.assigneeId,
        level: status === 'done' ? 'success' : 'error',
        title: `${assignee?.name ?? 'Agent'} ${status === 'done' ? 'finished' : status === 'cancelled' ? 'cancelled' : 'failed'}: ${task.title}`,
        body: result.slice(0, 2000),
        runId: run.id,
      });
      bus.emit({ type: 'notification', notification });
      return;
    }
    // Wake the delegator so it can carry on with the result.
    const from = store.agent(task.fromId);
    if (!from || !assignee) return;
    const thread = team ? this.thread(from, team) : (store.findThread(from.id, 'agent', assignee.id) ?? store.createThread(from.id, `From ${assignee.name}`, 'agent', assignee.id));
    try {
      runs.enqueue({
        agentId: from.id,
        threadId: thread.id,
        prompt: taskDonePrompt(done, assignee, team),
        display: { role: 'agent', author: assignee.name, content: `Task ${status}: **${task.title}**\n\n${result}` },
        trigger: 'agent',
        triggerRef: assignee.id,
        parentRunId: run.id,
        depth: run.depth + 1,
      });
    } catch (error) {
      if (team) this.note(team, `Could not hand the result back to @${from.slug}: ${error instanceof Error ? error.message : String(error)}`, task.id);
    }
  }
}
