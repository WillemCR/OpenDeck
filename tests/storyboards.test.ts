import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { testApi as createApi } from './helpers/harness.ts';
import { startDeckMcp } from '../src/server/deck-mcp.ts';
import { assemblyScript, renderPrompt, sceneLength } from '../src/server/storyboards.ts';
import { systemPrompt } from '../src/server/prompt.ts';
import type { Storyboard, StoryboardMedia } from '../src/shared/types.ts';
import { harness, until, type Harness } from './helpers/harness.ts';

let h: Harness | undefined;
let server: http.Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
  h?.cleanup();
  h = undefined;
});

const json = { 'x-agentdeck': '1', 'Content-Type': 'application/json' };
const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]?.text ?? '';

function setup() {
  h = harness();
  const app = createApi(h.platform);
  const agent = h.platform.store.createAgent({ name: 'Video Maker', storyboardEnabled: true });
  const call = async <T>(path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(`/api${path}`, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as T };
  };
  const upload = async (boardId: string, name: string, bytes: Buffer, meta = '') => {
    const res = await app.request(`/api/storyboards/${boardId}/media?name=${encodeURIComponent(name)}${meta}`, {
      method: 'POST',
      headers: { 'x-agentdeck': '1', 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(bytes),
    });
    return { status: res.status, data: (await res.json()) as StoryboardMedia & { error?: string } };
  };
  return { app, agent, call, upload };
}

describe('storyboards', () => {
  it('creates a storyboard, stores footage on disk and serves it in ranges', async () => {
    const { app, agent, call, upload } = setup();
    expect(agent.storyboardEnabled).toBe(true);
    const { data: board } = await call<Storyboard>(`/agents/${agent.id}/storyboards`, 'POST', { title: 'Launch film', aspect: '9:16' });
    expect(board.scenes).toHaveLength(1);
    expect(board.aspect).toBe('9:16');

    const bytes = Buffer.alloc(5000, 7);
    const { status, data: shot } = await upload(board.id, 'take 1.mov', bytes, '&duration=12.5&width=3840&height=2160');
    expect(status).toBe(201);
    expect(shot).toMatchObject({ kind: 'video', size: 5000, duration: 12.5, width: 3840, source: 'owner' });

    const bad = await upload(board.id, 'notes.exe', Buffer.from('x'));
    expect(bad.status).toBe(400);

    const ranged = await app.request(`/api/storyboards/${board.id}/media/${shot.id}`, { headers: { Range: 'bytes=100-199' } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe('bytes 100-199/5000');
    expect((await ranged.arrayBuffer()).byteLength).toBe(100);
  });

  it('keeps render results when unrelated fields change and validates media', async () => {
    const { agent, call, upload } = setup();
    const { data: board } = await call<Storyboard>(`/agents/${agent.id}/storyboards`, 'POST', {});
    const { data: shot } = await upload(board.id, 'a.mp4', Buffer.alloc(10), '&duration=8');
    const { data: ref } = await upload(board.id, 'look.png', Buffer.alloc(10));
    const [first] = board.scenes;
    const second = { title: 'Close-up', prompt: 'Macro of the product', duration: 3 };
    const { data: edited } = await call<Storyboard>(`/storyboards/${board.id}`, 'PUT', {
      scenes: [{ id: first.id, shotId: shot.id, trimIn: 2, trimOut: 6.5, refIds: [ref.id], prompt: 'Golden hour' }, second],
    });
    expect(edited.scenes).toHaveLength(2);
    expect(sceneLength(edited.scenes[0], edited.media)).toBe(4.5);
    expect(sceneLength(edited.scenes[1], edited.media)).toBe(3);

    // New scenes and audio clips keep the ids the editor gave them, so what is selected stays selected.
    const keep = await call<Storyboard>(`/storyboards/${board.id}`, 'PUT', {
      scenes: [...edited.scenes.map((s) => ({ id: s.id })), { id: 'client-made-scene-1', title: 'New' }, { id: 'client-made-scene-1', title: 'Duplicate id' }],
    });
    expect(keep.data.scenes[2].id).toBe('client-made-scene-1');
    expect(keep.data.scenes[3].id).not.toBe('client-made-scene-1');

    // Scene prompts have no length limit.
    const long = 'Slow dolly in, keep the label exact. '.repeat(600);
    const { data: longBoard } = await call<Storyboard>(`/storyboards/${board.id}`, 'PUT', { scenes: [{ id: first.id, prompt: long }, ...keep.data.scenes.slice(1).map((s) => ({ id: s.id }))] });
    expect(longBoard.scenes[0].prompt.length).toBe(long.length);
    expect(long.length).toBeGreaterThan(20000);

    // Each scene can pick a Higgsfield model and its settings; the storyboard has a default.
    const picked = await call<Storyboard>(`/storyboards/${board.id}`, 'PUT', {
      model: 'seedance_2_5_flash',
      scenes: [{ id: first.id, model: 'kling4_0', modelOptions: { resolution: '1080p', sound: true, 'bad key!': 1 } }, ...longBoard.scenes.slice(1).map((s) => ({ id: s.id }))],
    });
    expect(picked.data.model).toBe('seedance_2_5_flash');
    expect(picked.data.scenes[0]).toMatchObject({ model: 'kling4_0', modelOptions: { resolution: '1080p', sound: true } });
    expect(picked.data.scenes[1].model).toBeNull();
    const badModel = await call<{ error: string }>(`/storyboards/${board.id}`, 'PUT', { scenes: [{ id: first.id, model: 'no spaces allowed' }] });
    expect(badModel.status).toBe(400);

    // A picture cannot be a raw shot.
    const wrong = await call<{ error: string }>(`/storyboards/${board.id}`, 'PUT', { scenes: [{ id: first.id, shotId: ref.id }] });
    expect(wrong.status).toBe(400);

    // Removing a file takes it off the scenes that use it.
    const { data: after } = await call<Storyboard>(`/storyboards/${board.id}/media/${ref.id}`, 'DELETE');
    expect(after.scenes[0].refIds).toEqual([]);
  });

  it('renders: copies the files into the agent computer, writes the plan and queues a run', async () => {
    const { agent, call, upload } = setup();
    const { data: board } = await call<Storyboard>(`/agents/${agent.id}/storyboards`, 'POST', { title: 'Promo' });
    const { data: shot } = await upload(board.id, 'raw.mp4', Buffer.alloc(64, 1), '&duration=10');
    await call(`/storyboards/${board.id}`, 'PUT', { brief: 'Warm film grade', scenes: [{ id: board.scenes[0].id, shotId: shot.id, trimIn: 1, trimOut: 4, prompt: 'Keep the move, add rain' }] });

    const res = await call<{ run: { id: string }; storyboard: Storyboard }>(`/storyboards/${board.id}/render`, 'POST', {});
    expect(res.status).toBe(202);
    expect(res.data.storyboard.status).toBe('rendering');
    expect(res.data.storyboard.scenes[0].status).toBe('queued');

    const folder = h!.computer.local(agent, `/home/agent/workspace/storyboards/${board.id.slice(0, 8)}`);
    const plan = JSON.parse(fs.readFileSync(`${folder}/storyboard.json`, 'utf8'));
    expect(plan).toMatchObject({ title: 'Promo', brief: 'Warm film grade', resolution: { width: 1920, height: 1080 } });
    expect(plan.scenes[0]).toMatchObject({ render_now: true, length: 3, raw_shot: { use_from: 1, use_to: 4 } });
    expect(fs.statSync(plan.scenes[0].raw_shot.path.replace('/home/agent', `${h!.computer.root}/${agent.id}/home/agent`)).size).toBe(64);

    const run = h!.platform.store.getRun(res.data.run.id)!;
    expect(run.prompt).toContain('storyboard.json');
    expect(run.prompt).toContain("HIGGSFIELD_MCP_GENERATE_VIDEO");
    expect(run.prompt).toContain("video_edit");

    // A second render while one runs is refused.
    expect((await call(`/storyboards/${board.id}/render`, 'POST', {})).status).toBe(400);

    // The fake agent never reports back: when its run ends, the scene shows it was not finished.
    const done = await until(() => {
      const b = h!.platform.storyboards.get(board.id)!;
      return b.status !== 'rendering' && b;
    });
    expect(done.scenes[0].status).toBe('failed');
    expect(done.scenes[0].note).toMatch(/ended before/);
  });

  it('plans without rendering: the agent studies each scene and records a prompt the owner can edit', async () => {
    const { agent, call, upload } = setup();
    const p = h!.platform;
    const { data: board } = await call<Storyboard>(`/agents/${agent.id}/storyboards`, 'POST', { title: 'Promo' });
    const { data: shot } = await upload(board.id, 'raw.mp4', Buffer.alloc(64, 1), '&duration=10');
    const sceneId = board.scenes[0].id;
    await call(`/storyboards/${board.id}`, 'PUT', { brief: 'Warm film grade', scenes: [{ id: sceneId, shotId: shot.id, trimIn: 1, trimOut: 4, prompt: 'Keep the move, add rain', model: 'kling4_0' }] });

    const res = await call<{ run: { id: string }; storyboard: Storyboard }>(`/storyboards/${board.id}/render`, 'POST', { plan: true });
    expect(res.status).toBe(202);
    expect(res.data.storyboard).toMatchObject({ status: 'rendering', mode: 'plan' });
    expect(res.data.storyboard.scenes[0].status).toBe('draft');
    const prompt = p.store.getRun(res.data.run.id)!.prompt;
    expect(prompt).toContain('spend no Higgsfield credits');
    expect(prompt).toContain('open every frame image');
    expect(prompt).toContain('storyboard_scene_plan');
    expect(prompt).not.toContain('HIGGSFIELD_MCP_GENERATE_VIDEO');
    const folder = h!.computer.local(agent, `/home/agent/workspace/storyboards/${board.id.slice(0, 8)}`);
    expect(JSON.parse(fs.readFileSync(`${folder}/storyboard.json`, 'utf8')).scenes[0]).toMatchObject({ plan_now: true, render_now: false, model: 'kling4_0', plan: null });

    // The agent records its plan; when the run ends nothing is marked failed.
    const plan = p.storyboards.planScene(board.id, sceneId, { prompt: 'Medium shot, slow push in; rain on the window, warm grade.', options: { resolution: '1080p' }, notes: 'Footage: handheld medium shot.' });
    expect(plan).toMatchObject({ model: 'kling4_0', by: 'agent', options: { resolution: '1080p' } });
    const done = await until(() => {
      const b = p.storyboards.get(board.id)!;
      return b.status !== 'rendering' && b;
    });
    expect(done.scenes[0].status).toBe('draft');
    expect(done.mode).toBeUndefined();
    let view = p.storyboards.agentView(agent, done);
    expect(view.scenes[0].plan).toMatchObject({ matches_scene: true, written_by: 'agent' });

    // Saving the scene without touching the plan keeps it; changing the scene makes it out of date.
    await call(`/storyboards/${board.id}`, 'PUT', { scenes: [{ id: sceneId, title: 'Rain' }] });
    expect(p.storyboards.get(board.id)!.scenes[0].plan?.prompt).toContain('rain on the window');
    await call(`/storyboards/${board.id}`, 'PUT', { scenes: [{ id: sceneId, prompt: 'Keep the move, add snow' }] });
    view = p.storyboards.agentView(agent, p.storyboards.get(board.id)!);
    expect(view.scenes[0].plan?.matches_scene).toBe(false);

    // The owner's edit takes the plan over and matches the scene as it is now; a render then uses it as written.
    const edited = await call<Storyboard>(`/storyboards/${board.id}`, 'PUT', { scenes: [{ id: sceneId, plan: { prompt: 'Snow falling past the window, warm grade.', options: { resolution: '1080p' } } }] });
    expect(edited.data.scenes[0].plan).toMatchObject({ by: 'owner', prompt: 'Snow falling past the window, warm grade.' });
    view = p.storyboards.agentView(agent, edited.data);
    expect(view.scenes[0].plan?.matches_scene).toBe(true);
    const render = await call<{ run: { id: string } }>(`/storyboards/${board.id}/render`, 'POST', {});
    expect(p.store.getRun(render.data.run.id)!.prompt).toContain('"matches_scene": true, the owner has seen it');
    const cleared = await call<Storyboard>(`/storyboards/${board.id}`, 'PUT', { scenes: [{ id: sceneId, plan: null }] });
    expect(cleared.data.scenes[0].plan).toBeNull();
    await until(() => p.storyboards.get(board.id)!.status !== 'rendering');
  });

  it('gives the agent full control through deck tools', async () => {
    const { agent } = setup();
    const p = h!.platform;
    server = startDeckMcp({ store: p.store, bus: p.bus, runs: p.runs, scheduler: p.scheduler, computer: p.computer, storyboards: p.storyboards, log: p.log }, '127.0.0.1', 0);
    await new Promise((r) => server!.once('listening', r));
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${p.store.agentToken(agent.id)}` } },
      }),
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['create_storyboard', 'add_scene', 'edit_scene', 'move_scene', 'remove_scene', 'render_storyboard', 'storyboard_scene_status', 'storyboard_final']));

    const created = textOf(await client.callTool({ name: 'create_storyboard', arguments: { title: 'Agent cut', aspect: '1:1' } }));
    const id = /id ([0-9a-f-]{36})/.exec(created)![1];
    await p.computer.ensureRunning(agent);
    await p.computer.writeFile(agent, '/home/agent/workspace/inbox/clip.mp4', Buffer.alloc(32, 2));
    await p.computer.writeFile(agent, '/home/agent/workspace/inbox/ref.jpg', Buffer.alloc(16, 3));
    await client.callTool({ name: 'add_scene', arguments: { storyboard_id: id, title: 'Open', raw_shot: '/home/agent/workspace/inbox/clip.mp4', reference_images: ['inbox/ref.jpg'], prompt: 'Slow push in' } });
    await client.callTool({ name: 'add_scene', arguments: { storyboard_id: id, title: 'Title card', prompt: 'Logo reveal', duration: 2, position: 1 } });
    let board = p.storyboards.get(id)!;
    expect(board.scenes.map((s) => s.title)).toEqual(['Title card', 'Open']);
    expect(board.media.map((m) => m.kind).sort()).toEqual(['image', 'video']);
    expect(board.media.every((m) => m.source === 'agent')).toBe(true);

    await client.callTool({ name: 'move_scene', arguments: { storyboard_id: id, scene_id: board.scenes[0].id, position: 2 } });
    const titleCard = board.scenes.find((s) => s.title === 'Title card')!;
    await client.callTool({ name: 'edit_scene', arguments: { storyboard_id: id, scene_id: titleCard.id, transition: 'fade', model: 'kling4_0', model_options: { resolution: '1080p' } } });
    await client.callTool({ name: 'update_storyboard', arguments: { storyboard_id: id, default_model: 'veo3_1' } });
    board = p.storyboards.get(id)!;
    expect(board.model).toBe('veo3_1');
    expect(board.scenes.find((s) => s.id === titleCard.id)).toMatchObject({ model: 'kling4_0', modelOptions: { resolution: '1080p' } });
    const view = p.storyboards.agentView(agent, board);
    expect(view.default_model).toBe('veo3_1');
    expect(view.scenes.find((s) => s.id === titleCard.id)).toMatchObject({ model: 'kling4_0', model_options: { resolution: '1080p' } });
    expect(view.scenes.find((s) => s.id !== titleCard.id)!.model).toBe('veo3_1');
    const planned = textOf(await client.callTool({ name: 'storyboard_scene_plan', arguments: { storyboard_id: id, scene_id: titleCard.id, prompt: 'Logo assembles from light', notes: 'No footage; text only.' } }));
    expect(planned).toContain('kling4_0');
    expect(p.storyboards.get(id)!.scenes.find((s) => s.id === titleCard.id)!.plan).toMatchObject({ by: 'agent', model: 'kling4_0', options: { resolution: '1080p' } });
    const planOnly = textOf(await client.callTool({ name: 'render_storyboard', arguments: { storyboard_id: id, plan_only: true } }));
    expect(planOnly).toContain('spend no Higgsfield credits');
    expect(p.storyboards.get(id)!.scenes.every((s) => s.status === 'draft')).toBe(true);
    expect(board.scenes.map((s) => s.title)).toEqual(['Open', 'Title card']);
    expect(board.scenes[1].transition).toBe('fade');

    // No public address yet: the agent is told instead of getting a broken link.
    const noLink = await client.callTool({ name: 'storyboard_publish_file', arguments: { storyboard_id: id, path: 'inbox/ref.jpg' } });
    expect(noLink.isError).toBe(true);
    p.settings.update({ publicUrl: 'https://deck.example.com' });
    const link = textOf(await client.callTool({ name: 'storyboard_publish_file', arguments: { storyboard_id: id, path: board.media.find((m) => m.kind === 'image')!.id } }));
    expect(link).toMatch(/^https:\/\/deck\.example\.com\/public\/storyboard\//);
    const app = createApi(p);
    const opened = await app.request(new URL(link).pathname);
    expect(opened.status).toBe(200);
    expect((await opened.arrayBuffer()).byteLength).toBe(16);
    expect((await app.request(new URL(link).pathname.replace(/\/[^/]+\/([^/]+)$/, '/badtokenbadtokenbadtokenbadtoken/$1'))).status).toBe(404);

    // Reporting a clip that does not exist is refused; a real one shows on the timeline.
    const missing = await client.callTool({ name: 'storyboard_scene_status', arguments: { storyboard_id: id, scene_id: board.scenes[0].id, status: 'done', output_path: '/home/agent/workspace/nope.mp4' } });
    expect(missing.isError).toBe(true);
    await p.computer.writeFile(agent, '/home/agent/workspace/out/s1.mp4', Buffer.alloc(8, 1));
    await client.callTool({ name: 'storyboard_scene_status', arguments: { storyboard_id: id, scene_id: board.scenes[0].id, status: 'done', output_path: '/home/agent/workspace/out/s1.mp4' } });
    await client.callTool({ name: 'storyboard_final', arguments: { storyboard_id: id, path: '/home/agent/workspace/out/s1.mp4' } });
    board = p.storyboards.get(id)!;
    expect(board.scenes[0]).toMatchObject({ status: 'done', output: '/home/agent/workspace/out/s1.mp4' });
    expect(board).toMatchObject({ status: 'done', final: '/home/agent/workspace/out/s1.mp4' });

    // Another agent cannot touch it.
    const other = p.store.createAgent({ name: 'Other', storyboardEnabled: true });
    const client2 = new Client({ name: 'test', version: '1' });
    await client2.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${p.store.agentToken(other.id)}` } },
      }),
    );
    expect((await client2.callTool({ name: 'get_storyboard', arguments: { storyboard_id: id } })).isError).toBe(true);
    await client.close();
    await client2.close();
  });

  it('only offers storyboard tools and instructions to agents that have them', async () => {
    h = harness();
    const p = h.platform;
    const plain = p.store.createAgent({ name: 'Plain' });
    const maker = p.store.createAgent({ name: 'Maker', storyboardEnabled: true });
    expect(systemPrompt(plain, [plain])).not.toContain('Storyboards');
    expect(systemPrompt(maker, [maker])).toContain('Storyboards');
    server = startDeckMcp({ store: p.store, bus: p.bus, runs: p.runs, scheduler: p.scheduler, computer: p.computer, storyboards: p.storyboards, log: p.log }, '127.0.0.1', 0);
    await new Promise((r) => server!.once('listening', r));
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${p.store.agentToken(plain.id)}` } },
      }),
    );
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('add_scene');
    await client.close();
  });

  it('writes a render prompt that only assembles when asked', () => {
    const view = {
      id: 'b',
      title: 'T',
      aspect: '16:9' as const,
      resolution: { width: 1920, height: 1080 },
      fps: 30,
      brief: '',
      default_model: 'seedance_2_5',
      total_length: 5,
      audio: [],
      folder: '/f',
      final_path: '/f/final.mp4',
      scenes: [],
      media: [],
    };
    expect(renderPrompt(view, ['a'], true)).toContain('/f/final.mp4');
    expect(renderPrompt(view, ['a'], false)).toContain('Do not cut the final video');
    expect(renderPrompt(view, ['a'], false)).toContain('model_options');
  });
});

describe('export with sound', () => {
  const hasFfmpeg = (() => {
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!hasFfmpeg)('cuts scenes, keeps their sound and mixes the audio track, at the timeline length', async () => {
    const { agent, call, upload } = setup();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-media-'));
    const make = (name: string, args: string[]) => {
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, path.join(tmp, name)]);
      return fs.readFileSync(path.join(tmp, name));
    };
    const take = make('take.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']);
    const still = make('still.png', ['-f', 'lavfi', '-i', 'color=c=red:s=400x400', '-frames:v', '1']);
    const music = make('music.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=20', '-c:a', 'aac']);

    const { data: board } = await call<Storyboard>(`/agents/${agent.id}/storyboards`, 'POST', { title: "Band's cut" });
    const { data: shot } = await upload(board.id, 'take.mp4', take, '&duration=6');
    const { data: img } = await upload(board.id, 'still.png', still);
    const { data: song } = await upload(board.id, 'music.m4a', music, '&duration=20');
    const first = board.scenes[0].id;
    const { data: edited } = await call<Storyboard>(`/storyboards/${board.id}`, 'PUT', {
      scenes: [
        { id: first, shotId: shot.id, trimIn: 1, trimOut: 4, transition: 'dissolve', sound: 1 },
        { title: 'Still', refIds: [img.id], duration: 2, transition: 'fade' },
        { title: 'Muted take', shotId: shot.id, trimIn: 0, trimOut: 2.5, sound: 0 },
        { title: 'Card', prompt: 'End', duration: 1.5 },
      ],
      audio: [{ mediaId: song.id, start: 3, trimIn: 2, length: 5, volume: 0.8, fadeIn: 0.5, fadeOut: 1 }],
    });
    expect(edited.audio).toHaveLength(1);
    expect(edited.scenes[2].sound).toBe(0);

    // Build the plan the agent's computer gets, pointed at a folder on this machine, and run the script for real.
    const p = h!.platform;
    const view = await p.storyboards.sync(agent, p.storyboards.get(board.id)!);
    const root = `${h!.computer.root}/${agent.id}`;
    const local = JSON.parse(JSON.stringify(view).replaceAll('/home/agent', `${root}/home/agent`));
    const script = path.join(tmp, 'assemble.sh');
    fs.writeFileSync(script, assemblyScript(local));
    execFileSync('bash', [script], { stdio: 'pipe' });
    const final = local.final_path as string;
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', final]).toString());
    expect(Number(probe.format.duration)).toBeCloseTo(9, 0); // 3 + 2 + 2.5 + 1.5
    expect(probe.streams.map((s: { codec_type: string }) => s.codec_type).sort()).toEqual(['audio', 'video']);
    expect(probe.streams.find((s: { width?: number }) => s.width)).toMatchObject({ width: 1920, height: 1080 });

    // volumedetect reports on stderr.
    const level = (from: number, len: number) => {
      const out = execFileSync('sh', ['-c', `ffmpeg -hide_banner -ss ${from} -t ${len} -i "$0" -af volumedetect -vn -f null - 2>&1`, final]).toString();
      return Number(/mean_volume: (-?[\d.]+) dB/.exec(out)?.[1] ?? -91);
    };
    expect(level(0.2, 1)).toBeGreaterThan(-40); // the raw shot's own sound
    expect(level(5.6, 1.2)).toBeGreaterThan(-40); // the music under the muted scene
    expect(level(8.3, 0.5)).toBeLessThan(-60); // the end card after the music ended: silence

    // The owner's Export runs the same script on the agent's computer (here a folder, so only the start is checked).
    expect(fs.readFileSync(`${root}${view.folder}/assemble.sh`, 'utf8')).toContain('amix=inputs=2');
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 120_000);
});
