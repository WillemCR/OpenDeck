import type { Logger } from 'pino';
import type { Bus } from './bus.ts';
import { slugify, type Store } from './db.ts';
import { HOME, type Computer } from './computer.ts';
import type { RunManager } from './runner.ts';
import type { Scheduler } from './scheduler.ts';
import type { ChannelManager } from './channels/manager.ts';
import type { Agent, CloneOptions, Team, Workspace } from '../shared/types.ts';
import { DEFAULT_WORKSPACE } from '../shared/types.ts';

/** Folders in an agent's home that a clone can copy. */
const SKILLS_DIR = `${HOME}/.agents/skills`;
const FILES_DIR = `${HOME}/workspace`;
/** Workspace folders bigger than this are not copied; the owner is told instead. */
const MAX_COPY_KB = 1024 * 1024;

export const NO_CLONE: CloneOptions = { memories: false, sharedMemories: false, skills: false, files: false, schedules: false, teams: false };

export interface CloneResult {
  agents: Agent[];
  teams: Team[];
  /** Copies skills and files in the background; resolves when done (never rejects). */
  copying: Promise<void>;
}

/** Rewrites @mentions of cloned agents to their new slugs, so personas and prompts keep pointing inside the workspace. */
export function remapMentions(text: string, slugs: Map<string, string>): string {
  if (!slugs.size) return text;
  return text.replace(/@([a-z0-9][a-z0-9-]*)/gi, (whole, slug: string) => {
    const next = slugs.get(slug.toLowerCase());
    return next ? `@${next}` : whole;
  });
}

/**
 * Workspaces are separate sets of agents, teams and shared memory. A new one starts empty or as a
 * clone of agents from another workspace; agents in different workspaces cannot see each other.
 */
export class WorkspaceManager {
  private copies = new Set<Promise<void>>();

  constructor(
    private deps: {
      store: Store;
      bus: Bus;
      computer: Computer;
      runs: RunManager;
      scheduler: Scheduler;
      channels: ChannelManager;
      log: Logger;
    },
  ) {}

  create(input: { name: string; description?: string; color?: string }): Workspace {
    const workspace = this.deps.store.createWorkspace(input);
    this.deps.bus.emit({ type: 'workspace', workspace });
    this.deps.log.info({ component: 'workspaces', workspaceId: workspace.id }, `Workspace "${workspace.name}" created`);
    return workspace;
  }

  /** The slug a clone starts from: the source's own, without a suffix an earlier clone added. */
  private cloneSlug(source: Agent, target: Workspace) {
    const from = this.deps.store.workspace(source.workspaceId);
    const suffix = from && from.id !== DEFAULT_WORKSPACE ? `-${slugify(from.name)}` : '';
    const base = suffix && source.slug.endsWith(suffix) ? source.slug.slice(0, -suffix.length) : source.slug;
    return `${base}-${slugify(target.name)}`.slice(0, 40);
  }

  /** Copies agents (and, per options, their memory, schedules, teams, skills and files) into a workspace. */
  clone(target: Workspace, sources: Agent[], options: CloneOptions): CloneResult {
    const { store, bus, scheduler, log } = this.deps;
    if (!sources.length) return { agents: [], teams: [], copying: Promise.resolve() };
    const from = sources[0].workspaceId;
    if (sources.some((a) => a.workspaceId !== from)) throw new Error('Clone agents from one workspace at a time.');

    const pairs: { source: Agent; clone: Agent }[] = [];
    for (const source of sources) {
      const clone = store.createAgent({
        workspaceId: target.id,
        slug: this.cloneSlug(source, target),
        name: source.name,
        role: source.role,
        persona: source.persona,
        model: source.model,
        color: source.color,
        mcpServers: source.mcpServers,
        composioEnabled: source.composioEnabled,
        browserEnabled: source.browserEnabled,
        storyboardEnabled: source.storyboardEnabled,
        ownComputer: source.ownComputer,
      });
      // API keys come along; account sign-ins (OAuth) are made again for the clone.
      for (const id of store.mcpSecretIds(source.id)) {
        const token = store.mcpSecret(source.id, id)?.token;
        if (token) store.saveMcpSecret(clone.id, id, { token });
      }
      pairs.push({ source, clone });
    }
    const slugs = new Map(pairs.map((p) => [p.source.slug.toLowerCase(), p.clone.slug]));
    const ids = new Map(pairs.map((p) => [p.source.id, p.clone.id]));
    const remap = (text: string) => remapMentions(text, slugs);

    for (const pair of pairs) {
      if (pair.source.persona) pair.clone = store.updateAgent(pair.clone.id, { persona: remap(pair.source.persona) });
      bus.emit({ type: 'agent', agent: pair.clone });

      if (options.memories)
        for (const m of store.memories({ agentId: pair.source.id, scope: 'agent', limit: 2000 }).reverse()) {
          const memory = store.addMemory({ agentId: pair.clone.id, kind: m.kind, content: remap(m.content), pinned: m.pinned, createdBy: m.createdBy, source: `cloned:${m.id}` });
          bus.emit({ type: 'memory', memory });
        }

      if (options.schedules)
        for (const s of store.schedules(pair.source.id)) {
          const copy = store.createSchedule({ agentId: pair.clone.id, name: s.name, cron: s.cron, timezone: s.timezone, prompt: remap(s.prompt), createdBy: s.createdBy });
          const paused = store.updateSchedule(copy.id, { enabled: false });
          scheduler.sync(paused);
          bus.emit({ type: 'schedule', schedule: paused });
        }
    }

    if (options.sharedMemories)
      for (const m of store.memories({ scope: 'shared', workspaceId: from, limit: 2000 }).reverse()) {
        const memory = store.addMemory({ agentId: null, workspaceId: target.id, kind: m.kind, content: remap(m.content), pinned: m.pinned, createdBy: m.createdBy, source: `cloned:${m.id}` });
        bus.emit({ type: 'memory', memory });
      }

    const teams: Team[] = [];
    if (options.teams)
      for (const t of store.teams(from)) {
        if (!t.memberIds.every((id) => ids.has(id))) continue;
        const team = store.createTeam({ name: t.name, goal: remap(t.goal), leadId: ids.get(t.leadId)!, memberIds: t.memberIds.map((id) => ids.get(id)!) });
        teams.push(team);
        bus.emit({ type: 'team', team });
      }

    log.info(
      { component: 'workspaces', workspaceId: target.id, from, agents: pairs.length, teams: teams.length, options },
      `Cloned ${pairs.length} agent${pairs.length === 1 ? '' : 's'} into "${target.name}"`,
    );
    const copying = options.skills || options.files ? this.copyHomes(target, pairs, options) : Promise.resolve();
    this.copies.add(copying);
    void copying.finally(() => this.copies.delete(copying));
    return { agents: pairs.map((p) => p.clone), teams, copying };
  }

  /** Copies skills and workspace files between agent computers, one agent at a time. */
  private async copyHomes(target: Workspace, pairs: { source: Agent; clone: Agent }[], options: CloneOptions) {
    const { store, bus, computer, log } = this.deps;
    const problems: string[] = [];
    let copied = 0;
    for (const { source, clone } of pairs) {
      const before = (await computer.status(source).catch(() => null))?.container ?? 'missing';
      try {
        await computer.ensureRunning(source);
        const exists = async (dir: string) => (await computer.exec(source, ['test', '-d', dir])).code === 0;
        const dirs: string[] = [];
        if (options.skills && (await exists(SKILLS_DIR))) dirs.push('.agents/skills');
        if (options.files && (await exists(FILES_DIR))) {
          const kb = Number((await computer.exec(source, ['du', '-sk', FILES_DIR])).stdout.toString().split(/\s/)[0]) || 0;
          if (kb > MAX_COPY_KB) problems.push(`${source.name}: workspace folder is ${Math.round(kb / 1024)} MB, too big to copy; files skipped`);
          else dirs.push('workspace');
        }
        if (!dirs.length) continue;
        const packed = await computer.exec(source, ['tar', '-c', '-f', '-', '-C', HOME, ...dirs], { timeoutMs: 600_000 });
        if (packed.code !== 0) throw new Error(packed.stderr.trim() || 'could not pack files');
        await computer.ensureRunning(clone);
        const unpacked = await computer.exec(clone, ['tar', '-x', '-f', '-', '-C', HOME], { input: packed.stdout, timeoutMs: 600_000 });
        if (unpacked.code !== 0) throw new Error(unpacked.stderr.trim() || 'could not unpack files');
        copied++;
        // A clone nobody asked to run goes back to "no computer yet"; its files stay in its volume.
        if (store.agent(clone.id)?.desired !== 'running') await computer.remove(clone).catch(() => undefined);
      } catch (error) {
        problems.push(`${source.name}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        // Leave the original as it was.
        if (before !== 'running' && store.agent(source.id)?.desired !== 'running')
          await (before === 'missing' ? computer.remove(source) : computer.stop(source)).catch(() => undefined);
      }
    }
    const what = [options.skills && 'skills', options.files && 'files'].filter(Boolean).join(' and ');
    const notification = store.addNotification({
      agentId: null,
      level: problems.length ? 'warning' : 'success',
      title: problems.length ? `Workspace "${target.name}": some ${what} were not copied` : `Workspace "${target.name}" is ready`,
      body: problems.length ? problems.join('\n') : `Copied ${what} for ${copied} agent${copied === 1 ? '' : 's'}.`,
      runId: null,
    });
    bus.emit({ type: 'notification', notification });
    log[problems.length ? 'warn' : 'info']({ component: 'workspaces', workspaceId: target.id, problems }, `Clone copy finished for "${target.name}"`);
  }

  /** Resolves when every background copy has finished. */
  async idle() {
    while (this.copies.size) await Promise.all([...this.copies]);
  }

  /** Deletes an agent with everything attached: runs, schedules, channels and its computer. */
  async removeAgent(agent: Agent, options: { purge?: boolean } = {}) {
    const { store, bus, computer, runs, scheduler, channels, log } = this.deps;
    for (const id of runs.activeRunIds()) {
      const run = store.getRun(id);
      if (run?.agentId === agent.id) await runs.cancel(id).catch(() => undefined);
    }
    for (const schedule of store.schedules(agent.id)) scheduler.remove(schedule.id);
    for (const channel of store.channels(agent.id)) await channels.remove(channel.id).catch(() => undefined);
    await computer.remove(agent, options);
    store.deleteAgent(agent.id);
    bus.emit({ type: 'agent_deleted', agentId: agent.id });
    log.warn({ component: 'agents', agentId: agent.id, purge: !!options.purge }, `Agent deleted: ${agent.name}`);
  }

  /** Deletes a workspace and all of its agents. The last workspace cannot be deleted. */
  async remove(id: string, options: { purge?: boolean; force?: boolean } = {}) {
    const { store, bus, log } = this.deps;
    const workspace = store.workspace(id);
    if (!workspace) throw new Error('Workspace not found.');
    if (!options.force && store.workspaces().length <= 1) throw new Error('This is your only workspace. Create another one before deleting it.');
    for (const agent of store.agents(id)) await this.removeAgent(agent, options);
    store.deleteWorkspace(id);
    bus.emit({ type: 'workspace_deleted', workspaceId: id });
    log.warn({ component: 'workspaces', workspaceId: id }, `Workspace "${workspace.name}" deleted`);
  }
}
