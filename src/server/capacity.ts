import type { Logger } from 'pino';
import type { Store } from './db.ts';
import type { Computer } from './computer.ts';
import type { Settings } from './settings.ts';
import type { Accounts } from './accounts.ts';
import type { Bus } from './bus.ts';
import type { Agent } from '../shared/types.ts';

/**
 * Keeps the server inside its means. Agent computers only run while they are needed: a computer
 * with no run and no open desktop stops after a while, and starts again on the next message,
 * schedule or channel message. At most a set number of computers run at once, and a person can
 * only hold a few of them; when the server is full, the oldest idle computer makes room, or the
 * run waits in line.
 */
export class Capacity {
  private lastActive = new Map<string, number>();
  private desks = new Map<string, number>();
  private lock: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private deps: {
      store: Store;
      computer: Computer;
      settings: Settings;
      accounts: Accounts;
      log: Logger;
      bus: Bus;
      /** True while the agent has a run in progress or waiting. */
      busy: (agentId: string) => boolean;
    },
  ) {}

  /** One computer per own-computer agent, one per workspace for agents that share. */
  key(agent: Agent) {
    return agent.ownComputer ? `a:${agent.id}` : `w:${agent.workspaceId}`;
  }
  touch(agent: Agent) {
    this.lastActive.set(this.key(agent), Date.now());
  }
  deskOpened(agent: Agent) {
    this.desks.set(this.key(agent), (this.desks.get(this.key(agent)) ?? 0) + 1);
    this.touch(agent);
  }
  deskClosed(agent: Agent) {
    const n = (this.desks.get(this.key(agent)) ?? 1) - 1;
    if (n > 0) this.desks.set(this.key(agent), n);
    else this.desks.delete(this.key(agent));
    this.touch(agent);
  }

  /** Every computer, with the agents on it, and whether it is running. */
  private async computers() {
    const groups = new Map<string, Agent[]>();
    for (const agent of this.deps.store.agents()) {
      const list = groups.get(this.key(agent)) ?? [];
      list.push(agent);
      groups.set(this.key(agent), list);
    }
    const out: Array<{ key: string; agents: Agent[]; owner: string | null; running: boolean }> = [];
    for (const [key, agents] of groups) {
      const status = await this.deps.computer.status(agents[0]).catch(() => null);
      const running = status?.container === 'running' || status?.container === 'restarting';
      if (running && !this.lastActive.has(key)) this.lastActive.set(key, Date.now());
      out.push({ key, agents, owner: this.deps.accounts.ownerOfAgent(agents[0].id), running });
    }
    return out;
  }

  private idle(entry: { key: string; agents: Agent[] }, now = Date.now()) {
    if (entry.agents.some((a) => this.deps.busy(a.id))) return false;
    if (this.desks.get(entry.key)) return false;
    return now - (this.lastActive.get(entry.key) ?? now) >= 60_000;
  }

  private async park(entry: { key: string; agents: Agent[] }, why: string) {
    for (const agent of entry.agents) if (agent.desired === 'running') this.deps.store.updateAgent(agent.id, { desired: 'stopped' });
    await this.deps.computer.stop(entry.agents[0], { force: true });
    this.lastActive.delete(entry.key);
    this.deps.log.info({ component: 'capacity', computer: entry.key, agents: entry.agents.map((a) => a.id) }, `Computer stopped: ${why}`);
    for (const agent of entry.agents) {
      const status = await this.deps.computer.status(agent).catch(() => null);
      if (status)
        this.deps.bus.emit({
          type: 'status',
          status: { agentId: agent.id, container: status.container, health: status.health, desktopPort: status.desktopPort, startedAt: status.startedAt, busy: false, queued: 0, lastError: null },
        });
    }
  }

  /**
   * Makes room for the agent's computer and starts it. Waits in line while the server or the
   * person is at their limit and nothing idle can make room. Throws when `wait` is false and
   * there is no room.
   */
  async start(agent: Agent, options: { wait: boolean; note?: (message: string) => void; cancelled?: () => boolean } = { wait: true }) {
    const deadline = Date.now() + this.deps.settings.maxRunMinutes() * 60_000;
    let noted = false;
    for (;;) {
      const room = await this.serial(() => this.claim(agent));
      if (room === true) return;
      if (!options.wait) throw new Error(room);
      if (options.cancelled?.()) throw new Error('Cancelled while waiting for a computer.');
      if (Date.now() > deadline) throw new Error(`No computer became free in time. ${room}`);
      if (!noted) {
        options.note?.(`${room} Waiting for one to free up.`);
        noted = true;
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => undefined);
    return next;
  }

  /** true when the computer is running now, otherwise why there is no room. */
  private async claim(agent: Agent): Promise<true | string> {
    const key = this.key(agent);
    this.touch(agent);
    const all = await this.computers();
    const mine = all.find((c) => c.key === key);
    if (mine?.running) {
      await this.deps.computer.ensureRunning(agent);
      return true;
    }
    const owner = this.deps.accounts.ownerOfAgent(agent.id);
    const admin = owner ? this.deps.accounts.user(owner)?.role === 'admin' : false;
    const running = all.filter((c) => c.running && c.key !== key);
    const byAge = (list: typeof running) => list.filter((c) => this.idle(c)).sort((a, b) => (this.lastActive.get(a.key) ?? 0) - (this.lastActive.get(b.key) ?? 0));
    const perPerson = this.deps.settings.computersPerPerson();
    const theirs = running.filter((c) => c.owner === owner);
    if (!admin && perPerson && theirs.length >= perPerson) {
      const spare = byAge(theirs)[0];
      if (!spare) return `You have ${theirs.length} computers working at once, the most allowed.`;
      await this.park(spare, 'making room for another of the same person');
    }
    const max = this.deps.settings.maxComputers();
    const stillRunning = (await this.computers()).filter((c) => c.running && c.key !== key);
    if (max && stillRunning.length >= max) {
      const spare = byAge(stillRunning)[0];
      if (!spare) return `All ${max} computers on this server are busy.`;
      await this.park(spare, 'making room on a full server');
    }
    await this.deps.computer.ensureRunning(agent);
    this.touch(agent);
    return true;
  }

  /** Stops computers nobody has used for a while. */
  async sweep() {
    const minutes = this.deps.settings.idleMinutes();
    if (!minutes) return;
    const now = Date.now();
    for (const entry of await this.computers()) {
      if (!entry.running || !this.idle(entry, now)) continue;
      if (now - (this.lastActive.get(entry.key) ?? now) < minutes * 60_000) continue;
      await this.park(entry, `idle for ${minutes} minutes`).catch((error) => this.deps.log.warn({ component: 'capacity', err: error }, 'Could not stop an idle computer'));
    }
  }

  startSweeping(intervalMs = 60_000) {
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), intervalMs);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}
