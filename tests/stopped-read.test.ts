import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DockerComputer, untarFile } from '../src/server/computer.ts';
import type { Agent } from '../src/shared/types.ts';

const tarOf = (name: string, data: Buffer) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-'));
  fs.writeFileSync(path.join(dir, name), data);
  return execFileSync('tar', ['-cf', '-', '-C', dir, name], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
};

describe('reading files from a stopped computer', () => {
  it('pulls the file out of a docker cp tar stream', () => {
    const data = Buffer.from('x'.repeat(1300) + 'end');
    expect(untarFile(tarOf('clip.mp4', data)).equals(data)).toBe(true);
    expect(untarFile(tarOf('a-very-long-name-'.repeat(8) + '.mp4', data)).equals(data)).toBe(true);
    expect(untarFile(tarOf('empty.mp4', Buffer.alloc(0))).length).toBe(0);
  });

  it('falls back to docker cp when the computer is not running', async () => {
    const data = Buffer.from('video bytes');
    const calls: string[][] = [];
    const docker = {
      run: async (args: string[]) => {
        calls.push(args);
        if (args[0] === 'exec') return { code: 1, stdout: Buffer.alloc(0), stderr: 'Error response from daemon: container abc is not running' };
        return { code: 0, stdout: tarOf('01.mp4', data), stderr: '' };
      },
    };
    const computer = new DockerComputer(docker as never, { image: 'x', memoryMb: () => 1024, hostAlias: 'h', log: { info() {}, warn() {} } as never });
    const agent = { id: 'a1', slug: 'video-maker', ownComputer: true, workspaceId: 'w' } as Agent;
    const out = await computer.readFile(agent, '/home/agent/workspace/storyboards/b/scenes/01.mp4');
    expect(out.equals(data)).toBe(true);
    expect(calls[1].slice(0, 3)).toEqual(['cp', '-L', `${computer.containerName(agent)}:/home/agent/workspace/storyboards/b/scenes/01.mp4`]);
  });
});
