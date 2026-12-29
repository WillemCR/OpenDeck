/** Helpers for showing files from an agent's computer in the dashboard. */

const HOME = '/home/agent';
const WORKSPACE = `${HOME}/workspace`;

const MEDIA: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  csv: 'text/plain; charset=utf-8',
  json: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
};

const extOf = (p: string) => p.split(/[?#]/)[0].split('.').pop()?.toLowerCase() ?? '';

/** Content type to serve a file inline with, or null when it should only be downloaded. */
export function inlineType(filePath: string): string | null {
  return MEDIA[extOf(filePath)] ?? null;
}

export const isImagePath = (p: string) => inlineType(p)?.startsWith('image/') ?? false;
export const isVideoPath = (p: string) => inlineType(p)?.startsWith('video/') ?? false;
export const isAudioPath = (p: string) => inlineType(p)?.startsWith('audio/') ?? false;
export const isPagePath = (p: string) => /\.html?$/i.test(p.split(/[?#]/)[0]);

/**
 * Turns a path the agent wrote (absolute, `~/…`, `workspace/…`, `outbox/…`, `file://…`) into a path on its computer.
 * Returns null for web URLs and anything that is not a file reference.
 */
export function agentFilePath(ref: string): string | null {
  let s = ref.trim();
  if (!s || s.startsWith('#') || /^(https?|data|blob|mailto|tel):/i.test(s)) return null;
  if (s.startsWith('file://')) s = s.slice('file://'.length);
  try {
    s = decodeURI(s);
  } catch {
    // keep as written
  }
  if (s === '~' || s.startsWith('~/')) s = HOME + s.slice(1);
  else if (s.startsWith('workspace/')) s = `${HOME}/${s}`;
  else if (!s.startsWith('/')) {
    if (s.startsWith('./')) s = s.slice(2);
    if (s.startsWith('../') || /^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
    s = `${WORKSPACE}/${s}`;
  }
  return s === HOME || s.startsWith(`${HOME}/`) ? s : null;
}

/** Dashboard URL for a file on an agent's computer. */
export function agentFileUrl(agentId: string, filePath: string, inline = true): string {
  return `/api/agents/${agentId}/files/download?path=${encodeURIComponent(filePath)}${inline ? '&inline=1' : ''}`;
}

/** URL that shows a page or media file the agent made, with relative links resolving next to it. */
export function agentViewUrl(agentId: string, filePath: string): string {
  return `/api/agents/${agentId}/view${filePath.split('/').map(encodeURIComponent).join('/')}`;
}

export const isMarkdownPath = (p: string) => /\.(md|markdown|mdx)$/i.test(p.split(/[?#]/)[0]);

/** Collapses `.` and `..` in an absolute path; null if it climbs above the root. */
function normalize(abs: string): string | null {
  const out: string[] = [];
  for (const part of abs.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return `/${out.join('/')}`;
}

/**
 * Like agentFilePath, but a plain relative reference (`img/a.png`, `../notes.md`) is taken relative to
 * `baseDir`, the folder of the document it appears in. Never resolves outside the agent's home.
 */
export function resolveAgentRef(ref: string, baseDir?: string): string | null {
  const s = ref.trim();
  const relative = !!baseDir && !!s && !/^([a-z][a-z0-9+.-]*:|[/~#])/i.test(s) && !s.startsWith('workspace/');
  if (!relative) return agentFilePath(s);
  let decoded = s.split(/[?#]/)[0];
  try {
    decoded = decodeURI(decoded);
  } catch {
    // keep as written
  }
  const abs = normalize(`${baseDir}/${decoded}`);
  return abs && (abs === HOME || abs.startsWith(`${HOME}/`)) ? abs : null;
}

/** Markdown files an agent mentions by path in plain text or `code`, in order, without repeats. */
export function mentionedDocs(content: string): string[] {
  const found: string[] = [];
  for (const m of content.matchAll(/(?:^|[\s`'"(*])((?:~|\/home\/agent|workspace|outbox|inbox)\/[^\s`'")\]*]+\.(?:md|markdown))(?=$|[\s`'").,;:!?*\]])/gim)) {
    const f = agentFilePath(m[1]);
    if (f && !found.includes(f)) found.push(f);
  }
  return found;
}

/** Splits YAML front matter (`---` … `---` at the very top) from the body of a Markdown file. */
export function splitFrontMatter(text: string): { frontMatter: string | null; body: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? { frontMatter: m[1], body: text.slice(m[0].length) } : { frontMatter: null, body: text };
}

const ARCHIVE = /\.(zip|tar\.gz|tgz|tar)$/i;

/**
 * Where a bare file name (`01-spec.md`, no folder) in a message probably lives: the folders of the
 * other files the message mentions (and the unpacked folder of an archive it links), then the
 * workspace, outbox and inbox. Agents often list a zip's contents by name alone.
 */
export function bareNameCandidates(name: string, content: string): string[] {
  const dirs: string[] = [];
  const add = (d: string | null) => d && !dirs.includes(d) && dirs.push(d);
  for (const m of content.matchAll(/(?:\]\(\s*<?|[\s`'"(*]|^)((?:~|\/home\/agent|workspace|outbox|inbox)\/[^\s`'")\]>*]+)/gim)) {
    const f = agentFilePath(m[1].replace(/[.,;:!?]+$/, ''));
    if (!f) continue;
    if (ARCHIVE.test(f)) add(f.replace(ARCHIVE, ''));
    add(f.endsWith('/') ? f.slice(0, -1) : f.split('/').slice(0, -1).join('/'));
  }
  for (const d of [WORKSPACE, `${WORKSPACE}/outbox`, `${WORKSPACE}/inbox`, HOME]) add(d);
  return dirs.map((d) => `${d}/${name}`);
}
