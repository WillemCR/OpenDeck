import type { Store } from './db.ts';
import type { SettingsView } from '../shared/types.ts';
import { composioMode } from './composio.ts';

const hint = (value: string | null) => (value ? `…${value.slice(-4)}` : null);

/** Owner-level settings. Secrets are stored locally and only ever shown masked. */
export class Settings {
  constructor(private store: Store) {}

  composioKey(): string | null {
    return this.store.setting('composio_key') || process.env.COMPOSIO_API_KEY || null;
  }
  defaultModel(): string {
    return this.store.setting('default_model') ?? '';
  }
  maxRunMinutes(): number {
    return Number(this.store.setting('max_run_minutes') ?? 60) || 60;
  }
  /** Where the internet reaches this AgentDeck (a tunnel), for webhook channels. */
  publicUrl(): string {
    return (this.store.setting('public_url') ?? '').replace(/\/+$/, '');
  }
  /** Agent computers running at once on this server (0 = no limit). */
  maxComputers(): number {
    return Math.max(0, Number(this.store.setting('max_computers') ?? 4) || 0);
  }
  /** Computers one person may have running at once (0 = no limit). Admins are not limited. */
  computersPerPerson(): number {
    return Math.max(0, Number(this.store.setting('computers_per_person') ?? 2) || 0);
  }
  /** Minutes without a run or an open desktop before a computer stops (0 = never). */
  idleMinutes(): number {
    return Math.max(0, Number(this.store.setting('idle_minutes') ?? 15) || 0);
  }
  /** CPU cores each agent computer may use. */
  agentCpus(): number {
    return Math.max(0.25, Number(this.store.setting('agent_cpus') ?? 1) || 1);
  }
  agentMemoryMb(): number {
    return Number(this.store.setting('agent_memory_mb') ?? 3072) || 3072;
  }

  update(patch: {
    composioKey?: string | null;
    defaultModel?: string;
    maxRunMinutes?: number;
    agentMemoryMb?: number;
    publicUrl?: string;
    maxComputers?: number;
    computersPerPerson?: number;
    idleMinutes?: number;
    agentCpus?: number;
  }) {
    const clamp = (v: number, lo: number, hi: number) => String(Math.min(Math.max(v, lo), hi));
    if (patch.maxComputers !== undefined) this.store.setSetting('max_computers', clamp(Math.round(patch.maxComputers), 0, 500));
    if (patch.computersPerPerson !== undefined) this.store.setSetting('computers_per_person', clamp(Math.round(patch.computersPerPerson), 0, 100));
    if (patch.idleMinutes !== undefined) this.store.setSetting('idle_minutes', clamp(Math.round(patch.idleMinutes), 0, 24 * 60));
    if (patch.agentCpus !== undefined) this.store.setSetting('agent_cpus', clamp(Math.round(patch.agentCpus * 4) / 4, 0.25, 64));
    if (patch.publicUrl !== undefined) this.store.setSetting('public_url', patch.publicUrl.trim() || null);
    if (patch.composioKey !== undefined) this.store.setSetting('composio_key', patch.composioKey?.trim() || null);
    if (patch.defaultModel !== undefined) this.store.setSetting('default_model', patch.defaultModel.trim());
    if (patch.maxRunMinutes !== undefined)
      this.store.setSetting('max_run_minutes', String(Math.min(Math.max(Math.round(patch.maxRunMinutes), 1), 24 * 60)));
    if (patch.agentMemoryMb !== undefined)
      this.store.setSetting('agent_memory_mb', String(Math.min(Math.max(Math.round(patch.agentMemoryMb), 1024), 65536)));
  }

  view(imageReady: boolean, imageName: string): SettingsView {
    return {
      composioKeySet: !!this.composioKey(),
      composioKeyHint: hint(this.composioKey()),
      composioMode: this.composioKey() ? composioMode(this.composioKey()!) : null,
      defaultModel: this.defaultModel(),
      maxRunMinutes: this.maxRunMinutes(),
      agentMemoryMb: this.agentMemoryMb(),
      maxComputers: this.maxComputers(),
      computersPerPerson: this.computersPerPerson(),
      idleMinutes: this.idleMinutes(),
      agentCpus: this.agentCpus(),
      publicUrl: this.publicUrl(),
      imageReady,
      imageName,
    };
  }
}
