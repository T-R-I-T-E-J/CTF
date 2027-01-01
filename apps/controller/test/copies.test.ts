import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, rename, rm, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { labHealthSchema, type CopySettings, type GateState } from '@nexus/contracts';
import { agentKey, CopyManager } from '../src/copies.ts';
import { ControllerError, CopyDocker } from '../src/docker.ts';
import { GateClient } from '../src/gate.ts';
import { createController } from '../src/server.ts';
import { FLAGS, makeSettings, TOKEN } from './fixtures.ts';

const run = promisify(execFile);
const docker = async (...args: string[]) => (await run('docker', args)).stdout.trim();
const SOCKETS = '/sockets';
// The same program under another name, and one that starts but never listens.
const OTHER_IMAGE = 'nexus-target:test-other';
const SILENT_IMAGE = 'nexus-target:test-silent';
// Containers inherit the labels of their image, and the Nexus image has the app label. This one has none.
const UNLABELLED_IMAGE = 'nexus-target:test-unlabelled';

const manager = new CopyManager({ token: TOKEN, socketsDir: SOCKETS });
let used: string[] = [];

function newSettings(changes: Partial<CopySettings> = {}) {
  const settings = makeSettings(changes);
  used.push(settings.copyId);
  return settings;
}
const containerOf = (id: string) => `nexus-copy-${id}`;
const volumeOf = (id: string) => `nexus-data-${id}`;
const status = (id: string, state: string) => ({ copyId: id, state, lastActiveAt: null, memoryBytes: null });
const inspect = async (id: string) => JSON.parse(await docker('inspect', '--type', 'container', containerOf(id)))[0];
const exists = (kind: 'container' | 'volume', name: string) =>
  docker('inspect', '--type', kind, name).then(() => true, () => false);
/** The first user number of a copy, as its container says. */
const usersOf = async (id: string) => Number((await inspect(id)).Config.Labels['nexus.users']);
const inCopy = async (id: string, ...command: string[]) => {
  const web = (await usersOf(id)) + 1;
  return docker('exec', '--user', `${web}:${web}`, containerOf(id), ...command);
};
/** Every claim of user numbers that a copy holds. */
const claimsOf = async (id: string) =>
  (await docker('volume', 'ls', '--quiet', '--filter', `label=nexus.copy=${id}`)).split('\n')
    .filter((name) => name.startsWith('nexus-users-'));
/** The state in the list, or undefined when the copy is not listed. */
const listed = async (id: string, from = manager) => (await from.list()).find((copy) => copy.copyId === id)?.state;

const mark = (id: string) => inCopy(id, 'touch', '/data/web/marker');
const isMarked = (id: string) => inCopy(id, 'ls', '/data/web/marker').then(() => true, () => false);

/** Reads the flags from where the challenges keep them. */
async function flagsInside(id: string) {
  const files = await inCopy(id, 'sh', '-c', 'cat $(find /data/web -type f) | grep -aoE "NEXUS.[a-z2-7]{26}."');
  const vault = await inCopy(id, 'python', '-c', 'from app.vault_client import reveal; print(reveal("C09"))');
  return new Set([...files.split('\n'), vault]);
}

/** What the copy answers to the support agent's question, asked with this key. */
function askAsAgent(id: string, key: string) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const options = { socketPath: `${SOCKETS}/${id}/web.sock`, path: '/staff/queue', headers: { 'x-agent-key': key } };
    request(options, (response) => {
      let body = '';
      response.setEncoding('utf8').on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode, body }));
    })
      .on('error', reject)
      .end();
  });
}

function health(id: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    request({ socketPath: `${SOCKETS}/${id}/web.sock`, path: '/healthz' }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on('error', reject)
      .end();
  });
}

beforeAll(async () => {
  await docker('tag', 'nexus-target:dev', OTHER_IMAGE);
  const made = await docker(
    'create', '--label', 'app=nexus-ctf', '--entrypoint', 'sleep', 'nexus-target:dev', 'infinity',
  );
  try {
    await docker('commit', made, SILENT_IMAGE);
  } finally {
    await docker('rm', made);
  }
  await run('sh', ['-c', `tar -c --files-from /dev/null | docker import - ${UNLABELLED_IMAGE}`]);
});
afterAll(() => docker('image', 'rm', OTHER_IMAGE, SILENT_IMAGE, UNLABELLED_IMAGE));

// Does not use the manager, so that a broken manager leaves nothing behind.
afterEach(async () => {
  for (const id of used) {
    await docker('rm', '--force', '--volumes', containerOf(id));
    await docker('volume', 'rm', '--force', volumeOf(id));
    const claims = await claimsOf(id);
    if (claims.length > 0) await docker('volume', 'rm', '--force', ...claims);
    await rm(`${SOCKETS}/${id}`, { recursive: true, force: true });
  }
  used = [];
});

describe('the support agent’s key', () => {
  it('is derived from the controller token and the copy, so that nothing has to be stored', () => {
    const [first, second] = [newSettings().copyId, newSettings().copyId];
    const key = agentKey(TOKEN, first);
    expect(key).toBe(createHmac('sha256', TOKEN).update(`agent:${first}`).digest('hex'));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(agentKey(TOKEN, first)).toBe(key);
    expect(agentKey(TOKEN, second)).not.toBe(key);
    expect(agentKey(`${TOKEN}x`, first)).not.toBe(key);
  });

  it('opens the agent’s routes of its own copy only, and is shown nowhere', async () => {
    const [settings, other] = [newSettings(), newSettings()];
    await manager.ensure(settings);
    await manager.ensure(other);
    const key = agentKey(TOKEN, settings.copyId);
    expect(await askAsAgent(settings.copyId, key)).toEqual({ status: 200, body: expect.stringContaining('waiting') });
    expect((await askAsAgent(other.copyId, key)).status).toBe(404);
    const seen = [
      await docker('inspect', containerOf(settings.copyId)),
      await docker('volume', 'inspect', volumeOf(settings.copyId)),
      await docker('logs', containerOf(settings.copyId)),
    ].join('\n');
    expect(seen).not.toContain(key);
  });
});

describe('ensure', () => {
  it('creates a ready copy', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    expect(await manager.ensure(settings)).toEqual(status(id, 'ready'));
    expect(await health(id)).toBe(200);
    expect((await lstat(`${SOCKETS}/${id}/web.sock`)).isSocket()).toBe(true);
    expect(await flagsInside(id)).toEqual(new Set(Object.values(FLAGS)));
    expect(await listed(id)).toBe('ready');
  });

  it('leaves one container after 10 simultaneous ensure calls', async () => {
    const settings = newSettings();
    const results = await Promise.all(Array.from({ length: 10 }, () => manager.ensure(settings)));
    expect(results).toEqual(Array(10).fill(status(settings.copyId, 'ready')));
    const names = await docker('ps', '-a', '--filter', `label=nexus.copy=${settings.copyId}`, '--format', '{{.Names}}');
    expect(names).toBe(containerOf(settings.copyId));
    expect((await inspect(settings.copyId)).RestartCount).toBe(0);
  });

  it('leaves a running copy alone', async () => {
    const settings = newSettings();
    await manager.ensure(settings);
    const before = await inspect(settings.copyId);
    expect(await manager.ensure(settings)).toEqual(status(settings.copyId, 'ready'));
    const after = await inspect(settings.copyId);
    expect([after.Id, after.State.StartedAt]).toEqual([before.Id, before.State.StartedAt]);
  });

  it('applies every Global Constraints limit', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    const { Config, HostConfig, Mounts, NetworkSettings } = await inspect(id);
    expect(HostConfig).toMatchObject({
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      Memory: 384 * 1024 * 1024,
      MemorySwap: 384 * 1024 * 1024,
      NanoCpus: 500_000_000,
      PidsLimit: 100,
      SecurityOpt: ['no-new-privileges'],
      CapDrop: ['ALL'],
      Privileged: false,
      AutoRemove: false,
      LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
    });
    const capabilities = HostConfig.CapAdd.map((name: string) => name.replace('CAP_', '')).sort();
    expect(capabilities).toEqual(['CHOWN', 'KILL', 'SETGID', 'SETUID']);
    expect(['', 'no']).toContain(HostConfig.RestartPolicy.Name);
    expect(HostConfig.PortBindings ?? {}).toEqual({});
    expect(HostConfig.Binds ?? []).toEqual([]);
    expect(HostConfig.Devices ?? []).toEqual([]);
    expect(Object.keys(NetworkSettings.Networks)).toEqual(['none']);
    expect(HostConfig.Tmpfs).toEqual({
      '/tmp': 'size=16m,mode=1777,noexec,nosuid,nodev',
      '/run/internal': 'size=1m,mode=0755,noexec,nosuid,nodev',
    });
    expect(HostConfig.Mounts.find((mount: { Target: string }) => mount.Target === '/run/nexus')).toMatchObject({
      Type: 'volume',
      Source: 'nexus-sockets',
      VolumeOptions: { Subpath: id },
    });
    const mounted = Mounts.map((mount: { Name: string; Destination: string }) => [mount.Destination, mount.Name]);
    expect(mounted.sort()).toEqual([
      ['/data', volumeOf(id)],
      ['/run/nexus', 'nexus-sockets'],
    ]);
    expect(Config).toMatchObject({ OpenStdin: true, StdinOnce: true, Tty: false });
    expect(Config.Labels).toMatchObject({ app: 'nexus-ctf', 'nexus.copy': id });
    const volume = JSON.parse(await docker('volume', 'inspect', volumeOf(id)))[0];
    expect(volume.Labels).toMatchObject({ app: 'nexus-ctf', 'nexus.copy': id });
  });

  it('replaces a copy whose image or switches changed', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    await mark(id);
    const first = (await inspect(id)).Id;

    const { C09: _, ...flags } = FLAGS;
    const { C09: __, ...flagVersions } = settings.flagVersions;
    const switches: CopySettings['switches'] = { ...settings.switches, C09: 'fixed' };
    const fixed: CopySettings = { ...settings, switches, flags, flagVersions };
    expect(await manager.ensure(fixed)).toEqual(status(id, 'ready'));
    const second = (await inspect(id)).Id;
    expect(second).not.toBe(first);
    expect(await isMarked(id)).toBe(false);

    await mark(id);
    expect(await manager.ensure({ ...fixed, image: OTHER_IMAGE })).toEqual(status(id, 'ready'));
    const third = await inspect(id);
    expect(third.Id).not.toBe(second);
    expect(third.Config.Image).toBe(OTHER_IMAGE);
    expect(await isMarked(id)).toBe(false);
  });

  it('a raised flag version replaces the copy at the next entry, with the new flag', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    const C02 = `NEXUS{${'d5'.repeat(13)}}`;
    const raised: CopySettings = {
      ...settings, flags: { ...FLAGS, C02 }, flagVersions: { ...settings.flagVersions, C02: 2 },
    };
    await manager.ensure(settings);
    await mark(id);
    expect(await manager.ensure(raised)).toEqual(status(id, 'ready'));
    expect(await flagsInside(id)).toEqual(new Set([C02, FLAGS.C05, FLAGS.C09]));
    expect(await isMarked(id)).toBe(false);
    const { Id } = await inspect(id);
    expect(await manager.ensure(raised)).toEqual(status(id, 'ready'));
    expect((await inspect(id)).Id).toBe(Id);
  });

  it('writes no core file and limits open files', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    expect((await inspect(id)).HostConfig.Ulimits).toEqual(expect.arrayContaining([
      { Name: 'core', Soft: 0, Hard: 0 }, { Name: 'nofile', Soft: 4096, Hard: 4096 },
    ]));
    // The limits of the start-up program, which every process of the copy inherits.
    const limits = await docker('exec', containerOf(id), 'cat', '/proc/1/limits');
    expect(limits).toMatch(/^Max core file size +0 +0 /m);
    expect(limits).toMatch(/^Max open files +4096 +4096 /m);
  });

  it('starts an image by its ID', async () => {
    const image = await docker('image', 'inspect', '--format', '{{.Id}}', 'nexus-target:dev');
    const settings = newSettings({ image });
    expect(await manager.ensure(settings)).toEqual(status(settings.copyId, 'ready'));
    expect((await inspect(settings.copyId)).Config.Image).toBe(image);
  });

  it('refuses an image by ID without our labels', async () => {
    const image = await docker('image', 'inspect', '--format', '{{.Id}}', UNLABELLED_IMAGE);
    const settings = newSettings();
    await manager.ensure(settings);
    for (const [wrong, code] of [[image, 'image_not_allowed'], [`sha256:${'0'.repeat(64)}`, 'image_missing']] as const) {
      await expect(manager.ensure({ ...settings, image: wrong })).rejects.toMatchObject({ code });
      await expect(manager.reset({ ...settings, image: wrong })).rejects.toMatchObject({ code });
    }
    expect(await listed(settings.copyId)).toBe('ready');
  });

  it.each([
    ['nexus-target:does-not-exist', 'image_missing'],
    ['alpine:latest', 'image_not_allowed'],
    ['nexus-target', 'image_not_allowed'],
    ['evil/nexus-target:dev', 'image_not_allowed'],
    ['nexus-target:dev@sha256:x', 'image_not_allowed'],
    ['nexus-target:dev\n', 'image_not_allowed'],
    [`nexus-target@sha256:${'0'.repeat(64)}`, 'image_missing'],
  ])('refuses the image %j and keeps the running copy', async (image, code) => {
    const settings = newSettings();
    await manager.ensure(settings);
    await mark(settings.copyId);
    await expect(manager.ensure({ ...settings, image })).rejects.toMatchObject({ code });
    await expect(manager.reset({ ...settings, image })).rejects.toMatchObject({ code });
    expect(await listed(settings.copyId)).toBe('ready');
    expect(await isMarked(settings.copyId)).toBe(true);
  });
});

describe('sleep and crashes', () => {
  it('wakes a sleeping copy with its data', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    await mark(id);
    expect(await manager.sleep(id)).toEqual(status(id, 'asleep'));
    expect((await inspect(id)).State.Running).toBe(false);
    expect(await listed(id)).toBe('asleep');
    expect(await manager.sleep(id)).toEqual(status(id, 'asleep'));
    expect(await manager.ensure(settings)).toEqual(status(id, 'ready'));
    expect(await isMarked(id)).toBe(true);
    expect(await flagsInside(id)).toEqual(new Set(Object.values(FLAGS)));
  });

  it.each([
    ['a dead web process', (id: string) => inCopy(id, 'sh', '-c', 'kill -9 -1')],
    ['a killed container', (id: string) => docker('kill', containerOf(id))],
  ])('reports %s as failed, not asleep, and brings it back with its data', async (_name, crash) => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    await mark(id);
    await crash(id).catch(() => {}); // the command dies together with the copy
    await vi.waitFor(async () => expect((await inspect(id)).State.Running).toBe(false), 10_000);
    expect(await listed(id)).toBe('failed');
    expect(await manager.sleep(id)).toEqual(status(id, 'failed'));
    expect(await manager.ensure(settings)).toEqual(status(id, 'ready'));
    expect(await isMarked(id)).toBe(true);
  });

  it('keeps the data when waking fails', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    await mark(id);
    await manager.sleep(id);
    const hasty = new CopyManager({ token: TOKEN, socketsDir: SOCKETS, healthTimeoutMs: 1 });
    expect(await hasty.ensure(settings)).toEqual(status(id, 'failed'));
    expect((await inspect(id)).State.Running).toBe(false);
    expect(await listed(id)).toBe('failed');
    expect(await manager.ensure(settings)).toEqual(status(id, 'ready'));
    expect(await isMarked(id)).toBe(true);
  });

  it('continues after a restart of the controller, also in the middle of a start', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    await mark(id);
    expect(await listed(id, new CopyManager({ token: TOKEN, socketsDir: SOCKETS }))).toBe('ready');
    await manager.sleep(id);
    expect(await listed(id, new CopyManager({ token: TOKEN, socketsDir: SOCKETS }))).toBe('asleep');
    await docker('start', containerOf(id)); // runs, but waits for settings that never come
    const restarted = new CopyManager({ token: TOKEN, socketsDir: SOCKETS });
    expect(await listed(id, restarted)).toBe('failed');
    expect(await restarted.ensure(settings)).toEqual(status(id, 'ready'));
    expect(await isMarked(id)).toBe(true);
  });

  it('does not accept a link in place of the socket file, and repairs the copy', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    await rename(`${SOCKETS}/${id}/web.sock`, `${SOCKETS}/${id}/real.sock`);
    await symlink('real.sock', `${SOCKETS}/${id}/web.sock`);
    expect(await health(id)).toBe(200); // the link works, but must not be followed
    expect(await listed(id)).toBe('failed');
    expect(await manager.ensure(settings)).toEqual(status(id, 'ready'));
    expect((await lstat(`${SOCKETS}/${id}/web.sock`)).isSocket()).toBe(true);
  });

  it('cannot put an unknown copy to sleep', async () => {
    await expect(manager.sleep(newSettings().copyId)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('idle copies', () => {
  /** A manager that sees only the copies of this test, so that it puts no other to sleep. */
  function managerOfUsed(gate: { state: () => Promise<GateState> }, now: () => number) {
    const docker = new CopyDocker();
    const list = docker.list.bind(docker);
    vi.spyOn(docker, 'list').mockImplementation(async () => (await list()).filter(({ copyId }) => used.includes(copyId)));
    return new CopyManager({ token: TOKEN, socketsDir: SOCKETS, docker, gate, now });
  }

  it('wakes a copy that slept through idling, with its data', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    let later = 0;
    const now = () => Date.now() + later;
    const lastActive = { [id]: new Date().toISOString() };
    const sleepy = managerOfUsed({ state: async () => ({ boot: 'one', lastActive }) }, now);
    await sleepy.ensure(settings);
    await mark(id);
    later = 29 * 60_000;
    await sleepy.places.run();
    expect(await listed(id, sleepy)).toBe('ready');
    later = 31 * 60_000; // they were reading a page all the time
    await sleepy.places.run();
    expect(await listed(id, sleepy)).toBe('asleep');
    expect((await inspect(id)).State.Running).toBe(false);
    expect(await sleepy.ensure(settings)).toEqual(status(id, 'ready'));
    expect(await isMarked(id)).toBe(true);
    expect(await flagsInside(id)).toEqual(new Set(Object.values(FLAGS)));
    await sleepy.places.run(); // just woken
    expect(await listed(id, sleepy)).toBe('ready');
  });

  it('reports memory of a running copy and none of a sleeping one', async () => {
    const settings = newSettings();
    const find = async () => (await manager.list()).find(({ copyId }) => copyId === settings.copyId)!;
    await manager.ensure(settings);
    const { memoryBytes } = await find();
    expect(memoryBytes).toBeGreaterThan(5 * 1024 * 1024);
    expect(memoryBytes).toBeLessThan(384 * 1024 * 1024);
    await manager.sleep(settings.copyId);
    expect(await find()).toEqual(status(settings.copyId, 'asleep'));
  });
});

describe('full disks and leftovers', () => {
  it('stops a copy with over 200 MB, says copy_full, and a reset repairs it', async () => {
    const docker = new CopyDocker();
    const sizes = docker.dataSizes.bind(docker);
    // Only the copies of this test, so that it stops no other.
    vi.spyOn(docker, 'dataSizes').mockImplementation(async () =>
      new Map([...(await sizes())].filter(([copyId]) => used.includes(copyId))));
    const strict = new CopyManager({ token: TOKEN, socketsDir: SOCKETS, docker });
    const [full, small] = [newSettings(), newSettings()];
    const id = full.copyId;
    for (const settings of [full, small]) await strict.ensure(settings);
    await strict.checkSizes();
    expect(await listed(id, strict)).toBe('ready');
    await inCopy(id, 'dd', 'if=/dev/zero', 'of=/data/web/large', 'bs=1M', 'count=201');
    await strict.checkSizes();
    expect(await listed(id, strict)).toBe('asleep');
    expect(await listed(small.copyId, strict)).toBe('ready');
    await expect(strict.ensure(full)).rejects.toMatchObject({ code: 'copy_full' });
    expect((await strict.health()).faults).toContainEqual({ kind: 'copy_full', copyId: id, at: expect.any(String) });
    expect(await strict.reset(full)).toEqual(status(id, 'ready'));
    await strict.checkSizes();
    expect(await strict.ensure(full)).toEqual(status(id, 'ready'));
  });

  it('lists a volume without a container', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    const own = async () => (await manager.health()).orphans.filter((name) => names.includes(name)).sort();
    const names = [volumeOf(id), ...(await claimsOf(id))];
    expect(names).toHaveLength(2);
    expect(await own()).toEqual([]);
    await manager.sleep(id);
    expect(await own()).toEqual([]);
    await docker('rm', containerOf(id));
    expect(await own()).toEqual(names.sort());
    for (const name of names) expect(await exists('volume', name)).toBe(true);
    expect(labHealthSchema.safeParse(await manager.health()).success).toBe(true);
  });
});

describe('reset and remove', () => {
  it('reset restores data and keeps the same flags', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    const before = await flagsInside(id);
    await mark(id);
    expect(await manager.reset(settings)).toEqual(status(id, 'ready'));
    expect(await isMarked(id)).toBe(false);
    expect(await flagsInside(id)).toEqual(before);
  });

  it('completes a reset that failed halfway instead of returning the old data', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    await mark(id);
    const docker = new CopyDocker();
    vi.spyOn(docker, 'removeVolume').mockRejectedValue(new ControllerError('docker_error'));
    const unlucky = new CopyManager({ token: TOKEN, socketsDir: SOCKETS, docker });
    await expect(unlucky.reset(settings)).rejects.toMatchObject({ code: 'docker_error' });
    expect(await exists('container', containerOf(id))).toBe(false);
    expect(await exists('volume', volumeOf(id))).toBe(true);
    // As after a stop of the controller: a new one knows only what Docker shows.
    expect(await new CopyManager({ token: TOKEN, socketsDir: SOCKETS }).ensure(settings)).toEqual(status(id, 'ready'));
    expect(await isMarked(id)).toBe(false);
  });

  it('removes container, data volume and socket folder', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    expect(await manager.remove(id)).toEqual(status(id, 'deleted'));
    expect(await exists('container', containerOf(id))).toBe(false);
    expect(await exists('volume', volumeOf(id))).toBe(false);
    expect(existsSync(`${SOCKETS}/${id}`)).toBe(false);
    expect(await claimsOf(id)).toEqual([]);
    expect(await listed(id)).toBeUndefined();
    expect(await manager.remove(id)).toEqual(status(id, 'deleted'));
  });
});

describe('failed start', () => {
  it('marks failed when health is not reached in 15 s, and cleans up', async () => {
    const settings = newSettings({ image: SILENT_IMAGE });
    const id = settings.copyId;
    const started = performance.now();
    const result = manager.ensure(settings);
    await vi.waitFor(async () => expect(await listed(id)).toBe('creating'), 5_000);
    expect(await result).toEqual(status(id, 'failed'));
    expect(performance.now() - started).toBeGreaterThanOrEqual(15_000);
    expect(performance.now() - started).toBeLessThan(25_000);
    expect(await exists('container', containerOf(id))).toBe(false);
    expect(await exists('volume', volumeOf(id))).toBe(false);
    expect(existsSync(`${SOCKETS}/${id}`)).toBe(false);
    expect(await claimsOf(id)).toEqual([]);
  });
});

describe('user numbers', () => {
  const web = async (id: string) => (await docker('exec', containerOf(id), 'stat', '-c', '%u:%g', '/data/web')).split(':');

  it('stay the same through sleep, waking, a crash, a reset and a restart of the controller, until removal', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    const users = await usersOf(id);
    const steps: [string, () => Promise<unknown>][] = [
      ['start', async () => {}],
      ['sleep and wake', async () => [await manager.sleep(id), await manager.ensure(settings)]],
      ['crash', async () => [await docker('kill', containerOf(id)), await manager.ensure(settings)]],
      ['reset', () => manager.reset(settings)],
      ['new controller', () => new CopyManager({ token: TOKEN, socketsDir: SOCKETS }).reset(settings)],
      // `docker volume prune --all` would do this to a sleeping copy.
      ['lost claim', async () => {
        await manager.sleep(id);
        await docker('volume', 'rm', ...(await claimsOf(id)));
        await manager.ensure(settings);
      }],
    ];
    for (const [name, step] of steps) {
      await step();
      expect(await usersOf(id), name).toBe(users);
      expect(await web(id), name).toEqual([String(users + 1), String(users + 1)]);
      expect(await claimsOf(id), name).toEqual([`nexus-users-${users}`]);
      const volume = JSON.parse(await docker('volume', 'inspect', volumeOf(id)))[0];
      expect(volume.Labels['nexus.users'], name).toBe(String(users));
    }
    await manager.remove(id);
    expect(await claimsOf(id)).toEqual([]);
  });

  it('are never given twice, although two controllers hand them out at the same moment', async () => {
    const [first, second] = [new CopyDocker(), new CopyDocker()];
    const ids = Array.from({ length: 40 }, () => newSettings().copyId);
    const numbers = await Promise.all(ids.map((id, n) => (n % 2 ? first : second).claimUsers(id)));
    expect(new Set(numbers).size).toBe(40);
    // Asking again, also a new controller, gives the same ones.
    const restarted = new CopyDocker();
    expect(await Promise.all(ids.map((id) => restarted.claimUsers(id)))).toEqual(numbers);
    // A released block is free again, the others are not.
    await first.releaseUsers(ids[7]!);
    const later = newSettings().copyId;
    expect(numbers.filter((_, n) => n !== 7)).not.toContain(await second.claimUsers(later));
  });

  it('are not given to another copy while a sleeping copy has them, even without its claim', async () => {
    const settings = newSettings();
    await manager.ensure(settings);
    await manager.sleep(settings.copyId);
    const users = await usersOf(settings.copyId);
    await docker('volume', 'rm', ...(await claimsOf(settings.copyId)));
    const others = await Promise.all(Array.from({ length: 5 }, () => new CopyDocker().claimUsers(newSettings().copyId)));
    expect(others).not.toContain(users);
  });

  it('are refused when another copy holds the claim', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await manager.ensure(settings);
    await manager.sleep(id);
    const [claim] = await claimsOf(id);
    const thief = newSettings().copyId;
    await docker('volume', 'rm', claim!);
    const users = String(await usersOf(id));
    await docker('volume', 'create', '--label', 'app=nexus-ctf', '--label', `nexus.copy=${thief}`,
      '--label', `nexus.users=${users}`, claim!);
    await expect(manager.ensure(settings)).rejects.toMatchObject({ code: 'conflict' });
    expect((await inspect(id)).State.Running).toBe(false);
    // A reset builds the copy again, with other numbers.
    expect(await manager.reset(settings)).toEqual(status(id, 'ready'));
    expect(String(await usersOf(id))).not.toBe(users);
  });
});

describe('objects of others', () => {
  const foreign = (id: string, ...labels: string[]) =>
    docker('create', '--name', containerOf(id), ...labels.flatMap((label) => ['--label', label]), UNLABELLED_IMAGE, 'x');

  it.each([
    ['no labels', []],
    ['only the app label', ['app=nexus-ctf']],
    ['the label of another copy', ['app=nexus-ctf', 'nexus.copy=00000000-0000-4000-8000-000000000001']],
    ['the copy label without the app label', ['nexus.copy=ID']],
  ])('ignores a container with %s', async (_name, labels) => {
    const settings = newSettings();
    const id = settings.copyId;
    const container = await foreign(id, ...labels.map((label) => label.replace('ID', id)));
    for (const action of [
      () => manager.ensure(settings),
      () => manager.reset(settings),
      () => manager.sleep(id),
      () => manager.remove(id),
    ]) {
      await expect(action()).rejects.toMatchObject({ code: 'conflict' });
    }
    expect(await listed(id)).toBeUndefined();
    const after = await inspect(id);
    expect([after.Id, after.State.Status]).toEqual([container, 'created']);
  });

  it('leaves an unlabelled volume with a matching name alone', async () => {
    const settings = newSettings();
    const id = settings.copyId;
    await docker('volume', 'create', volumeOf(id));
    for (const action of [() => manager.ensure(settings), () => manager.reset(settings), () => manager.remove(id)]) {
      await expect(action()).rejects.toMatchObject({ code: 'conflict' });
    }
    expect(await exists('volume', volumeOf(id))).toBe(true);
    expect(await exists('container', containerOf(id))).toBe(false);
  });
});

it('never logs or returns flags, including on errors', async () => {
  const settings = newSettings();
  const id = settings.copyId;
  const seen: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
    vi.spyOn(console, name).mockImplementation((...args) => void seen.push(args.join(' '))),
  );
  const server = createController({
    copies: manager, gate: new GateClient('/none'), places: manager.places, token: TOKEN, log: (entry) => seen.push(JSON.stringify(entry)),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    seen.push(await response.text());
    return response.status;
  };
  try {
    expect(await call('PUT', `/copies/${id}`, settings)).toBe(200);
    seen.push(await docker('inspect', containerOf(id)), await docker('volume', 'inspect', volumeOf(id)));
    seen.push(await docker('logs', containerOf(id)));
    expect(await call('PUT', `/copies/${id}`, { ...settings, image: 'nexus-target:does-not-exist' })).toBe(422);
    expect(await call('PUT', `/copies/${id}`, { ...settings, extra: FLAGS.C02 })).toBe(400);
    expect(await call('GET', '/copies')).toBe(200);
    expect(await call('DELETE', `/copies/${id}`)).toBe(200);
    // Docker itself refuses to start this one, because the socket folder is not in the sockets volume.
    const broken = new CopyManager({ token: TOKEN, socketsDir: '/tmp' });
    await expect(broken.ensure(settings)).rejects.toMatchObject({ code: 'docker_error', message: 'docker_error' });
    expect(await exists('container', containerOf(id))).toBe(false);
    expect(await exists('volume', volumeOf(id))).toBe(false);
  } finally {
    for (const spy of spies) spy.mockRestore();
    server.close();
  }
  const text = seen.join('\n');
  expect(text).toContain(id);
  for (const flag of Object.values(FLAGS)) {
    expect(text).not.toContain(flag);
    expect(text).not.toContain(flag.slice(6, -1));
    for (const encoding of ['hex', 'base64', 'base64url'] as const) {
      expect(text).not.toContain(createHash('sha256').update(flag).digest(encoding));
    }
  }
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(agentKey(TOKEN, id));
  expect(text).not.toContain(settings.seed);
});
