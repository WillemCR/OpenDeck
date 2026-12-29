import type { Store } from './db.ts';
import type { Agent, Memory } from '../shared/types.ts';
import type { Computer } from './computer.ts';

const MAX_ITEMS = 40;
const MAX_CHARS = 9000;

/**
 * The memories an agent starts a run with: everything pinned, then what matches the request,
 * then what it learned most recently, within a size budget so the prompt stays small.
 */
export function recallFor(store: Store, agent: Agent, request: string): Memory[] {
  const picked = new Map<string, Memory>();
  const add = (list: Memory[]) => {
    for (const m of list) if (!picked.has(m.id)) picked.set(m.id, m);
  };
  const visible = store.memories({ agentId: agent.id, scope: 'visible', limit: 400 });
  add(visible.filter((m) => m.pinned).slice(0, 25));
  add(store.memories({ agentId: agent.id, scope: 'visible', q: request.slice(0, 4000), limit: 15 }));
  add(visible.filter((m) => !m.pinned).slice(0, MAX_ITEMS));
  const out: Memory[] = [];
  let size = 0;
  for (const m of picked.values()) {
    if (out.length >= MAX_ITEMS || size + m.content.length > MAX_CHARS) break;
    out.push(m);
    size += m.content.length + 30;
  }
  return out;
}

export function memoryLines(memories: Memory[]) {
  return memories.map((m) => `- [${m.id.slice(0, 8)}] (${m.kind}${m.agentId === null ? ', shared' : ''}${m.pinned ? ', pinned' : ''}) ${m.content.replace(/\s*\n\s*/g, ' ')}`).join('\n');
}

/** Agents may refer to a memory by its full id or the 8-character prefix shown in their prompt. */
export function findMemory(store: Store, agent: Agent, ref: string): Memory | null {
  const id = ref.trim().replace(/^\[|\]$/g, '');
  const exact = store.memory(id);
  const candidates = exact ? [exact] : store.memories({ agentId: agent.id, scope: 'visible', limit: 2000 }).filter((m) => m.id.startsWith(id) && id.length >= 6);
  const found = candidates[0];
  if (!found) return null;
  return (found.agentId === null && found.workspaceId === agent.workspaceId) || found.agentId === agent.id ? found : null;
}

const KIND_FROM_NATIVE: Record<string, Memory['kind']> = { user: 'fact', feedback: 'correction', project: 'fact', reference: 'procedure' };

/** Splits a Claude Code memory file into its frontmatter fields and body. */
export function parseNativeMemory(text: string): { name: string; description: string; type: string; body: string } {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const head = match?.[1] ?? '';
  const field = (key: string) => head.match(new RegExp(`^\\s*${key}:\\s*(.+)$`, 'm'))?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  return { name: field('name'), description: field('description'), type: field('type'), body: (match ? match[2] : text).trim() };
}

/**
 * Claude Code has its own file-based memory (~/.claude/projects/<cwd>/memory/*.md). AgentDeck turns it
 * off for agents and moves anything already saved there into AgentDeck memory, where the owner can see
 * and edit it and the agent recalls it every run. The folder is renamed afterwards so it is read once.
 */
export async function importNativeMemories(store: Store, computer: Computer, agent: Agent, home: string): Promise<Memory[]> {
  const root = `${home}/.claude/projects`;
  let projects: string[] = [];
  try {
    projects = (await computer.list(agent, root)).filter((e) => e.type === 'dir').map((e) => e.path);
  } catch {
    return [];
  }
  const imported: Memory[] = [];
  for (const project of projects) {
    const dir = `${project}/memory`;
    let files;
    try {
      files = (await computer.list(agent, dir)).filter((e) => e.type === 'file' && e.name.endsWith('.md') && e.name !== 'MEMORY.md');
    } catch {
      continue;
    }
    if (!files.length) continue;
    for (const file of files) {
      try {
        const note = parseNativeMemory((await computer.readFile(agent, file.path)).toString('utf8'));
        const body = note.body.replace(/\s*\n\s*/g, ' ').trim();
        const content = [note.description, body].filter(Boolean).join('. ').slice(0, 1800);
        if (content.length < 3) continue;
        imported.push(store.addMemory({ agentId: agent.id, kind: KIND_FROM_NATIVE[note.type] ?? 'fact', content, createdBy: agent.slug, source: `imported:${note.name || file.name}` }));
      } catch {
        // An unreadable note is skipped; the rest still come across.
      }
    }
    await computer.exec(agent, ['mv', dir, `${dir}.imported-${new Date().toISOString().slice(0, 10)}`]);
  }
  return imported;
}
