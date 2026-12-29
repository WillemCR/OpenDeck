import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { HOME, type Computer } from './computer.ts';
import type { Agent, Skill } from '../shared/types.ts';
import { writeSkillDir, type SkillFile, type SkillPackage } from './skill-import.ts';

/** Where shared skills live on each agent's computer. Codex finds skill folders nested under ~/.codex/skills
 * (next to its own .system skills); the agent's own skills live in ~/.agents/skills. */
export const SHARED_PLUGIN_DIR = `${HOME}/.codex/skills/opendeck-shared`;
const MAX_FILE = 5 * 1024 * 1024;
const MAX_TOTAL = 50 * 1024 * 1024;

export const describeSkill = (content: string) => /^description:\s*(.+)$/m.exec(content)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';

/**
 * Skills every agent can use. They are kept in AgentDeck's data folder and copied into each
 * agent's computer as a Claude Code plugin before a run, only when they changed.
 */
export class SharedSkills {
  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private skillDir(name: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error('Use lowercase letters, numbers and dashes.');
    return path.join(this.dir, name);
  }

  list(): Skill[] {
    return fs
      .readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(this.dir, d.name, 'SKILL.md')))
      .map((d) => {
        const content = fs.readFileSync(path.join(this.dir, d.name, 'SKILL.md'), 'utf8');
        const files = this.files(d.name);
        return { name: d.name, description: describeSkill(content), content, files: files.map((f) => f.rel), scripts: files.filter((f) => f.executable && f.rel !== 'SKILL.md').map((f) => f.rel) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): Skill | null {
    return this.list().find((s) => s.name === name) ?? null;
  }

  save(name: string, content: string) {
    const dir = this.skillDir(name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
  }

  remove(name: string) {
    fs.rmSync(this.skillDir(name), { recursive: true, force: true });
  }

  /** Replaces a shared skill with a whole skill folder packed as a tar archive (from an agent). */
  async importTar(name: string, archive: Buffer) {
    const dir = this.skillDir(name);
    const staging = `${dir}.incoming-${process.pid}`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    try {
      await new Promise<void>((resolve, reject) => {
        // --strip-components drops the folder name inside the archive; tar refuses absolute and ../ paths.
        const child = execFile('tar', ['-x', '-f', '-', '-C', staging, '--strip-components', '1', '--no-same-owner'], (error) => (error ? reject(error) : resolve()));
        child.stdin?.end(archive);
      });
      if (!fs.existsSync(path.join(staging, 'SKILL.md'))) throw new Error('That skill has no SKILL.md.');
      for (const f of walk(staging)) {
        const st = fs.lstatSync(f);
        if (st.isSymbolicLink()) fs.rmSync(f);
      }
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(staging, dir);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /** Installs (or replaces) a whole skill folder. */
  installPackage(skill: SkillPackage) {
    const dir = this.skillDir(skill.name);
    const staging = `${dir}.incoming-${process.pid}`;
    fs.rmSync(staging, { recursive: true, force: true });
    try {
      writeSkillDir(staging, skill.files);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(staging, dir);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /** A shared skill's files, for download or copying to an agent. */
  read(name: string): SkillFile[] {
    this.skillDir(name);
    return this.files(name).map((f) => ({ rel: f.rel, data: fs.readFileSync(f.abs), executable: f.executable }));
  }

  private files(name: string): { rel: string; abs: string; executable: boolean }[] {
    const root = path.join(this.dir, name);
    return walk(root)
      .map((abs) => ({ abs, st: fs.lstatSync(abs) }))
      .filter(({ st }) => st.isFile() && st.size <= MAX_FILE)
      .map(({ abs, st }) => ({ rel: path.relative(root, abs).split(path.sep).join('/'), abs, executable: (st.mode & 0o111) !== 0 }))
      .sort((a, b) => (a.rel === 'SKILL.md' ? -1 : b.rel === 'SKILL.md' ? 1 : a.rel.localeCompare(b.rel)));
  }

  /** Everything that goes onto an agent's computer, as paths relative to the plugin folder. */
  bundle(): { rel: string; data: Buffer; executable?: boolean }[] {
    const skills = this.list();
    if (!skills.length) return [];
    const out: { rel: string; data: Buffer; executable?: boolean }[] = [];
    let total = 0;
    for (const skill of skills)
      for (const f of this.files(skill.name)) {
        const data = fs.readFileSync(f.abs);
        total += data.length;
        if (total > MAX_TOTAL) break;
        out.push({ rel: `${skill.name}/${f.rel}`, data, executable: f.executable });
      }
    return out;
  }

  hash(bundle = this.bundle()): string {
    if (!bundle.length) return '';
    const h = createHash('sha256');
    for (const f of [...bundle].sort((a, b) => a.rel.localeCompare(b.rel))) h.update(f.rel).update(f.executable ? '\x01' : '\0').update(f.data).update('\0');
    return h.digest('hex');
  }

  /**
   * Makes the agent's copy match. Returns the plugin folder to pass to `claude --plugin-dir`,
   * or null when there are no shared skills.
   */
  async syncTo(agent: Agent, computer: Computer): Promise<string | null> {
    const bundle = this.bundle();
    const want = this.hash(bundle);
    const have = await computer
      .readFile(agent, `${SHARED_PLUGIN_DIR}/.hash`)
      .then((b) => b.toString('utf8').trim())
      .catch(() => '');
    if (want !== have) {
      await computer.exec(agent, ['rm', '-rf', '--', SHARED_PLUGIN_DIR]);
      for (const f of bundle) await computer.writeFile(agent, `${SHARED_PLUGIN_DIR}/${f.rel}`, f.data);
      const runnable = bundle.filter((f) => f.executable).map((f) => `${SHARED_PLUGIN_DIR}/${f.rel}`);
      if (runnable.length) await computer.exec(agent, ['chmod', '+x', '--', ...runnable]);
      if (want) await computer.writeFile(agent, `${SHARED_PLUGIN_DIR}/.hash`, want);
    }
    return want ? SHARED_PLUGIN_DIR : null;
  }
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const abs = path.join(dir, d.name);
    if (d.isSymbolicLink()) return [abs];
    return d.isDirectory() ? walk(abs) : [abs];
  });
}
