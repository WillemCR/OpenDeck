import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { zipSync, unzipSync } from 'fflate';
import { testApi as createApi } from './helpers/harness.ts';
import { readSkillUploads, skillSlug } from '../src/server/skill-import.ts';
import { harness, type Harness } from './helpers/harness.ts';

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
});

const SKILL = (name: string, description = 'Use when making reports.') => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nRun scripts/build.py.\n`;
const zip = (files: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, new TextEncoder().encode(v)]))));
const up = (path: string, data: string | Buffer) => ({ path, data: Buffer.isBuffer(data) ? data : Buffer.from(data) });

describe('reading uploaded skills', () => {
  it('reads a .skill archive with the skill folder inside, scripts and references included', () => {
    const [skill] = readSkillUploads([
      up(
        'report-maker.skill',
        zip({
          'report-maker/SKILL.md': SKILL('report-maker'),
          'report-maker/scripts/build.py': 'print("hi")',
          'report-maker/references/style.md': '# Style',
          'report-maker/assets/logo.png': '\x89PNG',
          '__MACOSX/report-maker/._SKILL.md': 'junk',
          'report-maker/.DS_Store': 'junk',
        }),
      ),
    ]);
    expect(skill.name).toBe('report-maker');
    expect(skill.description).toBe('Use when making reports.');
    expect(skill.files.map((f) => f.rel)).toEqual(['SKILL.md', 'assets/logo.png', 'references/style.md', 'scripts/build.py']);
    expect(skill.scripts).toEqual(['scripts/build.py']);
    expect(skill.notes).toEqual([]);
  });

  it('reads a zip with SKILL.md at the top, named after the archive when SKILL.md has no name', () => {
    const [skill] = readSkillUploads([up('Brand Voice.zip', zip({ 'SKILL.md': '# Brand voice\n\nWrite short sentences.\n', 'examples/good.md': 'Yes.' }))]);
    expect(skill.name).toBe('brand-voice');
    expect(skill.description).toBe('Brand voice');
    const md = skill.files[0].data.toString();
    expect(md).toMatch(/^---\nname: brand-voice\ndescription: Brand voice\n---/);
    expect(skill.notes[0]).toMatch(/name and description/);
    expect(skill.files.map((f) => f.rel)).toEqual(['SKILL.md', 'examples/good.md']);
  });

  it('finds several skills in one archive, and keeps a SKILL.md inside another skill as part of it', () => {
    const skills = readSkillUploads([
      up(
        'pack.zip',
        zip({
          'skills/a/SKILL.md': SKILL('alpha'),
          'skills/b/SKILL.md': SKILL('beta'),
          'skills/b/templates/child/SKILL.md': 'a template',
          'README.md': 'not a skill',
        }),
      ),
    ]);
    expect(skills.map((s) => s.name)).toEqual(['alpha', 'beta']);
    expect(skills[1].files.map((f) => f.rel)).toEqual(['SKILL.md', 'templates/child/SKILL.md']);
  });

  it('reads a dropped folder and a lone Markdown file', () => {
    const [folder] = readSkillUploads([up('My Skill/SKILL.md', SKILL('My Skill')), up('My Skill/scripts/run.sh', '#!/bin/sh\necho hi'), up('My Skill/notes.txt', 'n')]);
    expect(folder.name).toBe('my-skill');
    expect(folder.notes[0]).toMatch(/Renamed to my-skill/);
    expect(folder.files[0].data.toString()).toMatch(/^---\nname: my-skill\n/m);
    expect(folder.scripts).toEqual(['scripts/run.sh']);

    const [lone] = readSkillUploads([up('meeting-notes.md', '# Meeting notes\n\nSummarise every meeting in five bullets.')]);
    expect(lone.name).toBe('meeting-notes');
    expect(lone.files.map((f) => f.rel)).toEqual(['SKILL.md']);
  });

  it('refuses paths that climb out of the skill, uploads without a skill, and oversized archives', () => {
    const [skill] = readSkillUploads([up('x.zip', zip({ 'x/SKILL.md': SKILL('x'), '../../etc/passwd': 'no', '/abs/file': 'no', 'x/ok.md': 'ok' }))]);
    expect(skill.files.map((f) => f.rel)).toEqual(['SKILL.md', 'ok.md']);
    expect(() => readSkillUploads([up('a.txt', 'hello'), up('b.txt', 'there')])).toThrow(/No SKILL\.md/);
    expect(() => readSkillUploads([up('bad.zip', Buffer.from('PK\x03\x04garbage'))])).toThrow(/not a readable zip/);
    const big = Buffer.from(zipSync({ 'big/SKILL.md': new Uint8Array(30 * 1024 * 1024) }));
    const [trimmed] = readSkillUploads([up('big.zip', big), up('big/README.md', '# Big\n\nA skill.')]);
    expect(trimmed.notes.some((n) => /larger than/.test(n))).toBe(true);
  });

  it('makes names Claude Code accepts', () => {
    expect(skillSlug('PDF Tools (v2)!')).toBe('pdf-tools-v2');
    expect(skillSlug('---')).toBe('');
  });
});

describe('adding skills over the API', () => {
  const form = (files: [string, Buffer | string][]) => {
    const f = new FormData();
    for (const [path, data] of files) {
      f.append('files', new File([Buffer.isBuffer(data) ? new Uint8Array(data) : data], path.split('/').pop()!));
      f.append('paths', path);
    }
    return f;
  };

  it('previews an upload, then installs it as a shared skill and on chosen agents, scripts runnable', async () => {
    h = harness();
    const app = createApi(h.platform);
    const writer = h.platform.store.createAgent({ name: 'Writer' });
    const other = h.platform.store.createAgent({ name: 'Other' });
    const archive = zip({ 'report-maker/SKILL.md': SKILL('report-maker'), 'report-maker/scripts/build.py': '#!/usr/bin/env python3\nprint(1)', 'report-maker/references/style.md': '# Style' });

    const preview = await app.request('/api/skills/import', { method: 'POST', headers: { 'x-agentdeck': '1' }, body: form([['report-maker.skill', archive]]) });
    expect(preview.status).toBe(200);
    const { id, skills } = (await preview.json()) as { id: string; skills: { name: string; files: string[]; scripts: string[]; sharedExists: boolean }[] };
    expect(skills).toMatchObject([{ name: 'report-maker', scripts: ['scripts/build.py'], sharedExists: false }]);

    const none = await app.request(`/api/skills/import/${id}/install`, { method: 'POST', headers: { 'x-agentdeck': '1', 'Content-Type': 'application/json' }, body: '{}' });
    expect(none.status).toBe(400);

    const res = await app.request(`/api/skills/import/${id}/install`, {
      method: 'POST',
      headers: { 'x-agentdeck': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ shared: true, agentIds: [writer.id] }),
    });
    const { results } = (await res.json()) as { results: { ok: boolean; target: string }[] };
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.map((r) => r.target)).toEqual(['shared', writer.id]);

    // Shared: the whole folder, listed with its scripts.
    const shared = h.platform.skillsFor(h.ownerId).get('report-maker')!;
    expect(shared.files).toEqual(['SKILL.md', 'references/style.md', 'scripts/build.py']);
    expect(shared.scripts).toEqual(['scripts/build.py']);
    // On the agent's computer, with the script runnable.
    const computer = h.computer;
    const script = computer.local(writer, '/home/agent/.agents/skills/report-maker/scripts/build.py');
    expect(fs.readFileSync(script, 'utf8')).toMatch(/print\(1\)/);
    expect(fs.statSync(script).mode & 0o111).not.toBe(0);
    expect(fs.existsSync(computer.local(writer, '/home/agent/.agents/skills/report-maker/references/style.md'))).toBe(true);
    expect(fs.existsSync(computer.local(other, '/home/agent/.agents/skills/report-maker'))).toBe(false);
    // No macOS ._ metadata files sneak in on the way.
    expect(fs.readdirSync(computer.local(writer, '/home/agent/.agents/skills/report-maker'), { recursive: true }).filter((f) => String(f).split('/').pop()!.startsWith('._'))).toEqual([]);

    // The agent's Skills tab lists the whole folder and its script.
    const listed = (await (await app.request(`/api/agents/${writer.id}/skills`)).json()) as { name: string; files: string[]; scripts: string[] }[];
    expect(listed).toMatchObject([{ name: 'report-maker', files: ['SKILL.md', 'references/style.md', 'scripts/build.py'], scripts: ['scripts/build.py'] }]);

    // The upload is used up once installed.
    const again = await app.request(`/api/skills/import/${id}/install`, { method: 'POST', headers: { 'x-agentdeck': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ shared: true }) });
    expect(again.status).toBe(404);

    // Copying to another agent takes the whole folder; downloads come back as a zip.
    const copy = await app.request(`/api/agents/${writer.id}/skills/report-maker/copy`, { method: 'POST', headers: { 'x-agentdeck': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ to: [other.id] }) });
    expect(copy.status).toBe(200);
    expect(fs.existsSync(computer.local(other, '/home/agent/.agents/skills/report-maker/scripts/build.py'))).toBe(true);
    for (const url of ['/api/skills/report-maker/download', `/api/agents/${writer.id}/skills/report-maker/download`]) {
      const dl = await app.request(url);
      expect(dl.headers.get('content-disposition')).toMatch(/report-maker\.zip/);
      expect(Object.keys(unzipSync(new Uint8Array(await dl.arrayBuffer()))).sort()).toEqual(['report-maker/SKILL.md', 'report-maker/references/style.md', 'report-maker/scripts/build.py']);
    }
  });

  it('explains what is wrong with an upload that is not a skill', async () => {
    h = harness();
    const app = createApi(h.platform);
    const res = await app.request('/api/skills/import', { method: 'POST', headers: { 'x-agentdeck': '1' }, body: form([['notes.txt', 'hi'], ['todo.txt', 'x']]) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/No SKILL\.md/);
  });
});
