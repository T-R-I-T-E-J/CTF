import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CopyManager } from '../src/copies.ts';
import { CopyDocker } from '../src/docker.ts';
import { makeSettings, TOKEN } from './fixtures.ts';

it('starts at most 4 copies at once', async () => {
  const docker = new CopyDocker();
  vi.spyOn(docker, 'find').mockResolvedValue({ container: undefined, volume: undefined });
  vi.spyOn(docker, 'list').mockResolvedValue([]);
  vi.spyOn(docker, 'requireImage').mockResolvedValue('nexus-target:dev');
  vi.spyOn(docker, 'claimUsers').mockResolvedValue(2_000_000_000);
  vi.spyOn(docker, 'releaseUsers').mockResolvedValue();
  vi.spyOn(docker, 'createVolume').mockResolvedValue();
  vi.spyOn(docker, 'createContainer').mockImplementation(async (copyId, _image, settings, users) => ({
    id: copyId, copyId, settings, users, running: false, asleep: false, startedAt: undefined,
  }));
  vi.spyOn(docker, 'isRunning').mockResolvedValue(false);
  vi.spyOn(docker, 'kill').mockResolvedValue();
  const gates: (() => void)[] = [];
  const start = vi.spyOn(docker, 'start').mockImplementation(() => new Promise((resolve) => gates.push(resolve)));

  const socketsDir = await mkdtemp(join(tmpdir(), 'nexus-'));
  try {
    const manager = new CopyManager({ token: TOKEN, socketsDir, docker });
    const all = Promise.all(Array.from({ length: 6 }, () => manager.ensure(makeSettings())));
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(start).toHaveBeenCalledTimes(4);
    gates.shift()!();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(5));
    gates.shift()!();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(6));
    for (const open of gates) open();
    expect((await all).map((copy) => copy.state)).toEqual(Array(6).fill('failed'));
  } finally {
    await rm(socketsDir, { recursive: true });
  }
});
