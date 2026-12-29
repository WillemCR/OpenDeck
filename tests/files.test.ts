import { afterEach, describe, expect, it } from 'vitest';
import { testApi as createApi } from './helpers/harness.ts';
import { agentFilePath, agentFileUrl, bareNameCandidates, inlineType, isMarkdownPath, mentionedDocs, resolveAgentRef, splitFrontMatter } from '../src/shared/files.ts';
import { harness, type Harness } from './helpers/harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

describe('agent file references in chat', () => {
  it('maps the paths agents write to files on their computer', () => {
    expect(agentFilePath('/home/agent/workspace/outbox/desktop-now.png')).toBe('/home/agent/workspace/outbox/desktop-now.png');
    expect(agentFilePath('~/workspace/outbox/a.png')).toBe('/home/agent/workspace/outbox/a.png');
    expect(agentFilePath('outbox/a%20b.png')).toBe('/home/agent/workspace/outbox/a b.png');
    expect(agentFilePath('workspace/x.jpg')).toBe('/home/agent/workspace/x.jpg');
    expect(agentFilePath('file:///home/agent/x.png')).toBe('/home/agent/x.png');
  });

  it('leaves web links and paths outside the home alone', () => {
    expect(agentFilePath('https://example.com/a.png')).toBeNull();
    expect(agentFilePath('data:image/png;base64,AAAA')).toBeNull();
    expect(agentFilePath('/etc/passwd')).toBeNull();
    expect(agentFilePath('../secret.png')).toBeNull();
    expect(agentFilePath('#section')).toBeNull();
  });

  it('resolves links inside a Markdown file next to that file, never outside the home', () => {
    const dir = '/home/agent/workspace/reports';
    expect(resolveAgentRef('img/chart.png', dir)).toBe('/home/agent/workspace/reports/img/chart.png');
    expect(resolveAgentRef('./a%20b.md', dir)).toBe('/home/agent/workspace/reports/a b.md');
    expect(resolveAgentRef('../notes.md#part', dir)).toBe('/home/agent/workspace/notes.md');
    expect(resolveAgentRef('~/x.md', dir)).toBe('/home/agent/x.md');
    expect(resolveAgentRef('workspace/y.md', dir)).toBe('/home/agent/workspace/y.md');
    expect(resolveAgentRef('../../../../etc/passwd', dir)).toBeNull();
    expect(resolveAgentRef('https://example.com/a.md', dir)).toBeNull();
    expect(resolveAgentRef('#heading', dir)).toBeNull();
    expect(resolveAgentRef('img/chart.png')).toBe('/home/agent/workspace/img/chart.png');
  });

  it('finds Markdown files an agent mentions', () => {
    expect(isMarkdownPath('/home/agent/workspace/A.MD')).toBe(true);
    expect(isMarkdownPath('/home/agent/workspace/a.mdx?x')).toBe(true);
    expect(isMarkdownPath('/home/agent/workspace/a.html')).toBe(false);
    const text = 'Saved to `~/workspace/outbox/report.md`. Also see ~/workspace/notes.md, and **outbox/plan.md**.\nAgain: ~/workspace/notes.md';
    expect(mentionedDocs(text)).toEqual(['/home/agent/workspace/outbox/report.md', '/home/agent/workspace/notes.md', '/home/agent/workspace/outbox/plan.md']);
    expect(mentionedDocs('see https://x.com/workspace/a.md and /etc/a.md')).toEqual([]);
  });

  it('looks for a bare file name next to the files and unpacked archives a message mentions', () => {
    const msg = "Here's the zip: **[pack.zip](/home/agent/workspace/outbox/pack-v2.zip)**\n- `01-spec.md`: the spec\nNotes in ~/workspace/notes/today.md.";
    expect(bareNameCandidates('01-spec.md', msg)).toEqual([
      '/home/agent/workspace/outbox/pack-v2/01-spec.md',
      '/home/agent/workspace/outbox/01-spec.md',
      '/home/agent/workspace/notes/01-spec.md',
      '/home/agent/workspace/01-spec.md',
      '/home/agent/workspace/inbox/01-spec.md',
      '/home/agent/01-spec.md',
    ]);
  });

  it('separates front matter from the Markdown body', () => {
    expect(splitFrontMatter('---\ntitle: A\n---\n# Hi\n')).toEqual({ frontMatter: 'title: A', body: '# Hi\n' });
    expect(splitFrontMatter('# Hi\n---\n')).toEqual({ frontMatter: null, body: '# Hi\n---\n' });
  });

  it('only serves safe kinds inline', () => {
    expect(inlineType('a.PNG')).toBe('image/png');
    expect(inlineType('page.html')).toBeNull();
    expect(inlineType('run.sh')).toBeNull();
  });

  it('serves an image inline with its real type, and other files as downloads', async () => {
    h = harness();
    const app = createApi(h.platform);
    const agent = h.platform.store.createAgent({ name: 'Painter' });
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    await h.platform.computer.writeFile(agent, '/home/agent/workspace/outbox/shot.png', png);
    await h.platform.computer.writeFile(agent, '/home/agent/workspace/outbox/page.html', Buffer.from('<script>alert(1)</script>'));

    const img = await app.request(agentFileUrl(agent.id, '/home/agent/workspace/outbox/shot.png'));
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('content-disposition')).toMatch(/^inline/);
    expect(Buffer.from(await img.arrayBuffer())).toEqual(png);

    const html = await app.request(agentFileUrl(agent.id, '/home/agent/workspace/outbox/page.html'));
    expect(html.headers.get('content-type')).toBe('application/octet-stream');
    expect(html.headers.get('content-disposition')).toMatch(/^attachment/);
  });
});
