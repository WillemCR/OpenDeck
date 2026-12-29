import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { unzipSync, zipSync } from 'fflate';
import { HOME, type Computer } from './computer.ts';
import type { Agent } from '../shared/types.ts';

/** Where an agent's own skills live on its computer. */
export const AGENT_SKILLS_DIR = `${HOME}/.agents/skills`;

export const SKILL_LIMITS = {
  file: 25 * 1024 * 1024,
  total: 100 * 1024 * 1024,
  files: 2000,
};

/** One uploaded file. `path` is the file name, or its path inside a dropped folder. */
export interface Upload {
  path: string;
  data: Buffer;
}

export interface SkillFile {
  rel: string;
  data: Buffer;
  executable: boolean;
}

/** A skill folder ready to install. */
export interface SkillPackage {
  name: string;
  description: string;
  files: SkillFile[];
  size: number;
  /** Files the agent can run, such as scripts/build.py. */
  scripts: string[];
  /** Things we fixed or skipped on the way in, in plain words. */
  notes: string[];
}

const JUNK = /(^|\/)(__MACOSX|\.DS_Store|\._[^/]*|\.git|node_modules|__pycache__|\.venv|venv|Thumbs\.db|desktop\.ini)(\/|$)/i;
const RUNNABLE = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php)$/i;

const isZip = (data: Buffer) => data.length > 4 && data[0] === 0x50 && data[1] === 0x4b && (data[2] === 0x03 || data[2] === 0x05);

/** Lowercase letters, numbers and dashes, as Claude Code expects. */
export function skillSlug(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
}

export function frontmatter(content: string): Record<string, string> {
  const block = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (!block) return {};
  const out: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (m) out[m[1].toLowerCase()] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Turns a path from a zip or a dropped folder into a safe relative path, or null to skip it. */
function cleanPath(raw: string): string | null {
  const p = raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!p || p.endsWith('/') || p.startsWith('/') || /^[a-z]:/i.test(p)) return null;
  const parts = p.split('/').filter(Boolean);
  if (parts.some((s) => s === '..' || s === '.')) return null;
  return parts.join('/');
}

/** Expands zips (.zip and .skill) and keeps everything else as is. */
function expand(uploads: Upload[], notes: string[]): Upload[] {
  const out: Upload[] = [];
  let total = 0;
  const add = (file: Upload) => {
    if (out.length >= SKILL_LIMITS.files) throw new Error(`That is more than ${SKILL_LIMITS.files} files. Upload one skill at a time.`);
    total += file.data.length;
    if (total > SKILL_LIMITS.total) throw new Error(`Skills can be up to ${SKILL_LIMITS.total / 1024 / 1024} MB in total.`);
    out.push(file);
  };
  for (const upload of uploads) {
    const at = cleanPath(upload.path);
    if (!at) continue;
    if (!isZip(upload.data)) {
      if (JUNK.test(at)) continue;
      if (upload.data.length > SKILL_LIMITS.file) {
        notes.push(`Skipped ${at}: larger than ${SKILL_LIMITS.file / 1024 / 1024} MB.`);
        continue;
      }
      add({ path: at, data: upload.data });
      continue;
    }
    // An archive unpacks into a folder named after it, so a SKILL.md at its top level still has a name.
    const base = path.posix.basename(at).replace(/\.(zip|skill)$/i, '');
    let declared = 0;
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(upload.data, {
        filter: (f) => {
          const clean = cleanPath(f.name);
          if (!clean || JUNK.test(clean)) return false;
          if (f.originalSize > SKILL_LIMITS.file) {
            notes.push(`Skipped ${clean}: larger than ${SKILL_LIMITS.file / 1024 / 1024} MB.`);
            return false;
          }
          declared += f.originalSize;
          if (declared > SKILL_LIMITS.total) throw new Error(`That archive unpacks to more than ${SKILL_LIMITS.total / 1024 / 1024} MB.`);
          return true;
        },
      });
    } catch (error) {
      if (error instanceof Error && /unpacks to more/.test(error.message)) throw error;
      throw new Error(`Could not open ${path.posix.basename(at)}: it is not a readable zip archive.`);
    }
    for (const [name, data] of Object.entries(entries)) {
      const clean = cleanPath(name);
      if (!clean) continue;
      if (data.length > SKILL_LIMITS.file) throw new Error(`${clean} unpacks to more than ${SKILL_LIMITS.file / 1024 / 1024} MB.`);
      add({ path: `${base}/${clean}`, data: Buffer.from(data) });
    }
  }
  return out;
}

const isSkillFile = (p: string) => path.posix.basename(p).toLowerCase() === 'skill.md';

/**
 * Reads uploaded skills: .skill or .zip archives, a dropped folder, or a lone SKILL.md (or any
 * Markdown file). Every folder with a SKILL.md becomes one skill, with all of its files.
 */
export function readSkillUploads(uploads: Upload[]): SkillPackage[] {
  const notes: string[] = [];
  let files = expand(uploads, notes);
  if (!files.length) throw new Error('Nothing to add. Upload a .skill or .zip file, a SKILL.md, or a skill folder.');

  let roots = [...new Set(files.filter((f) => isSkillFile(f.path)).map((f) => path.posix.dirname(f.path)))];
  if (!roots.length) {
    const markdown = files.filter((f) => /\.(md|markdown)$/i.test(f.path));
    if (markdown.length !== 1) throw new Error('No SKILL.md found. A skill is a folder with a SKILL.md file in it.');
    // A single Markdown file is the skill itself.
    const only = markdown[0];
    const name = skillSlug(frontmatter(only.data.toString('utf8')).name || path.posix.basename(only.path).replace(/\.(md|markdown)$/i, '')) || 'skill';
    const dir = path.posix.dirname(only.path);
    files = files.map((f) => (f === only ? { ...f, path: `${dir === '.' ? name : dir}/SKILL.md` } : f));
    roots = [dir === '.' ? name : dir];
  }
  // A SKILL.md inside another skill (an example, a template) belongs to the outer skill.
  roots.sort((a, b) => a.length - b.length);
  roots = roots.filter((root, i) => !roots.slice(0, i).some((outer) => outer === '.' || root.startsWith(`${outer}/`)));

  const used = new Set<string>();
  return roots.map((root) => {
    const inside = files.filter((f) => root === '.' || f.path.startsWith(`${root}/`));
    const own = inside.map((f) => ({ rel: root === '.' ? f.path : f.path.slice(root.length + 1), data: f.data }));
    const skillMd = own.find((f) => !f.rel.includes('/') && isSkillFile(f.rel))!;
    skillMd.rel = 'SKILL.md';
    const skillNotes: string[] = [];
    let content = skillMd.data.toString('utf8');
    const meta = frontmatter(content);
    const base = skillSlug(meta.name ?? '') || skillSlug(path.posix.basename(root === '.' ? 'skill' : root)) || 'skill';
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base.slice(0, 60)}-${n}`;
    used.add(name);
    let description = meta.description ?? '';
    if (!meta.name || !meta.description) {
      // Claude Code needs a name and a description to know when to use a skill.
      const body = content.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
      description ||=
        body
          .split(/\r?\n\s*\r?\n/)
          .map((p) => p.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').trim())
          .find((p) => p.length > 0)
          ?.slice(0, 300) ?? `Use the ${name} skill.`;
      const fields = { ...meta, name, description };
      content = `---\n${Object.entries(fields)
        .map(([k, v]) => `${k}: ${/[:#]/.test(v) ? JSON.stringify(v) : v}`)
        .join('\n')}\n---\n\n${body.replace(/^\s+/, '')}`;
      skillMd.data = Buffer.from(content);
      skillNotes.push('Added the name and description header Claude Code needs.');
    } else if (meta.name !== name) {
      content = content.replace(/^(﻿?---\r?\n[\s\S]*?^name:\s*).*$/m, `$1${name}`);
      skillMd.data = Buffer.from(content);
      skillNotes.push(`Renamed to ${name} (lowercase letters, numbers and dashes).`);
    }
    const withMode = own.map((f) => ({
      ...f,
      executable: f.rel !== 'SKILL.md' && (f.rel.startsWith('scripts/') || RUNNABLE.test(f.rel) || f.data.subarray(0, 2).toString() === '#!'),
    }));
    return {
      name,
      description,
      files: withMode.sort((a, b) => (a.rel === 'SKILL.md' ? -1 : b.rel === 'SKILL.md' ? 1 : a.rel.localeCompare(b.rel))),
      size: withMode.reduce((sum, f) => sum + f.data.length, 0),
      scripts: withMode.filter((f) => f.executable).map((f) => f.rel),
      notes: [...skillNotes, ...notes],
    };
  });
}

/** Packs a skill as a zip with the skill folder at the top, the way Claude exports .skill files. */
export function zipSkill(name: string, files: { rel: string; data: Buffer }[]): Buffer {
  return Buffer.from(zipSync(Object.fromEntries(files.map((f) => [`${name}/${f.rel}`, new Uint8Array(f.data)])), { level: 6 }));
}

function run(cmd: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // COPYFILE_DISABLE stops macOS tar from adding ._ metadata files.
    const child = execFile(cmd, args, { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, env: { ...process.env, COPYFILE_DISABLE: '1' } }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.toString().trim() || error.message)) : resolve(stdout),
    );
    if (input) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/** Writes a skill folder to disk, scripts marked runnable. */
export function writeSkillDir(dir: string, files: SkillFile[]) {
  for (const f of files) {
    const target = path.join(dir, ...f.rel.split('/'));
    if (!target.startsWith(dir + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.data, { mode: f.executable ? 0o755 : 0o644 });
  }
}

/** Installs (or replaces) a skill folder in an agent's ~/.claude/skills. */
export async function installOnAgent(computer: Computer, agent: Agent, skill: SkillPackage) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-skill-'));
  try {
    writeSkillDir(path.join(tmp, skill.name), skill.files);
    const packed = await run('tar', ['-c', '-f', '-', '-C', tmp, skill.name]);
    await computer.ensureRunning(agent);
    const target = `${AGENT_SKILLS_DIR}/${skill.name}`;
    const result = await computer.exec(
      agent,
      ['sh', '-c', 'rm -rf -- "$1" && mkdir -p "$2" && tar -x -f - -C "$2" --no-same-owner --exclude="._*"', 'sh', target, AGENT_SKILLS_DIR],
      { input: packed, timeoutMs: 300_000 },
    );
    if (result.code !== 0) throw new Error(result.stderr.trim() || 'could not unpack the skill');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Reads one of an agent's skill folders back as files. */
export async function readAgentSkill(computer: Computer, agent: Agent, name: string): Promise<SkillFile[]> {
  const packed = await computer.exec(agent, ['tar', '-c', '-f', '-', '-C', AGENT_SKILLS_DIR, '--', name], { timeoutMs: 120_000 });
  if (packed.code !== 0) throw new Error(`Could not read the skill ${name}: ${packed.stderr.trim() || 'not found'}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-skill-'));
  try {
    await run('tar', ['-x', '-f', '-', '-C', tmp, '--no-same-owner'], packed.stdout);
    const root = path.join(tmp, name);
    const out: SkillFile[] = [];
    const walk = (dir: string) => {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, d.name);
        if (d.isSymbolicLink()) continue;
        if (d.isDirectory()) walk(abs);
        else if (d.isFile()) {
          const st = fs.statSync(abs);
          out.push({ rel: path.relative(root, abs).split(path.sep).join('/'), data: fs.readFileSync(abs), executable: (st.mode & 0o111) !== 0 });
        }
      }
    };
    if (fs.existsSync(root)) walk(root);
    return out;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
